/**
 * Explicit Agent Readiness Smoke-Test Probe.
 *
 * Runs three tiny, deterministic micro-probes against a live OpenAI-compatible
 * `/v1/chat/completions` endpoint to verify that a local model + server pair is
 * ready for coding-agent workloads:
 *   1. `tool-calling`     — 1-tool call with nested `$defs`/`$ref` (optionally repaired)
 *   2. `thinking-control` — `off` / `on` wire params + `<think>` leak & `reasoning` checks
 *   3. `kv-cache`         — 2-turn prefix reuse + speed metrics (`cached_tokens`, `timings`)
 *
 * Pure domain module (no Pi API, no storage). Never leaks API keys in errors.
 */

import { redactSecret } from "./providers.ts";
import { repairRequestToolSchemas } from "./schema-repair.ts";

export type ProbeCheckStatus = "pass" | "warn" | "fail" | "skipped";

export interface ProbeCheckResult {
	name: "tool-calling" | "thinking-control" | "kv-cache";
	status: ProbeCheckStatus;
	summary: string;
	hint?: string;
	latencyMs?: number;
}

export interface AgentReadinessReport {
	providerName: string;
	modelId: string;
	serverType: string;
	overall: "ready" | "degraded" | "failed";
	checks: ProbeCheckResult[];
	metrics: {
		ttftMs?: number;
		cachedTokens?: number;
		promptTokens?: number;
		cacheHitPct?: number;
		decodeTps?: number;
		prefillTps?: number;
	};
	totalDurationMs: number;
}

export interface AgentProbeInput {
	providerName: string;
	baseUrl: string;
	apiKey?: string;
	modelId: string;
	serverType: string;
	repairSchemas: boolean;
	reasoning: boolean;
	offParams?: Record<string, unknown>;
	activeParams?: Record<string, unknown>;
	timeoutMs?: number;
	signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const PROBE_MAX_TOKENS = 64;
const ERROR_SNIPPET_LIMIT = 180;

const RAW_THINK_TAG_RE = /<\/?think\b[^>]*>|\[\/?THINK\]/i;

/**
 * Deterministic ~180-word static system prompt so prefix caching engages across
 * engines (meeting KV cache block/root thresholds) on turn 2.
 */
const KV_PROBE_SYSTEM_PROMPT = [
	"You are a deterministic software engineering assistant operating inside a local workspace.",
	"Follow every instruction literally, keep replies concise, and preserve formatting consistency across turns.",
	"When answering short verification prompts, return only the requested token or value without extra commentary, markdown wrappers, or apologies.",
	"Treat repository file paths, symbol names, configuration keys, and test assertions as exact identifiers that must not be paraphrased or invented.",
	"Before proposing code edits, verify existing module boundaries, type signatures, and runtime constraints so that changes remain minimal, composable, and backwards compatible.",
	"Never expose credentials, bearer tokens, environment secrets, or private keys in logs, summaries, or diagnostic output.",
	"Prefer pure functions for business logic, explicit error handling for network boundaries, and deterministic fixtures for automated tests.",
	"When a tool schema is provided, invoke the matching tool with valid JSON arguments instead of simulating tool output in plain text.",
	"When thinking controls are active, separate internal reasoning from the final response and keep the final answer direct.",
	"Maintain stable system instructions across consecutive turns so prompt prefix caching can reuse computed key-value state efficiently without invalidating prior context blocks.",
].join(" ");

/**
 * Tool definition using a Pydantic-style nested `$defs`/`$ref` parameter.
 * Passed through `repairRequestToolSchemas` when `input.repairSchemas` is true
 * so the probe exercises real-world grammar compatibility end to end.
 */
const PROBE_TOOL_DEFINITION = {
	type: "function",
	function: {
		name: "get_status",
		description: "Check the current health status of a service.",
		parameters: {
			type: "object",
			properties: {
				target: {
					$defs: {
						ServiceTarget: {
							type: "object",
							properties: {
								service: {
									type: "string",
									description: "Name of the service to inspect.",
								},
							},
							required: ["service"],
						},
					},
					$ref: "#/$defs/ServiceTarget",
				},
			},
			required: ["target"],
		},
	},
};

type JsonRecord = Record<string, unknown>;

interface ChatCallSuccess {
	ok: true;
	body: JsonRecord;
	message: JsonRecord;
	latencyMs: number;
	elapsedMs: number;
}

interface ChatCallFailure {
	ok: false;
	httpStatus?: number;
	error: string;
	latencyMs: number;
}

type ChatCallOutcome = ChatCallSuccess | ChatCallFailure;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function chatCompletionsUrl(baseUrl: string): string {
	const clean = baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
	return `${clean}/v1/chat/completions`;
}

function joinSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function extractErrorSnippet(rawText: string, apiKey?: string): string {
	const trimmed = rawText.trim();
	if (!trimmed) return "";
	let detail = trimmed;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (isRecord(parsed)) {
			const nested = isRecord(parsed.error) ? parsed.error : undefined;
			const msg =
				nonEmptyString(nested?.message) ??
				nonEmptyString(parsed.error) ??
				nonEmptyString(parsed.message) ??
				nonEmptyString(parsed.detail);
			if (msg) detail = msg;
		}
	} catch {
		// Non-JSON error body; keep trimmed raw text.
	}
	const collapsed = detail.replace(/\s+/g, " ").trim();
	const redacted = redactSecret(collapsed, apiKey);
	return redacted.length > ERROR_SNIPPET_LIMIT
		? `${redacted.slice(0, ERROR_SNIPPET_LIMIT - 1)}…`
		: redacted;
}

