/**
 * Provider detection and model config extraction.
 *
 * Pure module (no TUI, no storage): reads what the servers actually report — the
 * OpenAI-layer `/v1/models` catalogue plus per-type *native* enrichment endpoints
 * (llama.cpp `/props` + router `/models`, Basalt `/props`, Splash `/status`,
 * vLLM `/version`, SGLang `/get_server_info`, oMLX `/v1/models/status`,
 * Ollama `/api/tags` + `/api/ps` + `/api/show`,
 * LM Studio `/api/v0/models` + `/api/v1/models`, and ready llama-swap members via
 * `/running` + `/upstream/<member>/*`)
 * — and turns it into the ModelConfig that registerProvider() registers with Pi.
 *
 * The per-server API research this encodes lives in docs/providers/.
 */

import { detectModelKind, EFFORT_SCALE, type ServerThinkingReport } from "./families.ts";

export interface ModelCacheInfo {
	// oMLX (/v1/models/status)
	/** External engine delegated by oMLX (for example `"splash"`), or `null` for native MLX. */
	externalEngine?: string | null;
	/** Whether the model is pinned in memory on oMLX. */
	pinned?: boolean;

	// Basalt (/v1/models + /props)
	/** Active KV cache format on Basalt (`basalt.kv`, for example `"int8"`). */
	kvFormat?: string;
	/** Supported KV cache formats on Basalt (`kv.supported`). */
	kvSupported?: string[];
	/** Engine version reported by Basalt (`basalt.version`), vLLM (`/version`), or SGLang (`/get_server_info`). */
	engineVersion?: string;

	// Basalt (/props) & llama.cpp (/props)
	/** Total concurrent KV slots (`total_slots`). */
	totalSlots?: number;

	// llama.cpp (/props + router /models)
	/** Whether llama-server exposes `GET /slots` (`endpoint_slots`). */
	endpointSlots?: boolean;
	/** Whether the server/model is currently sleeping (`is_sleeping`). */
	isSleeping?: boolean;
	/** Parallel slot count (`--parallel` / `-np` / `parallel`, or LM Studio `config.parallel`). */
	parallel?: number;
	/** Host RAM prompt-cache budget in MiB (`--cache-ram` / `-cram` / `cache-ram`). */
	cacheRam?: number;
	/** Disk prompt-cache setting (`--cache-disk` / `cache-disk`: path string or boolean). */
	cacheDisk?: string | boolean;
	/** Full SWA KV cache enabled (`--swa-full` / `swa-full`). */
	swaFull?: boolean;
	/** Context shift disabled (`--no-context-shift` / `no-context-shift`). */
	noContextShift?: boolean;
	/** Idle sleep timeout in seconds (`--sleep-idle-seconds` / `sleep-idle-seconds`). */
	sleepIdleSeconds?: number;
	/** Model was discovered from a llama.cpp multi-model router (`role: "router"`). */
	routerMode?: boolean;

	// Ollama (/api/ps)
	/** Total loaded model size in bytes (`size`). */
	sizeBytes?: number;
	/** VRAM portion of loaded model size in bytes (`size_vram`). */
	sizeVramBytes?: number;
	/** ISO timestamp when Ollama will unload the model (`expires_at`). */
	expiresAt?: string;

	// LM Studio (/api/v1/models loaded_instances[])
	/** Whether LM Studio offloads KV cache to GPU (`config.offload_kv_cache_to_gpu`). */
	kvOffloadToGpu?: boolean;
	/** Whether flash attention is enabled (`config.flash_attention`). */
	flashAttention?: boolean;
	/** Number of context checkpoints (`config.context_checkpoints`). */
	contextCheckpoints?: number;
	/** Remaining JIT idle TTL in seconds (`remaining_ttl_seconds`). */
	remainingTtlSeconds?: number;
	/** Loaded backend engine in LM Studio (`engine`, for example `"llama.cpp"` or `"mlx"`). */
	loadedEngine?: string;

	// Splash (/status)
	/** Mid-conversation system message support reported by Splash (`chat_template.later_system`). */
	splashLaterSystem?: "native" | "patched" | "unsupported";
	/** Mid-conversation tool declaration mode reported by Splash (`chat_template.later_tools`). */
	splashLaterTools?: string;
	/** Whether Splash has released weights while idle (`weights.released`). */
	splashWeightsReleased?: boolean;
	/** Preparation slot capacity (`frontend.preparation_capacity`). */
	splashPrepCapacity?: number;
	/** Active GPU duty-cycle share percentage (`gpu_share.percent`). */
	splashGpuSharePercent?: number;
	/** SSD prefix-cache bytes currently used (`disk.used_bytes`). */
	splashDiskUsedBytes?: number;
	/** SSD prefix-cache byte capacity (`disk.capacity_bytes`). */
	splashDiskCapacityBytes?: number;

	// SGLang (/get_server_info)
	/** Whether SGLang disabled RadixAttention prefix caching (`disable_radix_cache === true`). */
	sglangRadixCacheDisabled?: boolean;
	/** Maximum total KV-cache tokens reported by SGLang (`max_total_num_tokens`). */
	sglangMaxTotalTokens?: number;
}

export interface ModelConfig {
	id: string;
	name: string;
	contextWindow: number | null;
	maxTokens: number | null;
	reasoning: boolean | null;
	input: string[] | null;
	source: string;
	loaded?: boolean;
	/** Image input, as a server fact. `null` = the server says nothing. */
	vision: boolean | null;
	/** The server model type (oMLX `model_type`, for example `vlm` or `audio_stt`). */
	modelType: string | null;
	/** The thinking controls that the server reports. `null` = the server says nothing. */
	thinking: ServerThinkingReport | null;
	/**
	 * The largest context that the model accepts (Ollama, LM Studio). It is not
	 * the registered window. Not set = the server says nothing.
	 */
	maxContextWindow?: number;
	/** Where `contextWindow` comes from when a native endpoint gives it. */
	contextWindowFrom?: ContextWindowOrigin;
	/** Underlying engine for this model when served through a mixed proxy (for example llama-swap). */
	serverType?: string;
	/** Passive cache / concurrency metadata extracted from native endpoints. */
	cache?: ModelCacheInfo;
}

/**
 * The origin of a context value of Ollama or LM Studio:
 * `loaded` = the model is loaded now and the server gives its context.
 * `last-seen` = the model is not loaded; this is the value of its last load.
 * `other-model` = the model was never seen loaded; this is the value of
 * another loaded model of the same source.
 */
export type ContextWindowOrigin = "loaded" | "last-seen" | "other-model";

/**
 * The result of the native calls of one scan.
 * `ok` = the calls gave data. `failed` = a call that the server has did not
 * answer. `none` = the server type has no native endpoint, or the endpoint
 * does not exist on this server.
 */
export type EnrichmentResult = "ok" | "failed" | "none";

/** The timeout of a scan that the user starts for one source. An engine start can take many seconds. */
export const EXPLICIT_SCAN_TIMEOUT_MS = 30_000;
/** The timeout of one native call of a background scan. */
const NATIVE_CALL_TIMEOUT_MS = 1_000;

export interface ScanOptions {
	/** The timeout of the `/v1/models` request. Not set = the caller signal only. */
	timeoutMs?: number;
	/** The timeout of each native call. Not set = 1 s. */
	nativeTimeoutMs?: number;
	/** The cached catalogue of the source. It gives the values of an earlier scan. */
	previous?: readonly Record<string, unknown>[];
}

/**
 * Plugin-internal enrichment merged into raw model objects by enrichModels().
 * Values come from the server's *native* (non-OpenAI) endpoints and are consulted
 * only when the /v1/models entry does not report the field itself.
 */
export interface ModelEnrichment {
	/**
	 * Effective runtime context (llama.cpp /props n_ctx, oMLX max_context_window,
	 * Ollama /api/ps context_length, LM Studio loaded_context_length).
	 */
	contextWindow?: number;
	/** Where `contextWindow` comes from (Ollama, LM Studio). */
	contextWindowFrom?: ContextWindowOrigin;
	/** The largest context that the model accepts (Ollama, LM Studio). Never the registered window. */
	maxContextWindow?: number;
	/** Effective max output tokens (oMLX per-model setting). */
	maxTokens?: number;
	/** Model is currently loaded in memory (oMLX status `loaded`, Ollama /api/ps, LM Studio `state`). */
	loaded?: boolean;
	/**
	 * Image input (llama.cpp /props `modalities.vision`, oMLX `model_type`).
	 * true = the server says yes. false = the server says no.
	 */
	vision?: boolean;
	/**
	 * The server model type (oMLX status `model_type`, else `engine_type`).
	 * Ollama and LM Studio set it only for a model that is not a chat model.
	 */
	modelType?: string;
	/**
	 * oMLX status `thinking_default`. A boolean = the template has the
	 * `enable_thinking` toggle and this is its default. `null` = no toggle.
	 */
	thinkingDefault?: boolean | null;
	/** oMLX status `preserve_thinking_default`. A boolean = the template reads `preserve_thinking`. */
	preserveThinkingDefault?: boolean | null;
	/**
	 * oMLX status `reasoning_efforts`. `null` = the template does not read
	 * `reasoning_effort`. `[]` = the template reads it but names no standard level.
	 */
	reasoningEfforts?: string[] | null;
	/** The chat template text (llama.cpp /props `chat_template`). */
	chatTemplate?: string;
	/** The server status has thinking fields for this model. */
	hasThinkingReport?: boolean;
	/** Underlying engine for this model when served through a mixed proxy (for example llama-swap). */
	serverType?: string;
	/** Passive cache / concurrency metadata extracted from native endpoints. */
	cache?: ModelCacheInfo;
}

/** Key under which enrichModels() stashes a ModelEnrichment on a raw model object. */
export const ENRICH_KEY = "__md";

export function redactSecret(value: string, secret?: string): string {
	return secret ? value.replaceAll(secret, "[redacted]") : value;
}

// ---------------------------------------------------------------------------
// Endpoint URL and llama-swap members
// ---------------------------------------------------------------------------

/**
 * Make the stored form of an endpoint URL: with a scheme, with no trailing
 * slash and with no trailing `/v1`. The scan adds `/v1/models` to it.
 */
export function normalizeEndpointUrl(rawUrl: string): string {
	let url = rawUrl.trim();
	if (!url) throw new Error("Endpoint URL cannot be blank.");
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !/^https?:\/\//i.test(url)) {
		throw new Error("Endpoint URL must use HTTP or HTTPS.");
	}
	if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
	const parsed = new URL(url);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Endpoint URL must use HTTP or HTTPS.");
	}
	return url.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
}

export interface UpstreamMember {
	/** The llama-swap server, for example `http://localhost:8080`. */
	origin: string;
	/** The engine name in the path, for example `ollama`. */
	member: string;
}

/**
 * A llama-swap server gives each engine at `/upstream/<member>`. A request to
 * that path starts the engine and stops the engine that runs. The result is
 * `null` when the URL has no such path.
 */
export function upstreamMember(baseUrl: string): UpstreamMember | null {
	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch {
		return null;
	}
	const match = parsed.pathname.match(/^\/upstream\/([^/]+)/);
	if (!match) return null;
	let member = match[1];
	try {
		member = decodeURIComponent(member);
	} catch {
		// A malformed percent escape: keep the raw path part.
	}
	return { origin: parsed.origin, member };
}

/**
 * The answer of `GET {origin}/running`.
 * `llama-swap` = a llama-swap answer; `ready` has the members whose state is `ready`.
 * `not-llama-swap` = the server is not llama-swap: HTTP 404, or HTTP 200 with a different body.
 * `unknown` = a timeout, a network error or any other HTTP status. The engine state is not known.
 */
export type RunningMembers =
	| { state: "llama-swap"; ready: string[] }
	| { state: "not-llama-swap" }
	| { state: "unknown" };

