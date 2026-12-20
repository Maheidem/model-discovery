/**
 * Read-only localhost inference server auto-discovery.
 *
 * Pure + network module (no TUI, no storage, no Pi API): probes well-known
 * localhost ports in parallel with a short timeout to find running OpenAI-
 * compatible inference servers (including authenticated servers returning
 * HTTP 401/403).
 *
 * Strictly read-only & fail-closed on llama-swap (L019): never sends a request
 * to any `/upstream/<member>` URL.
 */

import { detectServerType, normalizeEndpointUrl, upstreamMember } from "./providers.ts";

export interface LocalScanTarget {
	url: string;
	hint: string;
}

export interface DiscoveredLocalServer {
	url: string;
	serverType: string;
	modelCount?: number;
	authRequired: boolean;
	alreadyConfigured: boolean;
	existingSourceName?: string;
	latencyMs: number;
}

export interface LocalScanOptions {
	targets?: readonly LocalScanTarget[];
	existingSources?: ReadonlyArray<{ name: string; baseUrl: string }>;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export const DEFAULT_LOCAL_SCAN_TIMEOUT_MS = 400;

export const DEFAULT_LOCAL_SCAN_TARGETS: readonly LocalScanTarget[] = [
	{ url: "http://127.0.0.1:8123", hint: "oMLX" },
	{ url: "http://127.0.0.1:8000", hint: "Splash / vLLM" },
	{ url: "http://127.0.0.1:8080", hint: "llama.cpp / llama-swap" },
	{ url: "http://127.0.0.1:8081", hint: "llama.cpp router" },
	{ url: "http://127.0.0.1:11434", hint: "Ollama" },
	{ url: "http://127.0.0.1:1234", hint: "LM Studio" },
	{ url: "http://127.0.0.1:30000", hint: "SGLang" },
];

const AUTH_SERVER_HEADER_RE = /\b(omlx|splash|uvicorn|llama(?:\.cpp|-cpp|-swap)?|basalt|vllm|sglang|ollama|lm[- ]?studio)\b/i;
const AUTH_HEADER_VALUE_RE = /bearer|api[\s_-]?key|unauthorized|authenticat(?:ion|ed)/i;
const AUTH_BODY_TEXT_RE = /api[\s_-]?key|unauthorized|authenticat(?:ion|ed)|invalid[\s_-]?token|bearer/i;

function safeNormalizeUrl(rawUrl: string): string | null {
	try {
		return normalizeEndpointUrl(rawUrl);
	} catch {
		return null;
	}
}

/**
 * Strip embedded userinfo from a URL before display so credentials can never leak.
 */
function sanitizeUrlForDisplay(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		if (!parsed.username && !parsed.password) return rawUrl;
		parsed.username = "";
		parsed.password = "";
		return parsed.toString().replace(/\/+$/, "");
	} catch {
		return rawUrl;
	}
}

/**
 * Canonical matching key for comparing endpoints across `localhost`, `127.0.0.1`,
 * and `[::1]`, ignoring trailing slashes, trailing `/v1`, host casing, and
 * redundant default ports.
 */
function canonicalEndpointKey(rawUrl: string): string | null {
	const normalized = safeNormalizeUrl(rawUrl);
	if (!normalized) return null;
	let parsed: URL;
	try {
		parsed = new URL(normalized);
	} catch {
		return null;
	}
	const protocol = parsed.protocol.toLowerCase();
	const rawHost = parsed.hostname.toLowerCase();
	const host =
		rawHost === "localhost" || rawHost === "127.0.0.1" || rawHost === "::1" || rawHost === "[::1]"
			? "127.0.0.1"
			: rawHost;
	const port = parsed.port || (protocol === "https:" ? "443" : "80");
	const pathname = parsed.pathname.replace(/\/+$/, "");
	return `${protocol}//${host}:${port}${pathname}`;
}

function numericPort(rawUrl: string): number {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.port) {
			const n = Number.parseInt(parsed.port, 10);
			if (Number.isFinite(n)) return n;
		}
		return parsed.protocol === "https:" ? 443 : 80;
	} catch {
		return Number.MAX_SAFE_INTEGER;
	}
}

function joinSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function collectJsonStrings(value: unknown, depth = 0, out: string[] = []): string[] {
	if (depth > 4 || out.length >= 32) return out;
	if (typeof value === "string") {
		out.push(value);
		return out;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectJsonStrings(item, depth + 1, out);
		return out;
	}
	if (value && typeof value === "object") {
		for (const entry of Object.values(value as Record<string, unknown>)) {
			collectJsonStrings(entry, depth + 1, out);
		}
	}
	return out;
}

/**
 * Determine whether an HTTP 401/403 response looks like an authenticated
 * inference server rather than an unrelated local web service.
 */
function looksLikeInferenceAuthResponse(headers: Headers, bodyText: string): boolean {
	if (detectServerType(headers, []) !== "OpenAI-compatible") return true;

	const server = headers.get("server") ?? "";
	const poweredBy = headers.get("x-powered-by") ?? "";
	if (AUTH_SERVER_HEADER_RE.test(server) || AUTH_SERVER_HEADER_RE.test(poweredBy)) {
		return true;
	}

	const wwwAuthenticate = headers.get("www-authenticate") ?? "";
	if (AUTH_HEADER_VALUE_RE.test(wwwAuthenticate)) {
		return true;
	}

	const trimmed = bodyText.trim();
	if (!trimmed.startsWith("{")) return false;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const text = collectJsonStrings(parsed).join(" ");
		return AUTH_BODY_TEXT_RE.test(text);
	} catch {
		return false;
	}
}

interface ProbeOutcome {
	targetIndex: number;
	server: DiscoveredLocalServer;
}

async function probeTarget(
	target: LocalScanTarget,
	targetIndex: number,
	existingByKey: ReadonlyMap<string, string>,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<ProbeOutcome | null> {
	if (signal?.aborted) return null;

	// Strict L019 guard: never send a request to any llama-swap `/upstream/<member>` path.
	if (upstreamMember(target.url)) return null;

	const normalizedUrl = safeNormalizeUrl(target.url);
	if (!normalizedUrl) return null;
	if (upstreamMember(normalizedUrl)) return null;

	const key = canonicalEndpointKey(normalizedUrl);
	const existingSourceName = key ? existingByKey.get(key) : undefined;
	const alreadyConfigured = existingSourceName !== undefined;
	const displayUrl = sanitizeUrlForDisplay(normalizedUrl);

	const startedAt = performance.now();
	let response: Response;
	try {
		response = await fetch(`${normalizedUrl}/v1/models`, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: joinSignals(signal, timeoutMs),
		});
	} catch {
		return null;
	}

	const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

	if (response.status === 401 || response.status === 403) {
		let bodyText = "";
		try {
			bodyText = await response.text();
		} catch {
			bodyText = "";
		}
		if (!looksLikeInferenceAuthResponse(response.headers, bodyText)) {
			return null;
		}
		const fromHeader = detectServerType(response.headers, []);
		const serverType =
			fromHeader !== "OpenAI-compatible" ? fromHeader : target.hint.trim() || "OpenAI-compatible";
		const server: DiscoveredLocalServer = {
			url: displayUrl,
			serverType,
			authRequired: true,
			alreadyConfigured,
			...(existingSourceName !== undefined ? { existingSourceName } : {}),
			latencyMs,
		};
		return { targetIndex, server };
	}

	if (response.status !== 200) {
		return null;
	}

	let parsed: unknown;
	try {
		const text = await response.text();
		parsed = JSON.parse(text);
	} catch {
		return null;
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	const rawData = (parsed as { data?: unknown }).data;
	if (!Array.isArray(rawData)) {
		return null;
	}

	const models: Record<string, unknown>[] = [];
	for (const entry of rawData) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return null;
		}
		const record = entry as Record<string, unknown>;
		if (typeof record.id !== "string" || record.id.length === 0) {
			return null;
		}
		models.push(record);
	}

	const serverType = detectServerType(response.headers, models);
	const server: DiscoveredLocalServer = {
		url: displayUrl,
		serverType,
		modelCount: models.length,
		authRequired: false,
		alreadyConfigured,
		...(existingSourceName !== undefined ? { existingSourceName } : {}),
		latencyMs,
	};
	return { targetIndex, server };
}