function buildRequestBody(
	modelId: string,
	messages: Array<{ role: string; content: string }>,
	extraParams?: Record<string, unknown>,
	extraFields?: Record<string, unknown>,
): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		...(extraParams ?? {}),
		...(extraFields ?? {}),
		model: modelId,
		messages,
		stream: false,
		max_tokens: PROBE_MAX_TOKENS,
	};
	if (payload.temperature === undefined) payload.temperature = 0;
	return payload;
}

async function postChatCompletion(
	input: AgentProbeInput,
	payload: Record<string, unknown>,
): Promise<ChatCallOutcome> {
	const url = chatCompletionsUrl(input.baseUrl);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
	};
	if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`;
	const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const startedAt = performance.now();

	let response: Response;
	let rawText: string;
	try {
		response = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal: joinSignals(input.signal, timeoutMs),
		});
		rawText = await response.text();
	} catch (err) {
		const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
		const rawMessage = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: redactSecret(rawMessage, input.apiKey),
			latencyMs,
		};
	}

	const elapsedMs = Math.max(0, performance.now() - startedAt);
	const latencyMs = Math.round(elapsedMs);
	if (!response.ok) {
		const detail = extractErrorSnippet(rawText, input.apiKey);
		return {
			ok: false,
			httpStatus: response.status,
			error: detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`,
			latencyMs,
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return {
			ok: false,
			error: "Malformed response: expected JSON object",
			latencyMs,
		};
	}

	if (!isRecord(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) {
		return {
			ok: false,
			error: "Malformed response: missing choices[0]",
			latencyMs,
		};
	}
	const firstChoice = parsed.choices[0];
	if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
		return {
			ok: false,
			error: "Malformed response: missing choices[0].message",
			latencyMs,
		};
	}
	return { ok: true, body: parsed, message: firstChoice.message, latencyMs, elapsedMs };
}

// ---------------------------------------------------------------------------
// Check 1: Tool Calling
// ---------------------------------------------------------------------------

function toolCallFailureHint(httpStatus: number | undefined, error: string, repairSchemas: boolean): string {
	if (httpStatus === 401 || httpStatus === 403) {
		return "Authentication failed — check the source API key.";
	}
	if (httpStatus === 400 || /schema|grammar|\$defs|\$ref|tool/i.test(error)) {
		return repairSchemas
			? "Server rejected the tool request (HTTP 400) — check --jinja / --tool-call-parser or model tool-calling support."
			: "Server rejected the tool schema (HTTP 400) — enable tool-schema repair or check --jinja / --tool-call-parser.";
	}
	return "Verify endpoint reachability, model availability, and server tool-calling support.";
}

function validateToolArguments(rawArgs: unknown): boolean {
	if (typeof rawArgs === "string") {
		try {
			const parsed: unknown = JSON.parse(rawArgs);
			return isRecord(parsed);
		} catch {
			return false;
		}
	}
	return isRecord(rawArgs);
}