/** Read `GET {origin}/running` of a llama-swap server. The call starts no engine and never throws. */
export async function fetchRunningMembers(
	origin: string,
	options: { apiKey?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RunningMembers> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
	let text: string;
	try {
		const response = await fetch(`${origin.replace(/\/+$/, "")}/running`, {
			headers,
			signal: joinSignals(options.signal, options.timeoutMs ?? 2_000),
		});
		if (response.status === 404) return { state: "not-llama-swap" };
		if (response.status !== 200) return { state: "unknown" };
		text = await response.text();
	} catch {
		return { state: "unknown" };
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return { state: "not-llama-swap" };
	}
	if (!data || typeof data !== "object" || !Array.isArray((data as { running?: unknown }).running)) {
		return { state: "not-llama-swap" };
	}
	const ready: string[] = [];
	for (const entry of (data as { running: unknown[] }).running) {
		if (!entry || typeof entry !== "object") return { state: "not-llama-swap" };
		const { model, state } = entry as { model?: unknown; state?: unknown };
		if (typeof model !== "string") return { state: "not-llama-swap" };
		if (state === "ready") ready.push(model);
	}
	return { state: "llama-swap", ready };
}

/** Why a background scan of a llama-swap member must not run. */
export type ScanBlock = "engine-not-running" | "engine-state-unknown";

/**
 * Decide if a background scan of a source can run. A request to
 * `/upstream/<member>` starts that member and stops the member that runs.
 * Thus the scan runs only when `/running` lists the member as ready. In each other case the result is the reason, and the caller
 * must not send a request to the member. `null` = the scan can run.
 */
export async function backgroundScanBlock(
	baseUrl: string,
	options: { apiKey?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ScanBlock | null> {
	const upstream = upstreamMember(baseUrl);
	if (!upstream) return null;
	const running = await fetchRunningMembers(upstream.origin, options);
	// The URL has a llama-swap member path. An answer that is not llama-swap
	// (for example a proxy that forwards only /upstream/*) does not give the
	// engine state. Fail closed.
	if (running.state !== "llama-swap") return "engine-state-unknown";
	return running.ready.includes(upstream.member) ? null : "engine-not-running";
}

/** One signal from the caller signal and a timeout. */
function joinSignals(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
	const timeout = timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
	if (signal && timeout) return AbortSignal.any([signal, timeout]);
	return signal ?? timeout;
}

// ---------------------------------------------------------------------------
// Server detection (headers first, then model-object fingerprints)
// ---------------------------------------------------------------------------

export function detectServerType(headers: Headers, models: Record<string, unknown>[]): string {
	const server = (headers.get("server") ?? "").toLowerCase();
	const poweredBy = (headers.get("x-powered-by") ?? "").toLowerCase();

	if (server.includes("llama-cpp") || server.includes("llama.cpp")) return "llama.cpp";
	if (server.includes("basalt")) return "Basalt";
	if (server.includes("splash")) return "Splash";
	if (server.includes("ollama")) return "Ollama";
	if (server.includes("vllm")) return "vLLM";
	if (server.includes("sglang")) return "SGLang";
	if (server.includes("lm-studio") || server.includes("lm studio") || server.includes("lmstudio")) return "LM Studio";
	if (server.includes("omlx") || poweredBy.includes("omlx")) return "oMLX";

	for (const m of models) {
		const ownedBy = String(m.owned_by ?? "").toLowerCase();
		if (ownedBy === "omlx") return "oMLX";
		if (ownedBy === "basalt") return "Basalt";
		if (ownedBy === "splash") return "Splash";
		if (ownedBy === "vllm") return "vLLM";
		if (ownedBy === "sglang") return "SGLang";
		if (ownedBy === "llamacpp") return "llama.cpp";
		if (ownedBy === "llama-swap") return "llama-swap";
		// A proxy (llama-swap, nginx) removes the engine headers. These two body
		// values stay: LM Studio and Ollama write them on each `/v1/models` entry.
		if (ownedBy === "organization_owner") return "LM Studio";
		if (ownedBy === "library") return "Ollama";
	}
	for (const m of models) {
		if (m.basalt && typeof m.basalt === "object" && !Array.isArray(m.basalt)) return "Basalt";
		const meta = m.meta && typeof m.meta === "object" && !Array.isArray(m.meta) ? (m.meta as Record<string, unknown>) : undefined;
		if (meta?.llamaswap && typeof meta.llamaswap === "object" && !Array.isArray(meta.llamaswap)) return "llama-swap";
		// MTPLX /v1/models entries carry a `capability` field (chat/embedding/rerank)
		if (typeof m.capability === "string" && (m.capability as string).length > 0) return "MTPLX";
		// vLLM /v1/models entries include both `root` and `max_model_len` (after Splash/oMLX/Basalt/llama-swap/MTPLX above).
		if (typeof m.root === "string" && m.root.length > 0 && positive(m.max_model_len) !== undefined) return "vLLM";
	}
	for (const m of models) {
		if (String(m.id ?? "").includes(":")) return "Ollama";
	}
	return "OpenAI-compatible";
}

// ---------------------------------------------------------------------------
// Raw field parsing helpers
// ---------------------------------------------------------------------------

function tryNum(v: unknown): number | null {
	if (typeof v === "number" && !isNaN(v)) return v;
	if (typeof v === "string") {
		const n = parseInt(v, 10);
		return isNaN(n) ? null : n;
	}
	return null;
}

function finiteNumber(v: unknown): number | undefined {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	return undefined;
}

function nonNegative(v: unknown): number | undefined {
	const n = finiteNumber(v);
	return n !== undefined && n >= 0 ? n : undefined;
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseArgValue(args: string[] | undefined, flag: string): number | null {
	if (!args) return null;
	const eqPrefix = `${flag}=`;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === flag && i + 1 < args.length) {
			const n = parseInt(args[i + 1], 10);
			return isNaN(n) ? null : n;
		}
		if (args[i].startsWith(eqPrefix)) {
			const n = parseInt(args[i].slice(eqPrefix.length), 10);
			return isNaN(n) ? null : n;
		}
	}
	return null;
}

function parseSignedIntArg(args: string[] | undefined, flag: string): number | null {
	if (!args) return null;
	const eqPrefix = `${flag}=`;
	let found: number | null = null;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === flag && i + 1 < args.length) {
			const raw = args[i + 1].trim();
			if (/^-?\d+$/.test(raw)) found = parseInt(raw, 10);
		} else if (args[i].startsWith(eqPrefix)) {
			const raw = args[i].slice(eqPrefix.length).trim();
			if (/^-?\d+$/.test(raw)) found = parseInt(raw, 10);
		}
	}
	return found;
}

function parsePresetValue(preset: string | undefined, key: string): number | null {
	if (!preset) return null;
	const m = preset.match(new RegExp(`${key}\\s*=\\s*(\\d+)`, "i"));
	if (m) {
		const n = parseInt(m[1], 10);
		return isNaN(n) ? null : n;
	}
	return null;
}

function parseStringPreset(preset: string | undefined, key: string): string | null {
	if (!preset) return null;
	const m = preset.match(new RegExp(`(?:^|\\r?\\n)\\s*${escapeRegex(key)}\\s*=\\s*([^\\r\\n#;]+)`, "i"));
	if (!m) return null;
	const raw = m[1].trim();
	if (!raw) return null;
	if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
		return raw.slice(1, -1).trim();
	}
	return raw;
}

function parseSignedIntPreset(preset: string | undefined, key: string): number | null {
	const raw = parseStringPreset(preset, key);
	if (raw === null || !/^-?\d+$/.test(raw)) return null;
	const n = parseInt(raw, 10);
	return isNaN(n) ? null : n;
}

function parseBoolValue(raw: string): boolean | null {
	const lower = raw.trim().toLowerCase();
	if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") return true;
	if (lower === "false" || lower === "0" || lower === "off" || lower === "no") return false;
	return null;
}

function parseBoolArg(
	args: string[] | undefined,
	positiveFlag: string,
	negativeFlag?: string,
): boolean | undefined {
	if (!args) return undefined;
	const posEq = `${positiveFlag}=`;
	const negEq = negativeFlag ? `${negativeFlag}=` : undefined;
	let result: boolean | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === positiveFlag) {
			const next = i + 1 < args.length ? parseBoolValue(args[i + 1]) : null;
			if (next !== null) {
				result = next;
				i++;
			} else {
				result = true;
			}
		} else if (arg.startsWith(posEq)) {
			const val = parseBoolValue(arg.slice(posEq.length));
			if (val !== null) result = val;
		} else if (negativeFlag && arg === negativeFlag) {
			const next = i + 1 < args.length ? parseBoolValue(args[i + 1]) : null;
			if (next !== null) {
				result = !next;
				i++;
			} else {
				result = false;
			}
		} else if (negEq && arg.startsWith(negEq)) {
			const val = parseBoolValue(arg.slice(negEq.length));
			if (val !== null) result = !val;
		}
	}
	return result;
}

function parseBoolPreset(preset: string | undefined, key: string): boolean | undefined {
	const raw = parseStringPreset(preset, key);
	if (raw === null) return undefined;
	const val = parseBoolValue(raw);
	return val === null ? undefined : val;
}

function parseCacheDiskArg(args: string[] | undefined): string | boolean | undefined {
	if (!args) return undefined;
	let result: string | boolean | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--no-cache-disk") {
			result = false;
		} else if (arg === "--cache-disk") {
			const next = i + 1 < args.length ? args[i + 1] : undefined;
			if (next !== undefined && next !== "" && !next.startsWith("-")) {
				const boolVal = parseBoolValue(next);
				result = boolVal !== null ? boolVal : next;
				i++;
			} else {
				result = true;
			}
		} else if (arg.startsWith("--cache-disk=")) {
			const val = arg.slice("--cache-disk=".length).trim();
			const boolVal = parseBoolValue(val);
			result = boolVal !== null ? boolVal : val || true;
		}
	}
	return result;
}

function parseCacheDiskPreset(preset: string | undefined): string | boolean | undefined {
	const raw = parseStringPreset(preset, "cache-disk");
	if (raw === null || raw === "") return undefined;
	const boolVal = parseBoolValue(raw);
	return boolVal !== null ? boolVal : raw;
}

function mergeCacheInfo(prev?: ModelCacheInfo, next?: ModelCacheInfo): ModelCacheInfo | undefined {
	if (!prev && !next) return undefined;
	const merged = withoutUndefined({ ...(prev ?? {}), ...(next ?? {}) });
	return Object.keys(merged).length > 0 ? merged : undefined;
}

function extractLlamaStatusCache(
	args: string[] | undefined,
	preset: string | undefined,
	statusValue?: unknown,
): ModelCacheInfo | undefined {
	const cache: ModelCacheInfo = {};
	const parallel =
		positive(parseSignedIntArg(args, "--parallel")) ??
		positive(parseSignedIntArg(args, "-np")) ??
		positive(parseSignedIntPreset(preset, "parallel"));
	if (parallel !== undefined) cache.parallel = parallel;

	const cacheRam =
		parseSignedIntArg(args, "--cache-ram") ??
		parseSignedIntArg(args, "-cram") ??
		parseSignedIntPreset(preset, "cache-ram");
	if (cacheRam !== null) cache.cacheRam = cacheRam;

	const cacheDisk = parseCacheDiskArg(args) ?? parseCacheDiskPreset(preset);
	if (cacheDisk !== undefined) cache.cacheDisk = cacheDisk;

	const swaFull = parseBoolArg(args, "--swa-full", "--no-swa-full") ?? parseBoolPreset(preset, "swa-full");
	if (swaFull !== undefined) cache.swaFull = swaFull;

	let noContextShift = parseBoolArg(args, "--no-context-shift", "--context-shift");
	if (noContextShift === undefined) {
		noContextShift = parseBoolPreset(preset, "no-context-shift");
		if (noContextShift === undefined) {
			const ctxShift = parseBoolPreset(preset, "context-shift");
			if (ctxShift !== undefined) noContextShift = !ctxShift;
		}
	}
	if (noContextShift !== undefined) cache.noContextShift = noContextShift;

	const sleepIdleSeconds =
		parseSignedIntArg(args, "--sleep-idle-seconds") ?? parseSignedIntPreset(preset, "sleep-idle-seconds");
	if (sleepIdleSeconds !== null) cache.sleepIdleSeconds = sleepIdleSeconds;

	const endpointSlots = parseBoolArg(args, "--slots", "--no-slots") ?? parseBoolPreset(preset, "slots");
	if (endpointSlots !== undefined) cache.endpointSlots = endpointSlots;

	if (statusValue === "sleeping") cache.isSleeping = true;

	return Object.keys(cache).length > 0 ? cache : undefined;
}

function extractLlamaPropsCache(props: Record<string, unknown>): ModelCacheInfo | undefined {
	const cache: ModelCacheInfo = {};
	const totalSlots = positive(props.total_slots);
	if (totalSlots !== undefined) cache.totalSlots = totalSlots;
	if (typeof props.endpoint_slots === "boolean") cache.endpointSlots = props.endpoint_slots;
	if (typeof props.is_sleeping === "boolean") cache.isSleeping = props.is_sleeping;
	return Object.keys(cache).length > 0 ? cache : undefined;
}

function extractBasaltCache(
	rawModel: Record<string, unknown> | undefined,
	props: Record<string, unknown> | undefined,
): ModelCacheInfo | undefined {
	const cache: ModelCacheInfo = {};
	const rawBasalt = rawModel ? asRecord(rawModel.basalt) : {};
	const propsBasalt = props ? asRecord(props.basalt) : {};
	const kvFormat =
		(typeof rawBasalt.kv === "string" && rawBasalt.kv ? rawBasalt.kv : undefined) ??
		(typeof propsBasalt.kv === "string" && propsBasalt.kv ? propsBasalt.kv : undefined);
	if (kvFormat) cache.kvFormat = kvFormat;

	const kvSupported =
		asStrings(rawModel ? asRecord(rawModel.kv).supported : undefined) ??
		asStrings(props ? asRecord(props.kv).supported : undefined);
	if (kvSupported && kvSupported.length > 0) cache.kvSupported = kvSupported;

	if (props) {
		const totalSlots = positive(props.total_slots);
		if (totalSlots !== undefined) cache.totalSlots = totalSlots;
	}

	let engineVersion =
		(typeof propsBasalt.version === "string" && propsBasalt.version ? propsBasalt.version : undefined) ??
		(typeof rawBasalt.version === "string" && rawBasalt.version ? rawBasalt.version : undefined);
	if (!engineVersion && props && typeof props.build_info === "string") {
		const m = props.build_info.match(/^basalt\s+v?(\d+\.\d+(?:\.\d+)?)/i);
		if (m) engineVersion = m[1];
	}
	if (engineVersion) cache.engineVersion = engineVersion;

	return Object.keys(cache).length > 0 ? cache : undefined;
}

// ---------------------------------------------------------------------------
// Model config extraction (reads real server data, null for anything missing)
// ---------------------------------------------------------------------------

