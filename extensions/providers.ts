/**
 * Provider detection and model config extraction.
 *
 * Pure module (no TUI, no storage): reads what the servers actually report — the
 * OpenAI-layer `/v1/models` catalogue plus per-type *native* enrichment endpoints
 * (llama.cpp `/props`, oMLX `/v1/models/status`, Ollama `/api/tags` + `/api/ps` +
 * `/api/show`, LM Studio `/api/v0/models` + `/api/v1/models`) — and turns it into
 * the ModelConfig that registerProvider() registers with Pi.
 *
 * The per-server API research this encodes lives in docs/providers/.
 */

import { detectModelKind, type ServerThinkingReport } from "./families.ts";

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
	/** The llama-swap server, for example `http://192.168.31.222`. */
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
	if (server.includes("ollama")) return "Ollama";
	if (server.includes("vllm")) return "vLLM";
	if (server.includes("sglang")) return "SGLang";
	if (server.includes("lm-studio") || server.includes("lm studio") || server.includes("lmstudio")) return "LM Studio";
	if (server.includes("omlx") || poweredBy.includes("omlx")) return "oMLX";

	for (const m of models) {
		const ownedBy = String(m.owned_by ?? "").toLowerCase();
		if (ownedBy === "omlx") return "oMLX";
		if (ownedBy === "vllm") return "vLLM";
		if (ownedBy === "llamacpp") return "llama.cpp";
		// A proxy (llama-swap, nginx) removes the engine headers. These two body
		// values stay: LM Studio and Ollama write them on each `/v1/models` entry.
		if (ownedBy === "organization_owner") return "LM Studio";
		if (ownedBy === "library") return "Ollama";
	}
	for (const m of models) {
		// MTPLX /v1/models entries carry a `capability` field (chat/embedding/rerank)
		if (typeof m.capability === "string" && (m.capability as string).length > 0) return "MTPLX";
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

function parseArgValue(args: string[] | undefined, flag: string): number | null {
	if (!args) return null;
	for (let i = 0; i < args.length - 1; i++) {
		if (args[i] === flag) {
			const n = parseInt(args[i + 1], 10);
			return isNaN(n) ? null : n;
		}
	}
	return null;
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

	// Context window: standard fields, then llama.cpp args/preset, then loaded meta,
	// then native-endpoint enrichment (llama.cpp /props, oMLX status, Ollama /api/ps, LM Studio)
	let contextWindow =
		tryNum(raw.context_length) ??
		tryNum(raw.context_window) ??
		tryNum(raw.max_model_len) ??
		tryNum(raw.max_context_len) ??
		tryNum(raw.max_context_length) ??
		parseArgValue(args, "--ctx-size") ??
		parsePresetValue(preset, "ctx-size");
	if (contextWindow === null && raw.meta && typeof raw.meta === "object") {
		contextWindow = tryNum((raw.meta as Record<string, unknown>).n_ctx);
	}
	if (contextWindow === null) contextWindow = enriched.contextWindow ?? null;

	// Max output tokens
	let maxTokens =
		tryNum(raw.max_tokens) ??
		tryNum(raw.max_output_tokens) ??
		tryNum(raw.max_completion_tokens) ??
		parseArgValue(args, "--n-predict") ??
		parsePresetValue(preset, "n-predict");
	if (maxTokens === null) maxTokens = enriched.maxTokens ?? null;

	// Reasoning
	let reasoning: boolean | null = null;
	if (Array.isArray(raw.capabilities)) reasoning = (raw.capabilities as string[]).includes("reasoning");
	if (reasoning === null && raw.reasoning !== undefined) reasoning = !!raw.reasoning;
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

	// 2. Direct input array on the model object
	if (!input && Array.isArray(raw.input)) {
		input = raw.input as string[];
		if (input.includes("image")) hasVision = true;
	}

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
	let vision: boolean | null = null;
	if (hasVision) vision = true;
	else if (enriched.vision === false || rawModelType?.toLowerCase() === "llm" || input !== null) vision = false;

	// Thinking controls that the server reports (oMLX status, Ollama, LM Studio, llama.cpp chat template)
	let thinking: ServerThinkingReport | null = null;
	if (enriched.hasThinkingReport || enriched.chatTemplate) {
		thinking = {};
		if (enriched.hasThinkingReport) {
			thinking.thinkingDefault = enriched.thinkingDefault;
			thinking.preserveThinkingDefault = enriched.preserveThinkingDefault;
			thinking.reasoningEfforts = enriched.reasoningEfforts;
		}
		if (enriched.chatTemplate) thinking.chatTemplate = enriched.chatTemplate;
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
	if (loaded === undefined && enriched.loaded === true) loaded = true;
	const source = String(raw.source ?? (status ? "server args" : "api"));

	const config: ModelConfig = { id, name, contextWindow, maxTokens, reasoning, input, source, loaded, vision, modelType, thinking };
	if (enriched.maxContextWindow !== undefined) config.maxContextWindow = enriched.maxContextWindow;
	// The origin is true only when the registered value is the native value.
	if (enriched.contextWindowFrom && contextWindow === enriched.contextWindow) {
		config.contextWindowFrom = enriched.contextWindowFrom;
	}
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
	const serverType = detectServerType(response.headers, models);
	const enrichment = await enrichModels(baseUrl, apiKey, serverType, models, { ...options, signal });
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
	for (const model of models) {
		const old = earlier.get(String(model.id ?? ""));
		if (!old) continue;
		const { loaded: _loaded, ...kept } = old;
		if (kept.contextWindowFrom === "loaded") kept.contextWindowFrom = "last-seen";
		model[ENRICH_KEY] = { ...kept, ...withoutUndefined(enrichmentOf(model) ?? {}) };
	}
}

function mergeEnrichment(model: Record<string, unknown>, enrichment: ModelEnrichment): void {
	const values = withoutUndefined(enrichment);
	if (Object.keys(values).length > 0) model[ENRICH_KEY] = { ...enrichmentOf(model), ...values };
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

type NativeAnswer = { state: "ok"; data: Record<string, unknown> } | { state: "missing" | "failed" };

/** `failed` when a call failed, else `ok` when a call gave data, else `none`. */
function enrichmentResult(...answers: NativeAnswer[]): EnrichmentResult {
	if (answers.some((answer) => answer.state === "failed")) return "failed";
	return answers.some((answer) => answer.state === "ok") ? "ok" : "none";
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
	options: ScanOptions & { signal?: AbortSignal } = {},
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
			return data && typeof data === "object" ? { state: "ok", data: data as Record<string, unknown> } : { state: "failed" };
		} catch {
			return { state: "failed" };
		}
	};
	const list = (v: unknown): Record<string, unknown>[] =>
		Array.isArray(v) ? v.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
	const record = (v: unknown): Record<string, unknown> =>
		v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
	const strings = (v: unknown): string[] | undefined =>
		Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : undefined;
	try {
		if (serverType === "llama.cpp") {
			// Native /props: the real runtime context, the VLM flag and the chat template.
			// The answer is for one model only. A router answer is for no model.
			const answer = await call("/props");
			if (answer.state !== "ok") return enrichmentResult(answer);
			const props = answer.data;
			if (props.role === "router") return "none";
			let target: Record<string, unknown> | undefined;
			if (models.length === 1) {
				target = models[0];
			} else {
				const names = new Set<string>();
				if (typeof props.model_alias === "string" && props.model_alias) names.add(props.model_alias);
				if (typeof props.model_path === "string" && props.model_path) {
					const file = props.model_path.split(/[\\/]/).pop() ?? "";
					if (file) names.add(file).add(file.replace(/\.gguf$/i, ""));
				}
				target = models.find((m) => names.has(String(m.id ?? "")));
			}
			if (!target) return "none";
			const gen = props.default_generation_settings as Record<string, unknown> | undefined;
			const nCtx = gen ? tryNum(gen.n_ctx) : null;
			const visionFlag = (props.modalities as Record<string, unknown> | undefined)?.vision;
			const e: ModelEnrichment = {};
			if (nCtx !== null && nCtx > 0) e.contextWindow = nCtx;
			if (typeof visionFlag === "boolean") e.vision = visionFlag;
			if (typeof props.chat_template === "string" && props.chat_template) e.chatTemplate = props.chat_template;
			if (Object.keys(e).length > 0) mergeEnrichment(target, e);
			return "ok";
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
				// An older server has none of the thinking fields. Then there is no report.
				if ("thinking_default" in entry || "preserve_thinking_default" in entry || "reasoning_efforts" in entry) {
					const flag = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
					e.hasThinkingReport = true;
					e.thinkingDefault = flag(entry.thinking_default);
					e.preserveThinkingDefault = flag(entry.preserve_thinking_default);
					e.reasoningEfforts = Array.isArray(entry.reasoning_efforts)
						? entry.reasoning_efforts.filter((v): v is string => typeof v === "string")
						: null;
				}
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
			if (ps.state === "ok") {
				for (const entry of list(ps.data.models)) {
					const name = String(entry.name ?? entry.model ?? "");
					if (!name) continue;
					loadedNames.add(name);
					const context = positive(entry.context_length);
					if (context !== undefined) loadedContext.set(name, context);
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
		// vLLM / SGLang / MTPLX / generic: no reliable native metadata
		// endpoint today (see docs/providers/ — context stays override-driven)
		return "none";
	} catch {
		/* enrichment is best-effort — never fail the scan */
		return "failed";
	}
}