async function runToolCallingCheck(input: AgentProbeInput): Promise<ProbeCheckResult> {
	const rawPayload = buildRequestBody(
		input.modelId,
		[
			{
				role: "user",
				content: 'Call the get_status tool with target.service = "api". Do not answer in prose.',
			},
		],
		input.offParams,
		{
			tools: [PROBE_TOOL_DEFINITION],
			tool_choice: "auto",
		},
	);
	const wirePayload = input.repairSchemas
		? (repairRequestToolSchemas(rawPayload).payload as Record<string, unknown>)
		: rawPayload;

	const outcome = await postChatCompletion(input, wirePayload);
	if (!outcome.ok) {
		return {
			name: "tool-calling",
			status: "fail",
			summary: outcome.error,
			hint: toolCallFailureHint(outcome.httpStatus, outcome.error, input.repairSchemas),
			latencyMs: outcome.latencyMs,
		};
	}

	const toolCalls = outcome.message.tool_calls;
	if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
		return {
			name: "tool-calling",
			status: "warn",
			summary: "Model answered with text instead of calling 'get_status'",
			hint: "Check server --jinja / --tool-call-parser and model tool-calling support.",
			latencyMs: outcome.latencyMs,
		};
	}

	const matchedCall = toolCalls.find(
		(call) => isRecord(call) && isRecord(call.function) && call.function.name === "get_status",
	);
	if (!matchedCall || !isRecord(matchedCall) || !isRecord(matchedCall.function)) {
		const firstCall = toolCalls[0];
		const actualName =
			isRecord(firstCall) && isRecord(firstCall.function) && typeof firstCall.function.name === "string"
				? firstCall.function.name
				: "unknown";
		return {
			name: "tool-calling",
			status: "warn",
			summary: `Model called unexpected tool '${actualName}' instead of 'get_status'`,
			hint: "Check server --jinja / --tool-call-parser and model tool-calling support.",
			latencyMs: outcome.latencyMs,
		};
	}

	if (!validateToolArguments(matchedCall.function.arguments)) {
		return {
			name: "tool-calling",
			status: "fail",
			summary: "Tool call 'get_status' returned malformed JSON arguments",
			hint: "Check server --tool-call-parser and chat template tool-call formatting.",
			latencyMs: outcome.latencyMs,
		};
	}

	return {
		name: "tool-calling",
		status: "pass",
		summary: input.repairSchemas
			? "Tool call 'get_status' succeeded (schema repaired)"
			: "Tool call 'get_status' succeeded",
		latencyMs: outcome.latencyMs,
	};
}

// ---------------------------------------------------------------------------
// Check 2: Thinking Control
// ---------------------------------------------------------------------------

function disablesThinking(params: Record<string, unknown> | undefined): boolean {
	if (!params) return false;
	if (params.enable_thinking === false) return true;
	if (params.reasoning_effort === "none" || params.reasoning_effort === "off") return true;
	const kwargs = params.chat_template_kwargs;
	if (isRecord(kwargs)) {
		if (kwargs.enable_thinking === false) return true;
		if (kwargs.reasoning_effort === "none" || kwargs.reasoning_effort === "off") return true;
	}
	return false;
}

function rawThinkLeakHint(serverType: string): string {
	switch (serverType) {
		case "llama.cpp":
		case "llama-swap":
			return "Raw <think> leaked into content — enable --reasoning-parser / --jinja on the server.";
		case "vLLM":
		case "SGLang":
			return `Raw <think> leaked into content — enable --reasoning-parser on ${serverType}.`;
		case "oMLX":
		case "Basalt":
		case "Splash":
			return `Raw <think> leaked into content — check reasoning parser / chat template configuration on ${serverType}.`;
		case "Ollama":
		case "LM Studio":
			return `Raw <think> leaked into content — verify thinking parser support in ${serverType} for this model.`;
		default:
			return "Raw <think> leaked into content — enable --reasoning-parser / --jinja on the server.";
	}
}

interface MessageThinkingInspection {
	hasReasoningContent: boolean;
	hasReasoningOnly: boolean;
	hasRawThinkLeak: boolean;
}

function inspectMessageThinking(message: JsonRecord): MessageThinkingInspection {
	const reasoningContent = nonEmptyString(message.reasoning_content);
	const reasoningField = nonEmptyString(message.reasoning);
	const content = typeof message.content === "string" ? message.content : "";
	return {
		hasReasoningContent: reasoningContent !== undefined,
		hasReasoningOnly: reasoningField !== undefined && reasoningContent === undefined,
		hasRawThinkLeak: reasoningContent === undefined && RAW_THINK_TAG_RE.test(content),
	};
}