export function extractModelConfig(raw: Record<string, unknown>): ModelConfig {
	const id = String(raw.id ?? "");
	const name = String(raw.name ?? id);
	const status = (raw.status && typeof raw.status === "object" ? raw.status : undefined) as
		| Record<string, unknown>
		| undefined;
	const args = status?.args as string[] | undefined;
	const preset = status?.preset as string | undefined;
	const enriched = (raw[ENRICH_KEY] ?? {}) as ModelEnrichment;
	const isLlamaSwap =
		String(raw.owned_by ?? "").toLowerCase() === "llama-swap" ||
		Object.keys(asRecord(asRecord(raw.meta).llamaswap)).length > 0;
	const isLlamaCpp =
		String(raw.owned_by ?? "").toLowerCase() === "llamacpp" || enriched.serverType === "llama.cpp";
	const isSplash =
		String(raw.owned_by ?? "").toLowerCase() === "splash" || enriched.serverType === "Splash";
	const isSglang =
		String(raw.owned_by ?? "").toLowerCase() === "sglang" || enriched.serverType === "SGLang";

	// Context window: positive runtime args/preset/meta.n_ctx win over generic
	// context_length (llama.cpp b13432 sets context_length to n_ctx_train even when
	// --ctx-size is lower; --ctx-size 0 falls through to context_length). For
	// llama.cpp, llama-swap, Splash, and SGLang, native enrichment (/props, /status,
	// /get_server_info, or /upstream/<member>) is the authoritative runtime window and beats catalog defaults.
	const runtimeContext =
		positive(parseArgValue(args, "--ctx-size")) ??
		positive(parseArgValue(args, "-c")) ??
		positive(parsePresetValue(preset, "ctx-size")) ??
		positive(asRecord(raw.meta).n_ctx) ??
		null;
	const catalogContext =
		tryNum(raw.context_length) ??
		tryNum(raw.context_window) ??
		tryNum(raw.max_model_len) ??
		tryNum(raw.max_context_len) ??
		tryNum(raw.max_context_length);
	const contextWindow =
		isLlamaSwap || isLlamaCpp || isSplash || isSglang
			? (enriched.contextWindow ?? runtimeContext ?? catalogContext ?? null)
			: (runtimeContext ?? catalogContext ?? enriched.contextWindow ?? null);

	// Max output tokens
	let maxTokens =
		tryNum(raw.max_tokens) ??
		tryNum(raw.max_output_tokens) ??
		tryNum(raw.max_completion_tokens) ??
		parseArgValue(args, "--n-predict") ??
		parseArgValue(args, "--predict") ??
		parsePresetValue(preset, "n-predict");
	if (maxTokens === null) maxTokens = enriched.maxTokens ?? null;

	// Reasoning
	let reasoning: boolean | null = null;
	if (Array.isArray(raw.capabilities)) reasoning = (raw.capabilities as string[]).includes("reasoning");
	if (reasoning === null && raw.reasoning !== undefined) {
		if (typeof raw.reasoning === "object" && raw.reasoning !== null && !Array.isArray(raw.reasoning)) {
			const r = raw.reasoning as Record<string, unknown>;
			if (Array.isArray(r.supported_efforts)) {
				// Basalt reports `reasoning: { supported_efforts: [...], default_effort: ... }`.
				// A model with only "none" has no reasoning control.
				const active = (r.supported_efforts as unknown[]).filter(
					(v): v is string => typeof v === "string" && v !== "none" && v !== "off",
				);
				reasoning = active.length > 0;
			} else if ("thinks" in r || Array.isArray(r.efforts)) {
				// Splash reports `reasoning: { thinks: boolean | null, efforts: string[], default: string | null }`.
				// `NO_REASONING` (`{ thinks: null, efforts: [], default: null }`) means no reasoning control.
				const active = (asStrings(r.efforts) ?? []).filter((v) => v !== "none" && v !== "off");
				reasoning = typeof r.thinks === "boolean" || active.length > 0;
			} else {
				reasoning = !!raw.reasoning;
			}
		} else {
			reasoning = !!raw.reasoning;
		}
	}
	if (reasoning === null) {
		const budget = parseArgValue(args, "--reasoning-budget") ?? parsePresetValue(preset, "reasoning-budget");
		if (budget !== null) reasoning = budget !== 0;
	}
	if (reasoning === null && enriched.thinkingDefault === true) reasoning = true;

	// Input modalities
	let input: string[] | null = null;
	let hasVision = false;

	// 1. Standard architecture.input_modalities (vLLM, SGLang, etc.)
	if (raw.architecture && typeof raw.architecture === "object") {
		const arch = raw.architecture as Record<string, unknown>;
		const modalities = arch.input_modalities as string[] | undefined;
		if (Array.isArray(modalities) && modalities.length > 0) {
			input = [];
			for (const m of modalities) {
				const l = m.toLowerCase();
				if (l.includes("text") && !input.includes("text")) input.push("text");
				if ((l.includes("image") || l.includes("vision")) && !input.includes("image")) {
					input.push("image");
					hasVision = true;
				}
			}
		}
		// Also check for vision-specific architecture keys
		if (!hasVision && (arch.vision_config || arch.vision_model || arch.mm_proj || arch.multi_modal_projector)) {
			hasVision = true;
		}
	}

	// 2. Top-level input_modalities (Splash: ["text", "image", "pdf"] — filter out non-Pi modalities like "pdf")
	if (!input && Array.isArray(raw.input_modalities) && raw.input_modalities.length > 0) {
		const parsed: string[] = [];
		for (const item of raw.input_modalities) {
			if (typeof item !== "string") continue;
			const l = item.toLowerCase();
			if (l.includes("text") && !parsed.includes("text")) parsed.push("text");
			if ((l.includes("image") || l.includes("vision")) && !parsed.includes("image")) {
				parsed.push("image");
				hasVision = true;
			}
		}
		if (parsed.length > 0) input = parsed;
	}

	// 2b. Direct input array on the model object
	if (!input && Array.isArray(raw.input)) {
		input = raw.input as string[];
		if (input.includes("image")) hasVision = true;
	}

	// 2c. Top-level vision boolean (Splash: `vision: true | false`)
	if (!hasVision && raw.vision === true) hasVision = true;

	// 3. llama.cpp: --mmproj flag in args or preset (multimodal projector file)
	if (!hasVision && args) {
		for (const a of args) {
			if (a.startsWith("--mmproj") || a.startsWith("--vision")) {
				hasVision = true;
				break;
			}
		}
	}
	if (!hasVision && preset) {
		if (/mmproj|vision/i.test(preset)) {
			hasVision = true;
		}
	}

	// 4. oMLX: check for vision-specific capabilities or model tags
	if (!hasVision && Array.isArray(raw.capabilities)) {
		const caps = (raw.capabilities as string[]).map((c: string) => c.toLowerCase());
		if (caps.some((c: string) => c.includes("vision") || c.includes("image") || c.includes("multimodal"))) {
			hasVision = true;
		}
	}

	// 5. Enrichment: native endpoint reports an authoritative VLM flag (llama.cpp /props)
	if (!hasVision && enriched.vision === true) hasVision = true;

	// 6. oMLX: `model_type` on the /v1/models entry (`vlm` = image input, `llm` = text only)
	const rawModelType = typeof raw.model_type === "string" && raw.model_type ? raw.model_type : null;
	const modelType = enriched.modelType ?? rawModelType;
	if (!hasVision && rawModelType?.toLowerCase() === "vlm") hasVision = true;

	// The server fact. A positive sign wins. Without one, a "no" from the server
	// (a native flag, `model_type: llm`, or a modality list with no image) gives false.
	// Exception: llama-swap synthesizes text-only `architecture.input_modalities` on
	// proxy entries (even after unloading a VLM), so a text-only list there is not
	// an authoritative "no" — leave vision null so enrichment or family decides.
	let vision: boolean | null = null;
	if (hasVision) vision = true;
	else if (
		enriched.vision === false ||
		raw.vision === false ||
		rawModelType?.toLowerCase() === "llm" ||
		(input !== null && !isLlamaSwap)
	) {
		vision = false;
	}

	// Thinking controls that the server reports (oMLX status, Basalt, Splash, Ollama, LM Studio, llama.cpp chat template)
	let thinking: ServerThinkingReport | null = null;
	if (enriched.hasThinkingReport || enriched.chatTemplate) {
		thinking = {};
		if (enriched.hasThinkingReport) {
			thinking.thinkingDefault = enriched.thinkingDefault;
			thinking.preserveThinkingDefault = enriched.preserveThinkingDefault;
			thinking.reasoningEfforts = enriched.reasoningEfforts;
		}
		if (enriched.chatTemplate) thinking.chatTemplate = enriched.chatTemplate;
	} else {
		const splashInline: ModelEnrichment = {};
		if (applySplashReasoning(splashInline, raw, undefined) && splashInline.hasThinkingReport) {
			thinking = {
				thinkingDefault: splashInline.thinkingDefault,
				preserveThinkingDefault: splashInline.preserveThinkingDefault,
				reasoningEfforts: splashInline.reasoningEfforts,
			};
		}
	}

	// 7. Build final input array — always include "text", add "image" if vision detected
	if (hasVision) {
		input = input && input.includes("image") ? input : ["text", "image"];
	} else if (!input) {
		input = ["text"];
	} else if (!input.includes("text")) {
		input.unshift("text");
	}

	let loaded = status?.value === "loaded" ? true : status?.value === "unloaded" ? false : undefined;
	if (typeof enriched.loaded === "boolean") loaded = enriched.loaded;
	const source = String(raw.source ?? (status ? "server args" : "api"));

	const config: ModelConfig = { id, name, contextWindow, maxTokens, reasoning, input, source, loaded, vision, modelType, thinking };
	if (enriched.maxContextWindow !== undefined) config.maxContextWindow = enriched.maxContextWindow;
	// The origin is true only when the registered value is the native value.
	if (enriched.contextWindowFrom && contextWindow === enriched.contextWindow) {
		config.contextWindowFrom = enriched.contextWindowFrom;
	}
	if (enriched.serverType) config.serverType = enriched.serverType;
	const inlineCache = mergeCacheInfo(
		extractBasaltCache(raw, undefined),
		extractLlamaStatusCache(args, preset, status?.value),
	);
	const mergedCache = mergeCacheInfo(inlineCache, enriched.cache);
	if (mergedCache) config.cache = mergedCache;
	return config;
}

// ---------------------------------------------------------------------------
// Live probe: OpenAI catalogue + native enrichment
// ---------------------------------------------------------------------------

export interface ScannedCatalog {
	models: Record<string, unknown>[];
	serverType: string;
	/** The result of the native calls. Not set = the catalogue comes from the cache. */
	enrichment?: EnrichmentResult;
}

export async function fetchModels(
	baseUrl: string,
	apiKey?: string,
	signal?: AbortSignal,
	options: ScanOptions = {},
): Promise<ScannedCatalog> {
	const url = baseUrl.replace(/\/+$/, "") + "/v1/models";
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

	const response = await fetch(url, { headers, signal: joinSignals(signal, options.timeoutMs) });
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`HTTP ${response.status}: ${redactSecret(body.slice(0, 200), apiKey)}`);
	}
	const data = (await response.json()) as Record<string, unknown>;
	if (!data || typeof data !== "object" || !Array.isArray(data.data)) {
		throw new Error("Invalid /v1/models response: expected a data array.");
	}
	const models = data.data.filter(
		(model): model is Record<string, unknown> =>
			!!model && typeof model === "object" && typeof (model as Record<string, unknown>).id === "string" &&
			(model as Record<string, unknown>).id !== "",
	);
	if (models.length !== data.data.length) {
		throw new Error("Invalid /v1/models response: every model must have a non-empty string id.");
	}
	let serverType = detectServerType(response.headers, models);
	const serverHeader = response.headers.get("server") ?? undefined;
	const enrichment = await enrichModels(baseUrl, apiKey, serverType, models, { ...options, signal, serverHeader });
	if (serverType === "OpenAI-compatible") {
		const confirmed = models
			.map((model) => enrichmentOf(model)?.serverType)
			.find((st) => st === "vLLM" || st === "SGLang");
		if (confirmed) serverType = confirmed;
	}
	// The models are registered before the scan is recorded. Thus the earlier
	// values go back into the models here, before the registration.
	if (enrichment === "failed" && options.previous) restoreEnrichment(models, options.previous);
	return { models, serverType, enrichment };
}

function enrichmentOf(model: Record<string, unknown>): ModelEnrichment | undefined {
	const value = model[ENRICH_KEY];
	return value && typeof value === "object" ? (value as ModelEnrichment) : undefined;
}

function enrichmentById(models: readonly Record<string, unknown>[] | undefined): Map<string, ModelEnrichment> {
	const byId = new Map<string, ModelEnrichment>();
	for (const model of models ?? []) {
		const enrichment = enrichmentOf(model);
		if (enrichment) byId.set(String(model.id ?? ""), enrichment);
	}
	return byId;
}

function withoutUndefined<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function restoreModelEnrichment(
	model: Record<string, unknown>,
	earlier: ReadonlyMap<string, ModelEnrichment>,
): void {
	const old = earlier.get(String(model.id ?? ""));
	if (!old) return;
	const { loaded: _loaded, ...kept } = old;
	if (kept.contextWindowFrom === "loaded") kept.contextWindowFrom = "last-seen";
	const current = withoutUndefined(enrichmentOf(model) ?? {});
	const mergedCache = mergeCacheInfo(kept.cache, current.cache);
	const merged: ModelEnrichment = { ...kept, ...current };
	if (mergedCache) merged.cache = mergedCache;
	else delete merged.cache;
	model[ENRICH_KEY] = merged;
}

/**
 * A native call failed. Copy the native data of the earlier scan into each
 * model with the same id. A value of this scan wins over an earlier value.
 * The earlier load state is not copied.
 */
export function restoreEnrichment(
	models: Record<string, unknown>[],
	previous: readonly Record<string, unknown>[] | undefined,
): void {
	const earlier = enrichmentById(previous);
	for (const model of models) restoreModelEnrichment(model, earlier);
}

function mergeEnrichment(model: Record<string, unknown>, enrichment: ModelEnrichment): void {
	const values = withoutUndefined(enrichment);
	if (Object.keys(values).length === 0) return;
	const existing = enrichmentOf(model);
	const mergedCache = mergeCacheInfo(existing?.cache, values.cache);
	const merged: ModelEnrichment = { ...existing, ...values };
	if (mergedCache) merged.cache = mergedCache;
	else delete merged.cache;
	model[ENRICH_KEY] = merged;
}

/**
 * Set the registered context of each model of an Ollama or LM Studio source.
 * A loaded model has the context of its load. A model that is not loaded has
 * the value of its last load (from the cache). A model that was never seen
 * loaded has the value of another loaded model of the source, but not more
 * than its own maximum. Only a loaded chat model gives that value: an
 * embedding, speech or helper model has a context that does not apply. With
 * none of these, the context stays unknown.
 */