/**
 * Probe local inference server ports in parallel using read-only `GET /v1/models`
 * requests. Never throws; unreachable, timed-out, or non-inference endpoints are
 * silently skipped.
 */
export async function scanLocalServers(options: LocalScanOptions = {}): Promise<DiscoveredLocalServer[]> {
	if (options.signal?.aborted) return [];

	const rawTargets = options.targets ?? DEFAULT_LOCAL_SCAN_TARGETS;
	const rawTimeout = options.timeoutMs ?? DEFAULT_LOCAL_SCAN_TIMEOUT_MS;
	const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : DEFAULT_LOCAL_SCAN_TIMEOUT_MS;

	const existingByKey = new Map<string, string>();
	for (const source of options.existingSources ?? []) {
		const key = canonicalEndpointKey(source.baseUrl);
		if (key && !existingByKey.has(key)) {
			existingByKey.set(key, source.name);
		}
	}

	// Deduplicate targets by canonical endpoint key while preserving input order.
	const seenKeys = new Set<string>();
	const uniqueTargets: Array<{ target: LocalScanTarget; targetIndex: number }> = [];
	for (let i = 0; i < rawTargets.length; i++) {
		const target = rawTargets[i];
		const key = canonicalEndpointKey(target.url);
		if (key) {
			if (seenKeys.has(key)) continue;
			seenKeys.add(key);
		}
		uniqueTargets.push({ target, targetIndex: i });
	}

	const outcomes = await Promise.all(
		uniqueTargets.map(({ target, targetIndex }) =>
			probeTarget(target, targetIndex, existingByKey, timeoutMs, options.signal),
		),
	);

	const found = outcomes.filter((item): item is ProbeOutcome => item !== null);
	found.sort((a, b) => {
		if (a.server.alreadyConfigured !== b.server.alreadyConfigured) {
			return a.server.alreadyConfigured ? 1 : -1;
		}
		if (a.targetIndex !== b.targetIndex) {
			return a.targetIndex - b.targetIndex;
		}
		const portDiff = numericPort(a.server.url) - numericPort(b.server.url);
		if (portDiff !== 0) return portDiff;
		return a.server.url.localeCompare(b.server.url);
	});

	return found.map((item) => item.server);
}

/**
 * Format discovered local servers into concise, secret-safe summary lines,
 * including suggested `/discover source add <url>` commands for unconfigured
 * endpoints.
 */
export function formatLocalScanLines(results: readonly DiscoveredLocalServer[]): string[] {
	if (results.length === 0) {
		return ["No local inference servers found on standard localhost ports."];
	}

	const newCount = results.filter((r) => !r.alreadyConfigured).length;
	const configuredCount = results.length - newCount;
	const lines: string[] = [
		`Found ${results.length} local ${results.length === 1 ? "server" : "servers"} (${newCount} new, ${configuredCount} configured):`,
	];

	for (const server of results) {
		const safeUrl = sanitizeUrlForDisplay(server.url);
		const detailParts: string[] = [];
		if (server.authRequired) {
			detailParts.push("auth required");
		} else if (typeof server.modelCount === "number") {
			detailParts.push(`${server.modelCount} ${server.modelCount === 1 ? "model" : "models"}`);
		}
		detailParts.push(`${server.latencyMs}ms`);
		const details = detailParts.join(", ");

		if (server.alreadyConfigured) {
			const tag = server.existingSourceName ? `configured: ${server.existingSourceName}` : "configured";
			lines.push(`  [${tag}] ${safeUrl} — ${server.serverType} (${details})`);
		} else {
			lines.push(
				`  [new] ${safeUrl} — ${server.serverType} (${details}) -> /discover source add ${safeUrl}`,
			);
		}
	}

	return lines;
}