async function runThinkingControlCheck(input: AgentProbeInput): Promise<ProbeCheckResult> {
	if (!input.reasoning || (!input.offParams && !input.activeParams)) {
		return {
			name: "thinking-control",
			status: "skipped",
			summary: "Model has no thinking controls",
		};
	}

	const messages = [{ role: "user", content: "Reply with OK only." }];
	let totalLatencyMs = 0;
	let offInspection: MessageThinkingInspection | undefined;
	let onInspection: MessageThinkingInspection | undefined;

	if (input.offParams !== undefined) {
		const offOutcome = await postChatCompletion(
			input,
			buildRequestBody(input.modelId, messages, input.offParams),
		);
		totalLatencyMs += offOutcome.latencyMs;
		if (!offOutcome.ok) {
			return {
				name: "thinking-control",
				status: "fail",
				summary: `Thinking off request failed (${offOutcome.error})`,
				hint:
					offOutcome.httpStatus === 401 || offOutcome.httpStatus === 403
						? "Authentication failed — check the source API key."
						: "Check whether the server accepts thinking-off parameters for this model.",
				latencyMs: totalLatencyMs,
			};
		}
		offInspection = inspectMessageThinking(offOutcome.message);
	}

	if (input.activeParams !== undefined) {
		const onOutcome = await postChatCompletion(
			input,
			buildRequestBody(input.modelId, messages, input.activeParams),
		);
		totalLatencyMs += onOutcome.latencyMs;
		if (!onOutcome.ok) {
			return {
				name: "thinking-control",
				status: "fail",
				summary: `Thinking on request failed (${onOutcome.error})`,
				hint:
					onOutcome.httpStatus === 401 || onOutcome.httpStatus === 403
						? "Authentication failed — check the source API key."
						: "Check whether the server accepts reasoning_effort / chat_template_kwargs for this model.",
				latencyMs: totalLatencyMs,
			};
		}
		onInspection = inspectMessageThinking(onOutcome.message);
	}

	if (onInspection?.hasRawThinkLeak || offInspection?.hasRawThinkLeak) {
		return {
			name: "thinking-control",
			status: "warn",
			summary: "Raw <think> tags leaked into message content",
			hint: rawThinkLeakHint(input.serverType),
			latencyMs: totalLatencyMs,
		};
	}

	if (onInspection?.hasReasoningOnly || offInspection?.hasReasoningOnly) {
		return {
			name: "thinking-control",
			status: "warn",
			summary: "Server populated 'reasoning' instead of 'reasoning_content'",
			hint: "Server emitted 'reasoning' instead of 'reasoning_content'; check replay template compatibility.",
			latencyMs: totalLatencyMs,
		};
	}

	if (
		offInspection &&
		disablesThinking(input.offParams) &&
		(offInspection.hasReasoningContent || offInspection.hasReasoningOnly || offInspection.hasRawThinkLeak)
	) {
		return {
			name: "thinking-control",
			status: "warn",
			summary: "Thinking remained active despite off parameters",
			hint: "Server ignored thinking-off parameters; verify chat template kwargs or reasoning_effort support.",
			latencyMs: totalLatencyMs,
		};
	}

	const summary =
		offInspection && onInspection
			? onInspection.hasReasoningContent
				? "Thinking off/on clean (reasoning_content separated)"
				: "Thinking off/on accepted cleanly"
			: onInspection
				? onInspection.hasReasoningContent
					? "Thinking on clean (reasoning_content separated)"
					: "Thinking on accepted cleanly"
				: "Thinking off accepted cleanly";

	return {
		name: "thinking-control",
		status: "pass",
		summary,
		latencyMs: totalLatencyMs,
	};
}

// ---------------------------------------------------------------------------
// Check 3: KV Cache Reuse & Speed
// ---------------------------------------------------------------------------