function applyLoadedContext(
	models: Record<string, unknown>[],
	loadedContext: ReadonlyMap<string, number>,
	previous: readonly Record<string, unknown>[] | undefined,
): void {
	const earlier = enrichmentById(previous);
	let otherModel: number | undefined;
	for (const model of models) {
		const id = String(model.id ?? "");
		const context = loadedContext.get(id);
		if (context === undefined) continue;
		if (detectModelKind(id, undefined, enrichmentOf(model)?.modelType) !== "chat") continue;
		// The same value for each catalogue order: the lowest loaded chat context.
		otherModel = otherModel === undefined ? context : Math.min(otherModel, context);
	}
	for (const model of models) {
		const id = String(model.id ?? "");
		const now = loadedContext.get(id);
		if (now !== undefined) {
			mergeEnrichment(model, { contextWindow: now, contextWindowFrom: "loaded" });
			continue;
		}
		const old = earlier.get(id);
		if (old?.contextWindow !== undefined && (old.contextWindowFrom === "loaded" || old.contextWindowFrom === "last-seen")) {
			mergeEnrichment(model, { contextWindow: old.contextWindow, contextWindowFrom: "last-seen" });
		} else if (otherModel !== undefined) {
			const maximum = enrichmentOf(model)?.maxContextWindow;
			mergeEnrichment(model, {
				contextWindow: maximum !== undefined ? Math.min(otherModel, maximum) : otherModel,
				contextWindowFrom: "other-model",
			});
		}
	}
}

function positive(value: unknown): number | undefined {
	const n = tryNum(value);
	return n !== null && n > 0 ? n : undefined;
}

type NativeAnswer = { state: "ok"; data: Record<string, unknown>; headers?: Headers } | { state: "missing" | "failed" };

/** `failed` when a call failed, else `ok` when a call gave data, else `none`. */
function enrichmentResult(...answers: NativeAnswer[]): EnrichmentResult {
	if (answers.some((answer) => answer.state === "failed")) return "failed";
	return answers.some((answer) => answer.state === "ok") ? "ok" : "none";
}

function asRecord(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStrings(v: unknown): string[] | undefined {
	return Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : undefined;
}

/** Match a single-model `/props` payload to the one model in `models` that it describes. */
function matchPropsTarget(
	models: Record<string, unknown>[],
	props: Record<string, unknown>,
): Record<string, unknown> | undefined {
	if (models.length === 1) return models[0];
	const names = new Set<string>();
	if (typeof props.model_alias === "string" && props.model_alias) names.add(props.model_alias);
	if (typeof props.model_path === "string" && props.model_path) {
		const file = props.model_path.split(/[\\/]/).pop() ?? "";
		if (file) names.add(file).add(file.replace(/\.(?:gguf|basalt)$/i, ""));
	}
	return models.find((m) => names.has(String(m.id ?? "")));
}

function normalizeServerTypeName(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const lower = trimmed.toLowerCase();
	if (lower === "basalt") return "Basalt";
	if (lower === "splash") return "Splash";
	if (lower === "llama.cpp" || lower === "llamacpp" || lower === "llama-cpp" || lower === "llama-server") {
		return "llama.cpp";
	}
	if (lower === "omlx") return "oMLX";
	if (lower === "ollama") return "Ollama";
	if (lower === "lm studio" || lower === "lmstudio" || lower === "lm-studio") return "LM Studio";
	if (lower === "vllm") return "vLLM";
	if (lower === "sglang") return "SGLang";
	if (lower === "mtplx") return "MTPLX";
	return trimmed;
}

/**
 * Parse thinking metadata from an oMLX `/v1/models/status` entry.
 *
 * oMLX populates `thinking_default`, `preserve_thinking_default` and
 * `reasoning_efforts` by inspecting a Jinja chat template (`model_discovery.py`).
 * Models whose prompt is rendered in code (such as `qwen4_moe` or `mistral_large5`)
 * have all three set to `null`, while `reasoning_levels` (`admin/routes.py`)
 * carries the authoritative stops (for example `["off", "low", "high", "xhigh"]`,
 * `["low", "high", "max"]`, `["off", "on"]`, or `[]` for non-thinking models).
 *
 * - Template facts take precedence when any of them is non-null (for example
 *   `reasoning_efforts: []` on Inkling 2 Mini stays `[]` so family efforts apply).
 * - When all template fields are null/absent and `reasoning_levels` is present,
 *   active levels yield a thinking report with `preserveThinkingDefault` left
 *   `undefined` (template not probed, so the family can supply `readsPreserve`);
 *   an empty list (or only `"off"`/`"none"`) reports no thinking control.
 * - When all four fields are null/absent, no report is recorded so the family
 *   file is not suppressed.
 */
function applyOmlxThinking(e: ModelEnrichment, entry: Record<string, unknown>): void {
	const thinkingDefault = typeof entry.thinking_default === "boolean" ? entry.thinking_default : null;
	const preserveThinkingDefault =
		typeof entry.preserve_thinking_default === "boolean" ? entry.preserve_thinking_default : null;
	const reasoningEfforts = asStrings(entry.reasoning_efforts) ?? null;
	const rawLevels = asStrings(entry.reasoning_levels);
	const hasTemplateFacts =
		thinkingDefault !== null || preserveThinkingDefault !== null || reasoningEfforts !== null;

	const normalizedLevels = rawLevels
		? [...new Set(rawLevels.map((v) => v.trim().toLowerCase()).filter((v) => v.length > 0))]
		: undefined;
	const hasOff = normalizedLevels?.includes("off") ?? false;
	const hasOn = normalizedLevels?.includes("on") ?? false;
	const knownEfforts =
		normalizedLevels?.filter((v) => (EFFORT_SCALE as readonly string[]).includes(v)) ?? [];
	const activeEfforts = knownEfforts.filter((v) => v !== "none");
	const levelsHaveControl = activeEfforts.length > 0 || (hasOff && hasOn);

	if (hasTemplateFacts) {
		e.hasThinkingReport = true;
		e.thinkingDefault = thinkingDefault ?? (hasOff && levelsHaveControl ? true : null);
		e.preserveThinkingDefault = preserveThinkingDefault;
		e.reasoningEfforts =
			reasoningEfforts ??
			(activeEfforts.length > 0 ? (hasOff ? activeEfforts : knownEfforts) : null);
		return;
	}

	if (normalizedLevels !== undefined) {
		e.hasThinkingReport = true;
		if (levelsHaveControl) {
			e.thinkingDefault = hasOff ? true : null;
			e.reasoningEfforts =
				activeEfforts.length > 0 ? (hasOff ? activeEfforts : knownEfforts) : null;
		} else {
			e.thinkingDefault = null;
			e.preserveThinkingDefault = null;
			e.reasoningEfforts = null;
		}
	}
}

function applyReasoningEfforts(
	e: ModelEnrichment,
	reasoning: Record<string, unknown>,
	preserveDefault: boolean | null | undefined,
): boolean {
	const supportedEfforts = asStrings(reasoning.supported_efforts);
	if (supportedEfforts === undefined) return false;
	const hasOff = supportedEfforts.includes("none") || supportedEfforts.includes("off");
	const activeEfforts = supportedEfforts.filter((v) => v !== "none" && v !== "off");
	const defaultEffort = typeof reasoning.default_effort === "string" ? reasoning.default_effort : null;
	const defaultOn = defaultEffort !== null && defaultEffort !== "none" && defaultEffort !== "off";
	e.hasThinkingReport = true;
	if (activeEfforts.length === 0) {
		// Model has no reasoning control (supported_efforts: ["none"]).
		e.thinkingDefault = null;
		e.reasoningEfforts = null;
		e.preserveThinkingDefault = null;
	} else if (activeEfforts.length === 1 && hasOff) {
		// Switch-only model (one thinking-on tier plus "none").
		e.thinkingDefault = defaultOn;
		e.reasoningEfforts = null;
		if (preserveDefault !== undefined) e.preserveThinkingDefault = preserveDefault;
	} else {
		e.thinkingDefault = hasOff ? defaultOn : null;
		e.reasoningEfforts = activeEfforts;
		if (preserveDefault !== undefined) e.preserveThinkingDefault = preserveDefault;
	}
	return true;
}

/**
 * Extract thinking controls from Basalt's `/v1/models` `reasoning` object
 * (`{ supported_efforts, default_effort }`) and `/props` `chat_template_caps`.
 */
function buildBasaltEnrichment(
	rawModel: Record<string, unknown> | undefined,
	props: Record<string, unknown> | undefined,
): ModelEnrichment {
	const e: ModelEnrichment = {};
	if (props) {
		const nCtx = positive(asRecord(props.default_generation_settings).n_ctx);
		if (nCtx !== undefined) e.contextWindow = nCtx;
		const visionFlag = asRecord(props.modalities).vision;
		if (typeof visionFlag === "boolean") e.vision = visionFlag;
	}
	if (rawModel) {
		if (e.contextWindow === undefined) {
			e.contextWindow = positive(rawModel.context_length) ?? positive(asRecord(rawModel.meta).n_ctx);
		}
		if (e.vision === undefined) {
			const modalities = asStrings(asRecord(rawModel.architecture).input_modalities);
			if (modalities && modalities.length > 0) {
				e.vision = modalities.some((m) => {
					const l = m.toLowerCase();
					return l.includes("image") || l.includes("vision");
				});
			}
		}
		const statusValue = asRecord(rawModel.status).value;
		if (statusValue === "loaded" && props?.is_sleeping !== true && rawModel.asleep !== true) {
			e.loaded = true;
		} else if (statusValue === "unloaded" || props?.is_sleeping === true || rawModel.asleep === true) {
			e.loaded = false;
		}
	} else if (props?.is_sleeping === true) {
		e.loaded = false;
	}
	const hasPropsCaps =
		!!props &&
		!!props.chat_template_caps &&
		typeof props.chat_template_caps === "object" &&
		!Array.isArray(props.chat_template_caps);
	const caps = hasPropsCaps ? asRecord(props.chat_template_caps) : {};
	const preserveDefault = hasPropsCaps ? (caps.supports_preserve_reasoning === true ? true : null) : undefined;
	const reasoning = rawModel ? asRecord(rawModel.reasoning) : {};
	if (applyReasoningEfforts(e, reasoning, preserveDefault)) {
		// Reasoning controls extracted from supported_efforts.
	} else if (caps.supports_reasoning_effort === false) {
		e.hasThinkingReport = true;
		e.thinkingDefault = null;
		e.reasoningEfforts = null;
		e.preserveThinkingDefault = null;
	} else if (props && typeof props.chat_template === "string" && props.chat_template.includes("{%")) {
		// Only parse actual Jinja templates; Basalt's Python encoders put a description string here.
		e.chatTemplate = props.chat_template;
	}
	const cache = extractBasaltCache(rawModel, props);
	if (cache) e.cache = cache;
	return e;
}

/**
 * Parse Splash's `chat_template.later_system` report from `GET /status`.
 * Accepts either a single string (`"native" | "patched" | "unsupported"`) or
 * a `{ templateName: status }` dict (matching `splash pi` launcher semantics:
 * supported iff non-empty and every template reports `"native"` or `"patched"`).
 */
function parseSplashLaterSystem(value: unknown): "native" | "patched" | "unsupported" | undefined {
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "native" || normalized === "patched" || normalized === "unsupported") {
			return normalized;
		}
		return undefined;
	}
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const entries = Object.values(value as Record<string, unknown>);
		if (entries.length === 0) return undefined;
		let allNative = true;
		for (const item of entries) {
			if (typeof item !== "string") return "unsupported";
			const normalized = item.trim().toLowerCase();
			if (normalized === "native") continue;
			if (normalized === "patched") {
				allNative = false;
				continue;
			}
			return "unsupported";
		}
		return allNative ? "native" : "patched";
	}
	return undefined;
}

/**
 * Extract thinking controls from Splash's `/v1/models` `reasoning` object
 * (`{ thinks: boolean | null, efforts: string[], default: string | null }`)
 * combined with `/status` `reasoning_switch`.
 */
function applySplashReasoning(
	e: ModelEnrichment,
	rawModel: Record<string, unknown> | undefined,
	status: Record<string, unknown> | undefined,
): boolean {
	if (!rawModel || typeof rawModel.reasoning !== "object" || rawModel.reasoning === null || Array.isArray(rawModel.reasoning)) {
		return false;
	}
	const r = rawModel.reasoning as Record<string, unknown>;
	if (!("thinks" in r) && !Array.isArray(r.efforts)) return false;

	const thinks = typeof r.thinks === "boolean" ? r.thinks : null;
	const rawEfforts = asStrings(r.efforts) ?? [];
	const activeEfforts = rawEfforts.filter((v) => v !== "none" && v !== "off");

	e.hasThinkingReport = true;
	if (thinks === null && activeEfforts.length === 0) {
		// Splash NO_REASONING (`{ thinks: null, efforts: [], default: null }` — non-reasoning
		// model or server locked with `--reasoning-effort`).
		e.thinkingDefault = null;
		e.reasoningEfforts = null;
		e.preserveThinkingDefault = null;
		return true;
	}
	if (activeEfforts.length === 0) {
		// Toggle-only model (`thinks: true | false, efforts: []`).
		e.thinkingDefault = thinks;
		e.reasoningEfforts = null;
		// Leave `preserveThinkingDefault` undefined so the family file can supply `readsPreserve`.
		return true;
	}

	// Multi-effort model (`efforts` on Splash excludes "none").
	// When `/status` reports `reasoning_switch: false` (e.g. Inkling 2 Mini on Splash),
	// the model has no `enable_thinking` toggle and instead uses effort `"none"` to disable thinking.
	const promptSwitches = typeof status?.reasoning_switch === "boolean" ? status.reasoning_switch : undefined;
	if (promptSwitches === false) {
		e.thinkingDefault = null;
		e.reasoningEfforts = rawEfforts.includes("none") ? [...rawEfforts] : ["none", ...activeEfforts];
	} else {
		e.thinkingDefault = thinks ?? true;
		e.reasoningEfforts = activeEfforts;
	}
	// Leave `preserveThinkingDefault` undefined so the family file can supply `readsPreserve`.
	return true;
}

function extractSplashCache(status: Record<string, unknown> | undefined): ModelCacheInfo | undefined {
	if (!status) return undefined;
	const cache: ModelCacheInfo = {};
	const chatTemplate = asRecord(status.chat_template);
	const laterSystem = parseSplashLaterSystem(chatTemplate.later_system);
	if (laterSystem) cache.splashLaterSystem = laterSystem;
	if (typeof chatTemplate.later_tools === "string" && chatTemplate.later_tools.trim()) {
		cache.splashLaterTools = chatTemplate.later_tools.trim();
	}
	const weights = asRecord(status.weights);
	if (typeof weights.released === "boolean") cache.splashWeightsReleased = weights.released;
	const frontend = asRecord(status.frontend);
	const prepCapacity = positive(frontend.preparation_capacity);
	if (prepCapacity !== undefined) cache.splashPrepCapacity = prepCapacity;
	const gpuShare = asRecord(status.gpu_share);
	const gpuSharePercent = nonNegative(gpuShare.percent);
	if (gpuSharePercent !== undefined) cache.splashGpuSharePercent = gpuSharePercent;
	const disk = asRecord(status.disk);
	const diskUsedBytes = nonNegative(disk.used_bytes);
	if (diskUsedBytes !== undefined) cache.splashDiskUsedBytes = diskUsedBytes;
	const diskCapacityBytes = nonNegative(disk.capacity_bytes);
	if (diskCapacityBytes !== undefined) cache.splashDiskCapacityBytes = diskCapacityBytes;
	return Object.keys(cache).length > 0 ? cache : undefined;
}

function buildSplashEnrichment(
	rawModel: Record<string, unknown> | undefined,
	status: Record<string, unknown> | undefined,
): ModelEnrichment {
	const e: ModelEnrichment = {};
	const ctx =
		positive(asRecord(status?.capabilities).max_context_tokens) ??
		positive(status?.maximum_context_tokens) ??
		positive(rawModel?.context_length) ??
		positive(rawModel?.max_model_len);
	if (ctx !== undefined) e.contextWindow = ctx;

	if (typeof rawModel?.vision === "boolean") {
		e.vision = rawModel.vision;
	} else if (typeof status?.vision === "boolean") {
		e.vision = status.vision;
	} else {
		const modalities = asStrings(rawModel?.input_modalities) ?? asStrings(status?.input_modalities);
		if (modalities && modalities.length > 0) {
			e.vision = modalities.some((m) => {
				const l = m.toLowerCase();
				return l.includes("image") || l.includes("vision");
			});
		}
	}

	if (status) {
		const weights = asRecord(status.weights);
		if (weights.released === true && weights.restoring !== true) {
			e.loaded = false;
		} else if (status.ready === true) {
			e.loaded = true;
		}
	}

	applySplashReasoning(e, rawModel, status);
	const cache = extractSplashCache(status);
	if (cache) e.cache = cache;
	return e;
}

/**
 * Extract cold fallback metadata from llama-swap's official `metadata:` block
 * (issue #264), surfaced under `raw.meta.llamaswap` on both `type: "model"`
 * and `type: "alias"` entries. Used ONLY when the member is unloaded.
 */
function buildLlamaSwapMetadataEnrichment(
	model: Record<string, unknown>,
	parentModel?: Record<string, unknown>,
): ModelEnrichment {
	const ls = asRecord(asRecord(model.meta).llamaswap);
	const parentLs = parentModel && parentModel !== model ? asRecord(asRecord(parentModel.meta).llamaswap) : {};
	const pick = (key: string): unknown => (ls[key] !== undefined ? ls[key] : parentLs[key]);

	const e: ModelEnrichment = {};
	const serverType = normalizeServerTypeName(pick("server_type") ?? pick("serverType"));
	if (serverType) e.serverType = serverType;

	const ctx = positive(pick("context_length")) ?? positive(pick("n_ctx"));
	if (ctx !== undefined) e.contextWindow = ctx;

	const arch = asRecord(pick("architecture"));
	const modalities = asStrings(arch.input_modalities);
	if (modalities && modalities.length > 0) {
		e.vision = modalities.some((m) => {
			const l = m.toLowerCase();
			return l.includes("image") || l.includes("vision");
		});
	}

	const caps = asRecord(pick("chat_template_caps"));
	const preserveFlag = pick("preserve_reasoning") ?? caps.supports_preserve_reasoning;
	const preserveDefault = typeof preserveFlag === "boolean" ? (preserveFlag ? true : null) : undefined;
	applyReasoningEfforts(e, asRecord(pick("reasoning")), preserveDefault);
	return e;
}

/** The llama-swap member id for an entry from `GET /v1/models`, or `null`. */
function llamaSwapMemberOf(model: Record<string, unknown>): string | null {
	const ls = asRecord(asRecord(model.meta).llamaswap);
	if (typeof ls.modelID === "string" && ls.modelID) return ls.modelID;
	if (ls.type === "model" && typeof model.id === "string" && model.id) return model.id;
	return null;
}

/**
 * Fallback engine inference for an unloaded llama-swap member that has no
 * cached enrichment yet. Used only when `/running` says the member is not
 * ready (so `/upstream/<member>` must not be probed).
 */
function inferLlamaSwapMemberServerType(
	member: string,
	memberModels: readonly Record<string, unknown>[],
): string | undefined {
	if (/^basalt(?:[-_.\s]|$)/i.test(member)) return "Basalt";
	if (/^splash(?:[-_.\s]|$)/i.test(member)) return "Splash";
	if (/^llama[-_.]?cpp(?:[-_.\s]|$)/i.test(member)) return "llama.cpp";
	if (/^vllm(?:[-_.\s]|$)/i.test(member)) return "vLLM";
	if (/^sglang(?:[-_.\s]|$)/i.test(member)) return "SGLang";
	for (const m of memberModels) {
		const name = String(m.name ?? "");
		if (/\bbasalt\b/i.test(name)) return "Basalt";
		if (/\bsplash\b/i.test(name)) return "Splash";
		if (/\bllama\.cpp\b|\bllama-server\b/i.test(name)) return "llama.cpp";
		if (/\bvllm\b/i.test(name)) return "vLLM";
		if (/\bsglang\b/i.test(name)) return "SGLang";
	}
	return undefined;
}

function buildVllmVersionEnrichment(data: Record<string, unknown>): ModelEnrichment | undefined {
	const version = typeof data.version === "string" ? data.version.trim() : "";
	if (!version) return undefined;
	return {
		serverType: "vLLM",
		cache: { engineVersion: version },
	};
}

function buildSglangServerInfoEnrichment(data: Record<string, unknown>): ModelEnrichment | undefined {
	const rawVersion =
		typeof data.sglang_version === "string" && data.sglang_version.trim()
			? data.sglang_version.trim()
			: typeof data.version === "string" && data.version.trim()
				? data.version.trim()
				: undefined;
	const contextWindow = positive(data.context_length);
	const maxTotalNumTokens = positive(data.max_total_num_tokens);
	const disableRadix = typeof data.disable_radix_cache === "boolean" ? data.disable_radix_cache : undefined;
	const looksLikeSglang =
		rawVersion !== undefined ||
		contextWindow !== undefined ||
		maxTotalNumTokens !== undefined ||
		disableRadix !== undefined ||
		typeof data.model_path === "string" ||
		typeof data.tokenizer_path === "string";
	if (!looksLikeSglang) return undefined;
	const cache: ModelCacheInfo = {};
	if (rawVersion) cache.engineVersion = rawVersion;
	if (disableRadix === true) cache.sglangRadixCacheDisabled = true;
	if (maxTotalNumTokens !== undefined) cache.sglangMaxTotalTokens = maxTotalNumTokens;
	const e: ModelEnrichment = { serverType: "SGLang" };
	if (contextWindow !== undefined) e.contextWindow = contextWindow;
	if (Object.keys(cache).length > 0) e.cache = cache;
	return e;
}

function isBasaltProps(props: Record<string, unknown>): boolean {
	if (props.basalt && typeof props.basalt === "object" && !Array.isArray(props.basalt)) return true;
	return typeof props.build_info === "string" && props.build_info.toLowerCase().startsWith("basalt");
}

function buildLlamaRouterModelEnrichment(
	entry: Record<string, unknown>,
	routerProps?: Record<string, unknown>,
): ModelEnrichment {
	const cfg = extractModelConfig(entry);
	const e: ModelEnrichment = { serverType: "llama.cpp" };
	if (cfg.contextWindow !== null) e.contextWindow = cfg.contextWindow;
	if (cfg.maxTokens !== null) e.maxTokens = cfg.maxTokens;
	if (cfg.vision !== null) e.vision = cfg.vision;
	if (typeof cfg.loaded === "boolean") e.loaded = cfg.loaded;
	const routerCache: ModelCacheInfo = {};
	if (routerProps?.role === "router") {
		routerCache.routerMode = true;
		if (typeof routerProps.endpoint_slots === "boolean") routerCache.endpointSlots = routerProps.endpoint_slots;
	}
	const cache = mergeCacheInfo(routerCache, cfg.cache);
	if (cache) e.cache = cache;
	return e;
}

/**
 * Best-effort enrichment from each server type's *native* (non-OpenAI) endpoints.
 * Merges server-reported context windows, max tokens, load state, model types,
 * image input and thinking controls into the raw model objects (under ENRICH_KEY)
 * for whatever /v1/models omitted.
 * Never throws. The result says if the native calls gave data, failed, or do not exist.
 */