function kvCacheMissHint(serverType: string): string {
	switch (serverType) {
		case "llama.cpp":
		case "llama-swap":
			return "Verify llama.cpp prompt caching (--cache-ram / --slots) and keep thinking parameters stable across turns.";
		case "vLLM":
			return "Enable --enable-prefix-caching on vLLM to reuse system prompt KV blocks.";
		case "SGLang":
			return "Ensure RadixAttention prefix caching is enabled on SGLang (do not disable radix cache).";
		case "oMLX":
		case "Basalt":
		case "Splash":
			return `Verify prefix caching is enabled on ${serverType} and system prompt exceeds its cache block size.`;
		case "Ollama":
		case "LM Studio":
			return `${serverType} may not expose cached_tokens in OpenAI usage; check server logs to verify KV reuse.`;
		default:
			return "Server did not report cached prompt tokens — verify prefix/KV caching is enabled and reported in usage.";
	}
}

interface KvCheckOutcome {
	check: ProbeCheckResult;
	metrics: AgentReadinessReport["metrics"];
}

async function runKvCacheCheck(input: AgentProbeInput): Promise<KvCheckOutcome> {
	const sharedParams = input.activeParams ?? input.offParams;
	const turn1Messages = [
		{ role: "system", content: KV_PROBE_SYSTEM_PROMPT },
		{ role: "user", content: "Say 1" },
	];

	const turn1 = await postChatCompletion(
		input,
		buildRequestBody(input.modelId, turn1Messages, sharedParams),
	);
	if (!turn1.ok) {
		return {
			check: {
				name: "kv-cache",
				status: "fail",
				summary: `Turn 1 failed (${turn1.error})`,
				hint:
					turn1.httpStatus === 401 || turn1.httpStatus === 403
						? "Authentication failed — check the source API key."
						: "Verify server availability before testing KV prefix cache reuse.",
				latencyMs: turn1.latencyMs,
			},
			metrics: {},
		};
	}

	const turn1Reply =
		typeof turn1.message.content === "string" && turn1.message.content.trim().length > 0
			? turn1.message.content
			: "1";
	const turn2Messages = [
		...turn1Messages,
		{ role: "assistant", content: turn1Reply },
		{ role: "user", content: "Say 2" },
	];

	const turn2 = await postChatCompletion(
		input,
		buildRequestBody(input.modelId, turn2Messages, sharedParams),
	);
	const totalLatencyMs = turn1.latencyMs + turn2.latencyMs;
	if (!turn2.ok) {
		return {
			check: {
				name: "kv-cache",
				status: "fail",
				summary: `Turn 2 failed (${turn2.error})`,
				hint:
					turn2.httpStatus === 401 || turn2.httpStatus === 403
						? "Authentication failed — check the source API key."
						: "Multi-turn follow-up failed; inspect server logs for chat-template or context errors.",
				latencyMs: totalLatencyMs,
			},
			metrics: {},
		};
	}

	const usage = isRecord(turn2.body.usage) ? turn2.body.usage : undefined;
	const promptTokensDetails =
		usage && isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
	const timings = isRecord(turn2.body.timings) ? turn2.body.timings : undefined;

	const cachedTokens =
		nonNegativeNumber(promptTokensDetails?.cached_tokens) ??
		nonNegativeNumber(usage?.prompt_cache_hit_tokens) ??
		nonNegativeNumber(usage?.cached_tokens) ??
		nonNegativeNumber(timings?.cache_n);
	const promptTokens = nonNegativeNumber(usage?.prompt_tokens);
	const cacheHitPct =
		cachedTokens !== undefined && promptTokens !== undefined && promptTokens > 0
			? Math.min(100, Math.round((cachedTokens / promptTokens) * 100))
			: undefined;

	const completionTokens = positiveNumber(usage?.completion_tokens);
	const rawDecodeTps =
		positiveNumber(timings?.predicted_per_second) ??
		(completionTokens !== undefined && turn2.elapsedMs > 0
			? completionTokens / (turn2.elapsedMs / 1000)
			: undefined);
	const decodeTps = rawDecodeTps !== undefined ? round1(rawDecodeTps) : undefined;
	const rawPrefillTps = positiveNumber(timings?.prompt_per_second);
	const prefillTps = rawPrefillTps !== undefined ? round1(rawPrefillTps) : undefined;
	const rawTtftMs = nonNegativeNumber(timings?.prompt_ms);
	const ttftMs = rawTtftMs !== undefined ? round1(rawTtftMs) : undefined;

	const metrics: AgentReadinessReport["metrics"] = {};
	if (ttftMs !== undefined) metrics.ttftMs = ttftMs;
	if (cachedTokens !== undefined) metrics.cachedTokens = cachedTokens;
	if (promptTokens !== undefined) metrics.promptTokens = promptTokens;
	if (cacheHitPct !== undefined) metrics.cacheHitPct = cacheHitPct;
	if (decodeTps !== undefined) metrics.decodeTps = decodeTps;
	if (prefillTps !== undefined) metrics.prefillTps = prefillTps;

	if (cachedTokens !== undefined && cachedTokens > 0) {
		const cachePart =
			cacheHitPct !== undefined && promptTokens !== undefined
				? `Cache hit ${cacheHitPct}% (${cachedTokens}/${promptTokens} tok)`
				: `Cache hit (${cachedTokens} tok)`;
		const speedPart = decodeTps !== undefined ? ` · ${Math.round(decodeTps)} tok/s` : "";
		return {
			check: {
				name: "kv-cache",
				status: "pass",
				summary: `${cachePart}${speedPart}`,
				latencyMs: totalLatencyMs,
			},
			metrics,
		};
	}

	return {
		check: {
			name: "kv-cache",
			status: "warn",
			summary: "No cached tokens reported on turn 2",
			hint: kvCacheMissHint(input.serverType),
			latencyMs: totalLatencyMs,
		},
		metrics,
	};
}