export async function enrichModels(
	baseUrl: string,
	apiKey: string | undefined,
	serverType: string,
	models: Record<string, unknown>[],
	options: ScanOptions & { signal?: AbortSignal; serverHeader?: string } = {},
): Promise<EnrichmentResult> {
	const base = baseUrl.replace(/\/+$/, "");
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
	// A missing endpoint (an older server, or a different server) is not a failure.
	const call = async (path: string, body?: Record<string, unknown>): Promise<NativeAnswer> => {
		try {
			const res = await fetch(`${base}${path}`, {
				method: body ? "POST" : "GET",
				headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
				body: body ? JSON.stringify(body) : undefined,
				signal: joinSignals(options.signal, options.nativeTimeoutMs ?? NATIVE_CALL_TIMEOUT_MS),
			});
			if (res.status === 404 || res.status === 405 || res.status === 501) return { state: "missing" };
			if (!res.ok) return { state: "failed" };
			const data = (await res.json()) as unknown;
			return data && typeof data === "object"
				? { state: "ok", data: data as Record<string, unknown>, headers: res.headers }
				: { state: "failed" };
		} catch {
			return { state: "failed" };
		}
	};
	const list = (v: unknown): Record<string, unknown>[] =>
		Array.isArray(v) ? v.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
	const record = asRecord;
	const strings = asStrings;
	try {
		if (serverType === "llama.cpp") {
			// Native /props: the real runtime context, the VLM flag and the chat template.
			// The answer is for one model only. A router answer ({ role: "router" }) applies
			// to no single model — instead probe native GET /models for the full router
			// catalogue (unloaded models, per-model status.value, status.args and architecture).
			const answer = await call("/props");
			if (answer.state !== "ok") return enrichmentResult(answer);
			const props = answer.data;
			if (props.role === "router") {
				const routerAns = await call("/models");
				if (routerAns.state !== "ok") return enrichmentResult(routerAns);
				const byId = new Map<string, Record<string, unknown>>();
				for (const m of models) {
					const id = String(m.id ?? "");
					if (id) byId.set(id, m);
				}
				for (const entry of list(routerAns.data.data)) {
					const id = typeof entry.id === "string" ? entry.id : "";
					if (!id) continue;
					const e = buildLlamaRouterModelEnrichment(entry, props);
					const existing = byId.get(id);
					if (existing) {
						if (entry.status && typeof entry.status === "object" && !Array.isArray(entry.status)) {
							existing.status = { ...asRecord(existing.status), ...asRecord(entry.status) };
						}
						if (
							!existing.architecture &&
							entry.architecture &&
							typeof entry.architecture === "object" &&
							!Array.isArray(entry.architecture)
						) {
							existing.architecture = entry.architecture;
						}
						mergeEnrichment(existing, e);
					} else {
						const added: Record<string, unknown> = { ...entry };
						mergeEnrichment(added, e);
						models.push(added);
						byId.set(id, added);
					}
				}
				return "ok";
			}
			const target = matchPropsTarget(models, props);
			if (!target) return "none";
			const gen = props.default_generation_settings as Record<string, unknown> | undefined;
			const nCtx = gen ? tryNum(gen.n_ctx) : null;
			const visionFlag = (props.modalities as Record<string, unknown> | undefined)?.vision;
			const e: ModelEnrichment = {};
			if (nCtx !== null && nCtx > 0) e.contextWindow = nCtx;
			if (typeof visionFlag === "boolean") e.vision = visionFlag;
			if (typeof props.chat_template === "string" && props.chat_template) e.chatTemplate = props.chat_template;
			const propsCache = extractLlamaPropsCache(props);
			if (propsCache) e.cache = propsCache;
			if (Object.keys(e).length > 0) {
				e.serverType = "llama.cpp";
				mergeEnrichment(target, e);
			}
			return "ok";
		}
		if (serverType === "Basalt") {
			// Native /props: runtime n_ctx, modalities.vision and chat_template_caps
			// (supports_preserve_reasoning). Combined with /v1/models reasoning.supported_efforts.
			// Single-model servers serve GET /props directly; multi-model (--config) servers
			// expose per-model props via GET /props?model=<id> (plain /props returns only the
			// currently active model).
			if (models.length <= 1) {
				const answer = await call("/props");
				const props = answer.state === "ok" && answer.data.role !== "router" ? answer.data : undefined;
				const propsTarget = props ? matchPropsTarget(models, props) : undefined;
				for (const m of models) {
					const e = buildBasaltEnrichment(m, m === propsTarget ? props : undefined);
					if (Object.keys(e).length > 0) mergeEnrichment(m, e);
				}
				return enrichmentResult(answer);
			}
			const perModelAnswers = await Promise.all(
				models.map(async (m) => {
					const id = String(m.id ?? "");
					const ans = id ? await call(`/props?model=${encodeURIComponent(id)}`) : ({ state: "missing" } as NativeAnswer);
					return { model: m, answer: ans };
				}),
			);
			if (perModelAnswers.every((item) => item.answer.state === "missing")) {
				const fallback = await call("/props");
				const props = fallback.state === "ok" && fallback.data.role !== "router" ? fallback.data : undefined;
				const propsTarget = props ? matchPropsTarget(models, props) : undefined;
				for (const m of models) {
					const e = buildBasaltEnrichment(m, m === propsTarget ? props : undefined);
					if (Object.keys(e).length > 0) mergeEnrichment(m, e);
				}
				return enrichmentResult(fallback);
			}
			for (const { model: m, answer } of perModelAnswers) {
				const props = answer.state === "ok" && answer.data.role !== "router" ? answer.data : undefined;
				const e = buildBasaltEnrichment(m, props);
				if (Object.keys(e).length > 0) mergeEnrichment(m, e);
			}
			return enrichmentResult(...perModelAnswers.map((item) => item.answer));
		}
		if (serverType === "Splash") {
			// Native GET /status: runtime context, vision, reasoning_switch, chat_template.later_system,
			// weights.released, frontend.preparation_capacity, gpu_share.percent, and SSD cache usage.
			const answer = await call("/status");
			const status = answer.state === "ok" ? answer.data : undefined;
			for (const m of models) {
				const e = buildSplashEnrichment(m, status);
				if (Object.keys(e).length > 0) mergeEnrichment(m, e);
			}
			return enrichmentResult(answer);
		}
		if (serverType === "llama-swap") {
			// Fail-closed rule (L019): read GET /running first, which starts no engine.
			// Probe /upstream/<member> ONLY for members that /running lists as "ready".
			// Never send any request to an unloaded member.
			const running = await fetchRunningMembers(base, {
				apiKey,
				signal: options.signal,
				timeoutMs: options.nativeTimeoutMs,
			});

			const byMember = new Map<string, Record<string, unknown>[]>();
			for (const m of models) {
				const member = llamaSwapMemberOf(m);
				if (!member) continue;
				const group = byMember.get(member) ?? [];
				group.push(m);
				byMember.set(member, group);
			}
			const earlier = enrichmentById(options.previous);
			const applyUnloadedMember = (member: string, memberModels: Record<string, unknown>[]): void => {
				const parent = memberModels.find((m) => asRecord(asRecord(m.meta).llamaswap).type === "model");
				const inferred = inferLlamaSwapMemberServerType(member, memberModels);
				for (const m of memberModels) {
					const staticMeta = buildLlamaSwapMetadataEnrichment(m, parent);
					const old = earlier.get(String(m.id ?? ""));
					if (old) {
						const { loaded: _loaded, ...kept } = old;
						if (kept.contextWindowFrom === "loaded") kept.contextWindowFrom = "last-seen";
						// Static meta.llamaswap fills gaps; earlier live enrichment wins over static hints.
						const mergedCache = mergeCacheInfo(staticMeta.cache, kept.cache);
						const merged: ModelEnrichment = { ...withoutUndefined(staticMeta), ...withoutUndefined(kept) };
						if (mergedCache) merged.cache = mergedCache;
						else delete merged.cache;
						if (Object.keys(merged).length > 0) mergeEnrichment(m, merged);
					} else if (Object.keys(staticMeta).length > 0) {
						mergeEnrichment(m, staticMeta);
					}
					if (!enrichmentOf(m)?.serverType && inferred) mergeEnrichment(m, { serverType: inferred });
				}
			};

			if (running.state !== "llama-swap") {
				// Fail closed: zero /upstream/* probes, but still read in-body meta.llamaswap.
				for (const [member, memberModels] of byMember) applyUnloadedMember(member, memberModels);
				return running.state === "unknown" ? "failed" : "none";
			}

			const answers: NativeAnswer[] = [];

			// Unloaded members: zero network calls. Read official meta.llamaswap metadata,
			// keep earlier live enrichment (without `loaded`), and infer engine only if unknown.
			for (const [member, memberModels] of byMember) {
				if (running.ready.includes(member)) continue;
				applyUnloadedMember(member, memberModels);
			}

			// Ready members: probe /upstream/<member>/v1/models and /props in parallel.
			const readyMembers = [...byMember.keys()].filter((member) => running.ready.includes(member));
			await Promise.all(
				readyMembers.map(async (member) => {
					const memberModels = byMember.get(member) ?? [];
					const prefix = `/upstream/${encodeURIComponent(member)}`;
					const [upModelsAns, upPropsAns] = await Promise.all([
						call(`${prefix}/v1/models`),
						call(`${prefix}/props`),
					]);
					answers.push(upModelsAns, upPropsAns);

					const upModels = upModelsAns.state === "ok" ? list(upModelsAns.data.data) : [];
					const props = upPropsAns.state === "ok" ? upPropsAns.data : undefined;

					let memberServerType: string | undefined;
					if (upModelsAns.state === "ok") {
						const detected = detectServerType(upModelsAns.headers ?? new Headers(), upModels);
						if (detected !== "OpenAI-compatible") memberServerType = detected;
					}
					if (!memberServerType && props) {
						if (isBasaltProps(props)) memberServerType = "Basalt";
						else if (props.role === "router" || props.default_generation_settings) memberServerType = "llama.cpp";
					}
					if (!memberServerType) memberServerType = inferLlamaSwapMemberServerType(member, memberModels);

					if (memberServerType === "Basalt") {
						const singleUp = upModels.length === 1 ? upModels[0] : undefined;
						const propsSingle = props && props.role !== "router" ? props : undefined;
						const perModelProps = new Map<string, Record<string, unknown>>();
						if (upModels.length > 1) {
							await Promise.all(
								upModels.map(async (u) => {
									const uid = String(u.id ?? "");
									if (!uid) return;
									const ans = await call(`${prefix}/props?model=${encodeURIComponent(uid)}`);
									answers.push(ans);
									if (ans.state === "ok" && ans.data.role !== "router") perModelProps.set(uid, ans.data);
								}),
							);
						}
						for (const m of memberModels) {
							const id = String(m.id ?? "");
							const matchedUp =
								singleUp ??
								upModels.find((u) => String(u.id ?? "") === id) ??
								(propsSingle && typeof propsSingle.model_alias === "string"
									? upModels.find((u) => String(u.id ?? "") === propsSingle.model_alias)
									: undefined);
							const matchedProps =
								(matchedUp ? perModelProps.get(String(matchedUp.id ?? "")) : undefined) ??
								(upModels.length <= 1 ? propsSingle : propsSingle && propsSingle.model_alias === id ? propsSingle : undefined);
							const e = buildBasaltEnrichment(matchedUp, matchedProps);
							e.serverType = "Basalt";
							if (e.loaded === undefined) e.loaded = true;
							mergeEnrichment(m, e);
						}
					} else if (memberServerType === "Splash") {
						const upStatusAns = await call(`${prefix}/status`);
						answers.push(upStatusAns);
						const upStatus = upStatusAns.state === "ok" ? upStatusAns.data : undefined;
						const singleUp = upModels.length === 1 ? upModels[0] : undefined;
						for (const m of memberModels) {
							const id = String(m.id ?? "");
							const matchedUp = singleUp ?? upModels.find((u) => String(u.id ?? "") === id);
							const e = buildSplashEnrichment(matchedUp, upStatus);
							e.serverType = "Splash";
							if (e.loaded === undefined) e.loaded = true;
							mergeEnrichment(m, e);
						}
					} else if (memberServerType === "llama.cpp") {
						const upById = new Map(upModels.map((u) => [String(u.id ?? ""), u]));
						const singleProps = props && props.role !== "router" ? props : undefined;
						const propsTarget = singleProps ? matchPropsTarget(memberModels, singleProps) : undefined;
						if (props?.role === "router") {
							const aliases = memberModels.filter((m) => asRecord(asRecord(m.meta).llamaswap).type === "alias");
							const targets = aliases.length > 0 ? aliases : memberModels;
							const needsRouterModels = targets.some((m) => {
								const up = upById.get(String(m.id ?? ""));
								return !up || !up.status;
							});
							if (needsRouterModels) {
								const routerAns = await call(`${prefix}/models`);
								answers.push(routerAns);
								if (routerAns.state === "ok") {
									for (const entry of list(routerAns.data.data)) {
										const id = typeof entry.id === "string" ? entry.id : "";
										if (!id) continue;
										const prev = upById.get(id);
										if (!prev) {
											upById.set(id, entry);
										} else {
											upById.set(id, {
												...prev,
												...(entry.status && typeof entry.status === "object" && !Array.isArray(entry.status)
													? { status: { ...asRecord(prev.status), ...asRecord(entry.status) } }
													: {}),
												...(!prev.architecture && entry.architecture ? { architecture: entry.architecture } : {}),
											});
										}
									}
								}
							}
						}
						for (const m of memberModels) {
							const e: ModelEnrichment = { serverType: "llama.cpp" };
							if (singleProps && (upModels.length <= 1 || m === propsTarget)) {
								const nCtx = positive(record(singleProps.default_generation_settings).n_ctx);
								if (nCtx !== undefined) e.contextWindow = nCtx;
								const visionFlag = record(singleProps.modalities).vision;
								if (typeof visionFlag === "boolean") e.vision = visionFlag;
								if (typeof singleProps.chat_template === "string" && singleProps.chat_template) {
									e.chatTemplate = singleProps.chat_template;
								}
								const propsCache = extractLlamaPropsCache(singleProps);
								if (propsCache) e.cache = propsCache;
							} else {
								const up = upById.get(String(m.id ?? ""));
								if (up) Object.assign(e, buildLlamaRouterModelEnrichment(up, props?.role === "router" ? props : undefined));
							}
							mergeEnrichment(m, e);
						}
					} else if (memberServerType === "vLLM") {
						const verAns = await call(`${prefix}/version`);
						answers.push(verAns);
						const verEnrich = verAns.state === "ok" ? buildVllmVersionEnrichment(verAns.data) : undefined;
						for (const m of memberModels) {
							mergeEnrichment(m, verEnrich ?? { serverType: "vLLM" });
						}
					} else if (memberServerType === "SGLang") {
						const infoAns = await call(`${prefix}/get_server_info`);
						answers.push(infoAns);
						const infoEnrich = infoAns.state === "ok" ? buildSglangServerInfoEnrichment(infoAns.data) : undefined;
						for (const m of memberModels) {
							mergeEnrichment(m, infoEnrich ?? { serverType: "SGLang" });
						}
					} else if (memberServerType) {
						for (const m of memberModels) mergeEnrichment(m, { serverType: memberServerType });
					} else if ((upModelsAns.state === "ok" ? upModelsAns.headers?.get("server") ?? "" : "").toLowerCase().includes("uvicorn")) {
						const verAns = await call(`${prefix}/version`);
						answers.push(verAns);
						const verEnrich = verAns.state === "ok" ? buildVllmVersionEnrichment(verAns.data) : undefined;
						if (verEnrich) {
							for (const m of memberModels) mergeEnrichment(m, verEnrich);
						} else {
							const infoAns = await call(`${prefix}/get_server_info`);
							answers.push(infoAns);
							const infoEnrich = infoAns.state === "ok" ? buildSglangServerInfoEnrichment(infoAns.data) : undefined;
							if (infoEnrich) {
								for (const m of memberModels) mergeEnrichment(m, infoEnrich);
							}
						}
					}
				}),
			);
			return enrichmentResult(...answers);
		}
		if (serverType === "oMLX") {
			// Extended /v1/models/status: effective context, per-model max tokens,
			// load state, and the thinking-capable default
			const answer = await call("/v1/models/status");
			if (answer.state !== "ok") return enrichmentResult(answer);
			const byId = new Map<string, ModelEnrichment>();
			for (const entry of list(answer.data.models)) {
				const id = String(entry.id ?? "");
				if (!id) continue;
				const e: ModelEnrichment = {
					contextWindow:
						tryNum(entry.max_context_window) ?? tryNum(entry.model_context_length) ?? undefined,
					maxTokens: tryNum(entry.max_tokens) ?? undefined,
					loaded: entry.loaded === true ? true : undefined,
				};
				const modelType = [entry.model_type, entry.engine_type].find(
					(v): v is string => typeof v === "string" && v !== "",
				);
				if (modelType) e.modelType = modelType;
				if (entry.model_type === "vlm") e.vision = true;
				else if (entry.model_type === "llm") e.vision = false;
				applyOmlxThinking(e, entry);
				const omlxCache: ModelCacheInfo = {};
				if ("external_engine" in entry) {
					if (typeof entry.external_engine === "string" && entry.external_engine) {
						omlxCache.externalEngine = entry.external_engine;
					} else if (entry.external_engine === null) {
						omlxCache.externalEngine = null;
					}
				}
				if (typeof entry.pinned === "boolean") omlxCache.pinned = entry.pinned;
				if (Object.keys(omlxCache).length > 0) e.cache = omlxCache;
				byId.set(id, e);
				// /v1/models may surface the user alias as the id — match both
				const alias = String(entry.model_alias ?? "");
				if (alias && alias !== id) byId.set(alias, e);
			}
			for (const m of models) {
				const e = byId.get(String(m.id ?? ""));
				if (e) mergeEnrichment(m, e);
			}
			return "ok";
		}
		if (serverType === "Ollama") {
			// /api/tags: the model cards (capabilities, maximum context).
			// /api/ps: the loaded models and the context of each load.
			// /api/show: only for a model whose card has no capability list (an older Ollama).
			const [tags, ps] = await Promise.all([call("/api/tags"), call("/api/ps")]);
			const tagByName = new Map<string, Record<string, unknown>>();
			if (tags.state === "ok") {
				for (const tag of list(tags.data.models)) {
					for (const name of [tag.name, tag.model]) {
						if (typeof name === "string" && name && !tagByName.has(name)) tagByName.set(name, tag);
					}
				}
			}
			const loadedNames = new Set<string>();
			const loadedContext = new Map<string, number>();
			const psCacheByName = new Map<string, ModelCacheInfo>();
			if (ps.state === "ok") {
				for (const entry of list(ps.data.models)) {
					const names = [entry.name, entry.model].filter((n): n is string => typeof n === "string" && n !== "");
					if (names.length === 0) continue;
					const context = positive(entry.context_length);
					const psCache: ModelCacheInfo = {};
					const sizeBytes = nonNegative(entry.size);
					if (sizeBytes !== undefined) psCache.sizeBytes = sizeBytes;
					const sizeVramBytes = nonNegative(entry.size_vram);
					if (sizeVramBytes !== undefined) psCache.sizeVramBytes = sizeVramBytes;
					if (typeof entry.expires_at === "string" && entry.expires_at.trim()) {
						psCache.expiresAt = entry.expires_at.trim();
					}
					for (const name of names) {
						loadedNames.add(name);
						if (context !== undefined) loadedContext.set(name, context);
						if (Object.keys(psCache).length > 0) psCacheByName.set(name, psCache);
					}
				}
			}
			const shows: NativeAnswer[] = [];
			await Promise.all(
				models.map(async (m) => {
					const name = String(m.id ?? "");
					const tag = tagByName.get(name);
					let show: Record<string, unknown> = {};
					if (tags.state === "ok" && !Array.isArray(tag?.capabilities)) {
						const answer = await call("/api/show", { model: name });
						shows.push(answer);
						if (answer.state === "ok") show = answer.data;
					}
					const capabilities = strings(tag?.capabilities) ?? strings(show.capabilities);
					const info = record(show.model_info);
					const architecture = typeof info["general.architecture"] === "string" ? info["general.architecture"] : "";
					const e: ModelEnrichment = {
						maxContextWindow:
							positive(record(tag?.details).context_length) ?? positive(info[`${architecture}.context_length`]),
						loaded: loadedNames.has(name) ? true : undefined,
						cache: psCacheByName.get(name),
					};
					if (capabilities) {
						if (!capabilities.includes("completion")) {
							e.modelType = capabilities.includes("embedding") ? "embedding" : "other";
						}
						e.vision = capabilities.includes("vision");
						e.hasThinkingReport = true;
						e.preserveThinkingDefault = null;
						if (capabilities.includes("thinking")) {
							// `thinking.values`: booleans = the on/off switch. Names = levels.
							const thinking = record(tag?.thinking ?? show.thinking);
							const values = Array.isArray(thinking.values) ? thinking.values : [];
							const named = values.filter((v): v is string => typeof v === "string");
							const hasSwitch = values.length === 0 || values.some((v) => typeof v === "boolean");
							e.thinkingDefault = hasSwitch ? thinking.default !== false : null;
							e.reasoningEfforts = named.length > 0 ? named : null;
						} else {
							e.thinkingDefault = null;
							e.reasoningEfforts = null;
						}
					}
					mergeEnrichment(m, e);
				}),
			);
			applyLoadedContext(models, loadedContext, options.previous);
			return enrichmentResult(tags, ps, ...shows);
		}
		if (serverType === "LM Studio") {
			// /api/v0/models: load state, loaded context, maximum context, type and arch.
			// /api/v1/models: image input, thinking options, format, and the loaded instances.
			const [v0, v1] = await Promise.all([call("/api/v0/models"), call("/api/v1/models")]);
			const byId0 = new Map<string, Record<string, unknown>>();
			const byKey1 = new Map<string, Record<string, unknown>>();
			if (v0.state === "ok") for (const entry of list(v0.data.data)) byId0.set(String(entry.id ?? ""), entry);
			if (v1.state === "ok") for (const entry of list(v1.data.models)) byKey1.set(String(entry.key ?? ""), entry);
			const loadedContext = new Map<string, number>();
			for (const m of models) {
				const id = String(m.id ?? "");
				const e0 = byId0.get(id);
				const e1 = byKey1.get(id);
				const instances = list(e1?.loaded_instances);
				const e: ModelEnrichment = {
					maxContextWindow: positive(e0?.max_context_length) ?? positive(e1?.max_context_length),
				};
				if (e0 ? e0.state === "loaded" : instances.length > 0) e.loaded = true;
				const context =
					positive(e0?.loaded_context_length) ??
					instances.map((instance) => positive(record(instance.config).context_length)).find((n) => n !== undefined);
				if (context !== undefined) loadedContext.set(id, context);
				const firstInstance = instances[0];
				if (firstInstance) {
					const instCfg = record(firstInstance.config);
					const lmsCache: ModelCacheInfo = {};
					if (typeof instCfg.offload_kv_cache_to_gpu === "boolean") {
						lmsCache.kvOffloadToGpu = instCfg.offload_kv_cache_to_gpu;
					}
					if (typeof instCfg.flash_attention === "boolean") {
						lmsCache.flashAttention = instCfg.flash_attention;
					}
					const parallel = positive(instCfg.parallel);
					if (parallel !== undefined) lmsCache.parallel = parallel;
					const contextCheckpoints = nonNegative(instCfg.context_checkpoints);
					if (contextCheckpoints !== undefined) lmsCache.contextCheckpoints = contextCheckpoints;
					const remainingTtlSeconds = nonNegative(firstInstance.remaining_ttl_seconds);
					if (remainingTtlSeconds !== undefined) lmsCache.remainingTtlSeconds = remainingTtlSeconds;
					if (typeof firstInstance.engine === "string" && firstInstance.engine) {
						lmsCache.loadedEngine = firstInstance.engine;
					}
					if (Object.keys(lmsCache).length > 0) e.cache = lmsCache;
				}

				const capabilities = record(e1?.capabilities);
				const hasCapabilities = !!e1?.capabilities && typeof e1.capabilities === "object" && !Array.isArray(e1.capabilities);
				if (typeof capabilities.vision === "boolean") e.vision = capabilities.vision;
				else if (e0?.type === "vlm") e.vision = true;
				else if (e0?.type === "llm") e.vision = false;

				// Only an /api/v1 entry with a `capabilities` object gives a thinking report.
				// No "reasoning" key there = no thinking control (Inkling 2 Mini, 2026-11-28).
				if (v1.state === "ok" && hasCapabilities) {
					// `allowed_options`: off and on = the switch. Other names = levels.
					const reasoning = record(capabilities.reasoning);
					const options = strings(reasoning.allowed_options) ?? [];
					const named = options.filter((option) => option !== "off" && option !== "on");
					e.hasThinkingReport = true;
					e.preserveThinkingDefault = null;
					e.thinkingDefault = options.includes("off") ? reasoning.default !== "off" : null;
					e.reasoningEfforts = named.length > 0 ? named : null;
				}

				const type = String(e1?.type ?? e0?.type ?? "").toLowerCase();
				const arch = String(e0?.arch ?? e1?.architecture ?? "").toLowerCase();
				if (type === "embedding" || type === "embeddings") e.modelType = "embedding";
				else if (arch.includes("tts")) e.modelType = "tts";
				else if (
					arch === "eagle3" ||
					arch === "gemma4-assistant" ||
					arch === "dflash" ||
					e1?.format === "torch_safetensors" ||
					(v1.state === "ok" && !e1)
				) {
					// A draft model (eagle3, dflash), an assistant file or a source checkpoint. It is not a model to chat with.
					e.modelType = "helper";
				}
				mergeEnrichment(m, e);
			}
			applyLoadedContext(models, loadedContext, options.previous);
			return enrichmentResult(v0, v1);
		}
		if (serverType === "vLLM") {
			// Native GET /version: confirms vLLM and records the engine version.
			const answer = await call("/version");
			if (answer.state !== "ok") return enrichmentResult(answer);
			const e = buildVllmVersionEnrichment(answer.data);
			if (!e) return "none";
			for (const m of models) mergeEnrichment(m, e);
			return "ok";
		}
		if (serverType === "SGLang") {
			// Native GET /get_server_info: confirms SGLang, runtime context_length,
			// engine version, max_total_num_tokens, and disable_radix_cache flag.
			const answer = await call("/get_server_info");
			if (answer.state !== "ok") return enrichmentResult(answer);
			const e = buildSglangServerInfoEnrichment(answer.data);
			if (!e) return "none";
			for (const m of models) mergeEnrichment(m, e);
			return "ok";
		}
		if (
			serverType === "OpenAI-compatible" &&
			(options.serverHeader ?? "").toLowerCase().includes("uvicorn")
		) {
			// Generic FastAPI/uvicorn fallback: probe vLLM /version first, then SGLang /get_server_info.
			const verAns = await call("/version");
			if (verAns.state === "ok") {
				const vllmEnrich = buildVllmVersionEnrichment(verAns.data);
				if (vllmEnrich) {
					for (const m of models) mergeEnrichment(m, vllmEnrich);
					return "ok";
				}
			}
			const infoAns = await call("/get_server_info");
			if (infoAns.state === "ok") {
				const sglangEnrich = buildSglangServerInfoEnrichment(infoAns.data);
				if (sglangEnrich) {
					for (const m of models) mergeEnrichment(m, sglangEnrich);
					return "ok";
				}
			}
			return verAns.state === "failed" && infoAns.state === "failed" ? "failed" : "none";
		}
		// MTPLX / generic: no reliable native metadata endpoint today
		return "none";
	} catch {
		/* enrichment is best-effort — never fail the scan */
		return "failed";
	}
}

// ---------------------------------------------------------------------------
// On-demand read-only cache telemetry for `/discover doctor`
// ---------------------------------------------------------------------------

export interface DoctorCacheTelemetry {
	/** Engine that produced this live telemetry snapshot. */
	engine: "oMLX" | "Basalt" | "llama.cpp" | "Splash" | "vLLM" | "SGLang";
	/** Ready llama-swap member name when probed via a mixed llama-swap source. */
	member?: string;

	// oMLX (GET /api/status) & Splash (GET /status)
	cacheEfficiency?: number;
	cachedTokens?: number;
	promptTokens?: number;
	avgPrefillTps?: number;

	// Splash (GET /status)
	diskCachedTokens?: number;
	avgDecodeTps?: number;
	/** Draft acceptance ratio in [0, 1] (`metrics.draft_acceptance_rate`). */
	draftAcceptanceRate?: number;
	diskUsedBytes?: number;
	diskCapacityBytes?: number;
	diskWritesGated?: string;
	gpuSharePercent?: number;
	memoryPressure?: string;
	thermalState?: string;

	// Basalt (GET /v1/status) & Splash (GET /status)
	elasticKvCeiling?: number;
	serving?: number;
	preemptions?: number;
	lastCacheN?: number;

	// llama.cpp (GET /slots, only when endpointSlots === true)
	slotCount?: number;
	busySlots?: number;

	// vLLM & SGLang (GET /metrics — Prometheus exposition text)
	/** Prefix cache hit percentage in [0, 100]. */
	cacheHitPct?: number;
	/** KV cache usage percentage in [0, 100]. */
	kvUsagePct?: number;
	/** Number of currently running requests. */
	runningRequests?: number;

	/** Additional ready-member snapshots when a mixed llama-swap has >1 ready member. */
	members?: DoctorCacheTelemetry[];
}

const DOCTOR_TELEMETRY_TIMEOUT_MS = 2_000;