// ---------------------------------------------------------------------------
// Public entrypoint & formatter
// ---------------------------------------------------------------------------

function aggregateOverall(checks: readonly ProbeCheckResult[]): AgentReadinessReport["overall"] {
	if (checks.some((check) => check.status === "fail")) return "failed";
	if (checks.some((check) => check.status === "warn")) return "degraded";
	return "ready";
}

export async function runAgentReadinessProbe(input: AgentProbeInput): Promise<AgentReadinessReport> {
	const startedAt = performance.now();

	const toolCheck = await runToolCallingCheck(input);
	const thinkingCheck = await runThinkingControlCheck(input);
	const { check: kvCheck, metrics } = await runKvCacheCheck(input);

	const checks: ProbeCheckResult[] = [toolCheck, thinkingCheck, kvCheck];
	const totalDurationMs = Math.max(0, Math.round(performance.now() - startedAt));

	return {
		providerName: input.providerName,
		modelId: input.modelId,
		serverType: input.serverType,
		overall: aggregateOverall(checks),
		checks,
		metrics,
		totalDurationMs,
	};
}

const STATUS_BADGE: Record<ProbeCheckStatus, string> = {
	pass: "PASS",
	warn: "WARN",
	fail: "FAIL",
	skipped: "SKIP",
};

export function formatAgentReadinessLines(report: AgentReadinessReport): string[] {
	const lines: string[] = [
		`Agent Readiness: ${report.providerName}/${report.modelId} (${report.serverType}) — ${report.overall.toUpperCase()} (${report.totalDurationMs} ms)`,
	];

	for (const check of report.checks) {
		const latency = check.latencyMs !== undefined ? ` (${check.latencyMs} ms)` : "";
		lines.push(`- [${STATUS_BADGE[check.status]}] ${check.name}: ${check.summary}${latency}`);
		if (check.hint) {
			lines.push(`  Hint: ${check.hint}`);
		}
	}

	const metricParts: string[] = [];
	if (report.metrics.cachedTokens !== undefined) {
		if (report.metrics.cacheHitPct !== undefined && report.metrics.promptTokens !== undefined) {
			metricParts.push(
				`cache ${report.metrics.cacheHitPct}% (${report.metrics.cachedTokens}/${report.metrics.promptTokens} tok)`,
			);
		} else {
			metricParts.push(`cache ${report.metrics.cachedTokens} tok`);
		}
	}
	if (report.metrics.ttftMs !== undefined) metricParts.push(`TTFT ${Math.round(report.metrics.ttftMs)} ms`);
	if (report.metrics.prefillTps !== undefined) metricParts.push(`prefill ${Math.round(report.metrics.prefillTps)} tok/s`);
	if (report.metrics.decodeTps !== undefined) metricParts.push(`decode ${Math.round(report.metrics.decodeTps)} tok/s`);

	if (metricParts.length > 0) {
		lines.push(`Metrics: ${metricParts.join(" · ")}`);
	}

	return lines;
}