async function fetchJsonForTelemetry(
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<unknown | undefined> {
	try {
		const res = await fetch(url, {
			method: "GET",
			headers,
			signal: joinSignals(signal, timeoutMs),
		});
		if (!res.ok) return undefined;
		return await res.json();
	} catch {
		return undefined;
	}
}

async function fetchTextForTelemetry(
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<string | undefined> {
	try {
		const res = await fetch(url, {
			method: "GET",
			headers,
			signal: joinSignals(signal, timeoutMs),
		});
		if (!res.ok) return undefined;
		return await res.text();
	} catch {
		return undefined;
	}
}

/**
 * Lightweight zero-dependency Prometheus text exposition parser.
 * Matches exact metric names (with optional `{labels}` and optional trailing timestamp),
 * ignoring `# HELP`/`# TYPE` comments and non-finite values (`NaN`, `+Inf`, `-Inf`).
 * Defaults to summing across label series (`mode: "sum"`), or averages when `mode: "avg"`.
 */
export function parsePrometheusMetric(
	text: string,
	name: string,
	mode: "sum" | "avg" = "sum",
): number | undefined {
	if (!text || !name) return undefined;
	const pattern = new RegExp(
		`^${escapeRegex(name)}(?:\\{(?:[^"}\\\\]|\\\\.|"(?:[^"\\\\]|\\\\.)*")*\\})?[ \\t]+([^\\s]+)`,
	);
	let total = 0;
	let count = 0;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trimStart();
		if (!line || line.startsWith("#")) continue;
		const match = line.match(pattern);
		if (!match) continue;
		const value = Number(match[1]);
		if (!Number.isFinite(value)) continue;
		total += value;
		count++;
	}
	if (count === 0) return undefined;
	return mode === "avg" ? total / count : total;
}

function roundPct(value: number): number {
	return Math.round(value * 100) / 100;
}

function prometheusRatioToPct(value: number | undefined): number | undefined {
	if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
	if (value <= 1) return roundPct(value * 100);
	if (value <= 100) return roundPct(value);
	return undefined;
}

function parseVllmMetricsTelemetry(text: string | undefined, member?: string): DoctorCacheTelemetry | undefined {
	if (!text) return undefined;
	const hits =
		parsePrometheusMetric(text, "vllm:prefix_cache_hits_total", "sum") ??
		parsePrometheusMetric(text, "vllm:gpu_prefix_cache_hits_total", "sum");
	const queries =
		parsePrometheusMetric(text, "vllm:prefix_cache_queries_total", "sum") ??
		parsePrometheusMetric(text, "vllm:gpu_prefix_cache_queries_total", "sum");
	let cacheHitPct: number | undefined;
	if (hits !== undefined && queries !== undefined && queries > 0 && hits >= 0) {
		cacheHitPct = roundPct(Math.min(100, (hits / queries) * 100));
	} else {
		cacheHitPct = prometheusRatioToPct(parsePrometheusMetric(text, "vllm:gpu_prefix_cache_hit_rate", "avg"));
	}
	const kvUsagePct = prometheusRatioToPct(
		parsePrometheusMetric(text, "vllm:kv_cache_usage_perc", "avg") ??
			parsePrometheusMetric(text, "vllm:gpu_cache_usage_perc", "avg"),
	);
	const rawRunning = parsePrometheusMetric(text, "vllm:num_requests_running", "sum");
	const runningRequests = rawRunning !== undefined && rawRunning >= 0 ? rawRunning : undefined;
	if (cacheHitPct === undefined && kvUsagePct === undefined && runningRequests === undefined) {
		return undefined;
	}
	return withoutUndefined<DoctorCacheTelemetry>({
		engine: "vLLM",
		member,
		cacheHitPct,
		kvUsagePct,
		runningRequests,
	});
}

function parseSglangMetricsTelemetry(text: string | undefined, member?: string): DoctorCacheTelemetry | undefined {
	if (!text) return undefined;
	const cacheHitPct = prometheusRatioToPct(parsePrometheusMetric(text, "sglang:cache_hit_rate", "avg"));
	const kvUsagePct = prometheusRatioToPct(parsePrometheusMetric(text, "sglang:token_usage", "avg"));
	const rawRunning = parsePrometheusMetric(text, "sglang:num_running_reqs", "sum");
	const runningRequests = rawRunning !== undefined && rawRunning >= 0 ? rawRunning : undefined;
	if (cacheHitPct === undefined && kvUsagePct === undefined && runningRequests === undefined) {
		return undefined;
	}
	return withoutUndefined<DoctorCacheTelemetry>({
		engine: "SGLang",
		member,
		cacheHitPct,
		kvUsagePct,
		runningRequests,
	});
}

function parseOmlxTelemetry(data: unknown): DoctorCacheTelemetry | undefined {
	const rec = asRecord(data);
	const cacheEfficiency = finiteNumber(rec.cache_efficiency);
	const cachedTokens = nonNegative(rec.total_cached_tokens);
	const promptTokens = nonNegative(rec.total_prompt_tokens);
	const avgPrefillTps = nonNegative(rec.avg_prefill_tps);
	if (
		cacheEfficiency === undefined &&
		cachedTokens === undefined &&
		promptTokens === undefined &&
		avgPrefillTps === undefined
	) {
		return undefined;
	}
	return withoutUndefined<DoctorCacheTelemetry>({
		engine: "oMLX",
		cacheEfficiency,
		cachedTokens,
		promptTokens,
		avgPrefillTps,
	});
}

function parseBasaltTelemetry(data: unknown, member?: string): DoctorCacheTelemetry | undefined {
	const rec = asRecord(data);
	const context = asRecord(rec.context);
	const concurrency = asRecord(rec.concurrency);
	const lastTimings = asRecord(rec.last_timings);
	const elasticKvCeiling = nonNegative(context.elastic_kv_ceiling);
	const serving = nonNegative(concurrency.serving);
	const preemptions = nonNegative(concurrency.preemptions);
	const lastCacheN = nonNegative(lastTimings.cache_n);
	if (
		elasticKvCeiling === undefined &&
		serving === undefined &&
		preemptions === undefined &&
		lastCacheN === undefined
	) {
		return undefined;
	}
	return withoutUndefined<DoctorCacheTelemetry>({
		engine: "Basalt",
		member,
		elasticKvCeiling,
		serving,
		preemptions,
		lastCacheN,
	});
}

function parseSplashTelemetry(data: unknown, member?: string): DoctorCacheTelemetry | undefined {
	const rec = asRecord(data);
	const cache = asRecord(rec.cache);
	const metrics = asRecord(rec.metrics);
	const disk = asRecord(rec.disk);
	const scheduler = asRecord(rec.scheduler);
	const gpuShare = asRecord(rec.gpu_share);

	const rawHitRate = finiteNumber(cache.token_hit_rate);
	const cacheEfficiency =
		rawHitRate !== undefined && rawHitRate >= 0 && rawHitRate <= 1 ? rawHitRate * 100 : undefined;
	const cachedTokens = nonNegative(cache.reused_tokens);
	const promptTokens = nonNegative(cache.prompt_tokens);
	const diskCachedTokens = nonNegative(cache.reused_disk_tokens);
	const avgPrefillTps = nonNegative(metrics.prefill_tokens_per_second);
	const avgDecodeTps = nonNegative(metrics.decode_tokens_per_second);
	const rawDraftRate = finiteNumber(metrics.draft_acceptance_rate);
	const draftAcceptanceRate =
		rawDraftRate !== undefined && rawDraftRate >= 0 && rawDraftRate <= 1 ? rawDraftRate : undefined;
	const diskUsedBytes = nonNegative(disk.used_bytes);
	const diskCapacityBytes = nonNegative(disk.capacity_bytes);
	const diskWritesGated =
		typeof disk.writes_gated === "string" && disk.writes_gated.trim()
			? disk.writes_gated.trim()
			: typeof disk.writes_gated === "boolean"
				? disk.writes_gated
					? "yes"
					: "no"
				: undefined;
	const prefilling = nonNegative(scheduler.prefilling);
	const decoding = nonNegative(scheduler.decoding);
	const serving =
		prefilling !== undefined || decoding !== undefined ? (prefilling ?? 0) + (decoding ?? 0) : undefined;
	const gpuSharePercent = nonNegative(gpuShare.percent);
	const memoryPressure =
		typeof rec.memory_pressure === "string" && rec.memory_pressure.trim() ? rec.memory_pressure.trim() : undefined;
	const thermalState =
		typeof rec.thermal_state === "string" && rec.thermal_state.trim() ? rec.thermal_state.trim() : undefined;

	if (
		cacheEfficiency === undefined &&
		cachedTokens === undefined &&
		promptTokens === undefined &&
		diskCachedTokens === undefined &&
		avgPrefillTps === undefined &&
		avgDecodeTps === undefined &&
		draftAcceptanceRate === undefined &&
		diskUsedBytes === undefined &&
		diskCapacityBytes === undefined &&
		diskWritesGated === undefined &&
		serving === undefined &&
		gpuSharePercent === undefined &&
		memoryPressure === undefined &&
		thermalState === undefined
	) {
		return undefined;
	}
	return withoutUndefined<DoctorCacheTelemetry>({
		engine: "Splash",
		member,
		cacheEfficiency,
		cachedTokens,
		promptTokens,
		diskCachedTokens,
		avgPrefillTps,
		avgDecodeTps,
		draftAcceptanceRate,
		diskUsedBytes,
		diskCapacityBytes,
		diskWritesGated,
		serving,
		gpuSharePercent,
		memoryPressure,
		thermalState,
	});
}

function parseLlamaSlotsTelemetry(data: unknown, member?: string): DoctorCacheTelemetry | undefined {
	const rawList = Array.isArray(data) ? data : Array.isArray(asRecord(data).slots) ? (asRecord(data).slots as unknown[]) : null;
	if (!rawList) return undefined;
	const slots = rawList.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item));
	if (slots.length !== rawList.length) return undefined;
	let busySlots = 0;
	let cachedSum = 0;
	let hasCached = false;
	for (const slot of slots) {
		if (slot.is_processing === true) busySlots++;
		const cached = nonNegative(slot.n_prompt_tokens_cache);
		if (cached !== undefined) {
			cachedSum += cached;
			hasCached = true;
		}
	}
	return withoutUndefined<DoctorCacheTelemetry>({
		engine: "llama.cpp",
		member,
		slotCount: slots.length,
		busySlots,
		cachedTokens: hasCached ? cachedSum : undefined,
	});
}

function hasEndpointSlotsEnabled(models: readonly Record<string, unknown>[] | undefined): boolean {
	for (const model of models ?? []) {
		if (extractModelConfig(model).cache?.endpointSlots === true) return true;
	}
	return false;
}

/**
 * Safe on-demand read-only telemetry probe for `/discover doctor`.
 *
 * Strictly fail-closed on llama-swap (L019):
 * - If `baseUrl` targets `/upstream/<member>`, checks `backgroundScanBlock` first
 *   and returns `undefined` unless `/running` lists that member as `ready`.
 * - For mixed `llama-swap` sources, checks `fetchRunningMembers` first and probes
 *   ONLY ready members (`Basalt` via `/upstream/<member>/v1/status`, `llama.cpp`
 *   via `/upstream/<member>/slots` when `endpointSlots === true`).
 * - For oMLX, calls `GET {baseUrl}/api/status` with the inference Bearer token
 *   (NEVER `/admin/api/stats`).
 * - Never throws; returns `undefined` on timeout, error, or unsupported engine.
 */
export async function fetchDoctorCacheTelemetry(
	provider: {
		name: string;
		baseUrl: string;
		apiKey?: string;
		serverType?: string;
		cachedModels?: Record<string, unknown>[];
	},
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<DoctorCacheTelemetry | undefined> {
	const timeoutMs = options.timeoutMs ?? DOCTOR_TELEMETRY_TIMEOUT_MS;
	try {
		if (!provider.baseUrl) return undefined;
		if (
			provider.serverType !== "oMLX" &&
			provider.serverType !== "Basalt" &&
			provider.serverType !== "Splash" &&
			provider.serverType !== "vLLM" &&
			provider.serverType !== "SGLang" &&
			provider.serverType !== "llama.cpp" &&
			provider.serverType !== "llama-swap"
		) {
			return undefined;
		}
		if (provider.serverType === "llama.cpp" && !hasEndpointSlotsEnabled(provider.cachedModels)) {
			return undefined;
		}
		const base = provider.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
		const headers: Record<string, string> = { Accept: "application/json" };
		const metricsHeaders: Record<string, string> = { Accept: "text/plain; version=0.0.4, */*" };
		if (provider.apiKey) {
			headers.Authorization = `Bearer ${provider.apiKey}`;
			metricsHeaders.Authorization = `Bearer ${provider.apiKey}`;
		}

		// Strict L019 fail-closed guard for direct llama-swap member URLs.
		if (upstreamMember(provider.baseUrl)) {
			const blocked = await backgroundScanBlock(provider.baseUrl, {
				apiKey: provider.apiKey,
				signal: options.signal,
				timeoutMs,
			});
			if (blocked) return undefined;
		}

		if (provider.serverType === "oMLX") {
			const data = await fetchJsonForTelemetry(`${base}/api/status`, headers, options.signal, timeoutMs);
			return parseOmlxTelemetry(data);
		}

		if (provider.serverType === "Basalt") {
			const data = await fetchJsonForTelemetry(`${base}/v1/status`, headers, options.signal, timeoutMs);
			return parseBasaltTelemetry(data);
		}

		if (provider.serverType === "Splash") {
			const data = await fetchJsonForTelemetry(`${base}/status`, headers, options.signal, timeoutMs);
			return parseSplashTelemetry(data);
		}

		if (provider.serverType === "vLLM") {
			const text = await fetchTextForTelemetry(`${base}/metrics`, metricsHeaders, options.signal, timeoutMs);
			return parseVllmMetricsTelemetry(text);
		}

		if (provider.serverType === "SGLang") {
			const text = await fetchTextForTelemetry(`${base}/metrics`, metricsHeaders, options.signal, timeoutMs);
			return parseSglangMetricsTelemetry(text);
		}

		if (provider.serverType === "llama.cpp") {
			const data = await fetchJsonForTelemetry(`${base}/slots`, headers, options.signal, timeoutMs);
			return parseLlamaSlotsTelemetry(data);
		}

		if (provider.serverType === "llama-swap") {
			const running = await fetchRunningMembers(base, {
				apiKey: provider.apiKey,
				signal: options.signal,
				timeoutMs,
			});
			if (running.state !== "llama-swap" || running.ready.length === 0) return undefined;

			const byMember = new Map<string, Record<string, unknown>[]>();
			for (const model of provider.cachedModels ?? []) {
				const member = llamaSwapMemberOf(model);
				if (!member) continue;
				const group = byMember.get(member) ?? [];
				group.push(model);
				byMember.set(member, group);
			}

			const results = (
				await Promise.all(
					running.ready.map(async (member): Promise<DoctorCacheTelemetry | undefined> => {
						const memberModels = byMember.get(member) ?? [];
						const memberServerType =
							memberModels.map((m) => enrichmentOf(m)?.serverType).find((st): st is string => !!st) ??
							inferLlamaSwapMemberServerType(member, memberModels);
						const prefix = `${base}/upstream/${encodeURIComponent(member)}`;
						if (memberServerType === "Basalt") {
							const data = await fetchJsonForTelemetry(`${prefix}/v1/status`, headers, options.signal, timeoutMs);
							return parseBasaltTelemetry(data, member);
						}
						if (memberServerType === "Splash") {
							const data = await fetchJsonForTelemetry(`${prefix}/status`, headers, options.signal, timeoutMs);
							return parseSplashTelemetry(data, member);
						}
						if (memberServerType === "vLLM") {
							const text = await fetchTextForTelemetry(`${prefix}/metrics`, metricsHeaders, options.signal, timeoutMs);
							return parseVllmMetricsTelemetry(text, member);
						}
						if (memberServerType === "SGLang") {
							const text = await fetchTextForTelemetry(`${prefix}/metrics`, metricsHeaders, options.signal, timeoutMs);
							return parseSglangMetricsTelemetry(text, member);
						}
						if (memberServerType === "llama.cpp") {
							if (!hasEndpointSlotsEnabled(memberModels)) return undefined;
							const data = await fetchJsonForTelemetry(`${prefix}/slots`, headers, options.signal, timeoutMs);
							return parseLlamaSlotsTelemetry(data, member);
						}
						return undefined;
					}),
				)
			).filter((item): item is DoctorCacheTelemetry => item !== undefined);

			if (results.length === 0) return undefined;
			if (results.length === 1) return results[0];
			return { ...results[0], members: results };
		}

		return undefined;
	} catch {
		return undefined;
	}
}
