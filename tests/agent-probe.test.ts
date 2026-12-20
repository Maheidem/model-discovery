import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
	formatAgentReadinessLines,
	runAgentReadinessProbe,
	type AgentProbeInput,
	type AgentReadinessReport,
} from "../extensions/agent-probe.ts";

type Json = Record<string, unknown>;

interface CapturedRequest {
	method: string;
	url: string;
	headers: IncomingMessage["headers"];
	body: Json;
}

interface MockResponse {
	status?: number;
	body: Json | string;
}

type MockHandler = (req: CapturedRequest, index: number) => MockResponse | Promise<MockResponse>;

async function withMockServer<T>(
	handler: MockHandler,
	work: (url: string, requests: CapturedRequest[]) => Promise<T>,
): Promise<T> {
	const requests: CapturedRequest[] = [];
	const server: Server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const text = Buffer.concat(chunks).toString("utf8");
		const parsed = text ? (JSON.parse(text) as Json) : {};
		const captured: CapturedRequest = {
			method: request.method ?? "",
			url: request.url ?? "",
			headers: request.headers,
			body: parsed,
		};
		const index = requests.length;
		requests.push(captured);

		const result = await handler(captured, index);
		const status = result.status ?? 200;
		const isJson = typeof result.body !== "string";
		response.writeHead(status, {
			"content-type": isJson ? "application/json" : "text/plain",
		});
		response.end(isJson ? JSON.stringify(result.body) : result.body);
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		return await work(`http://127.0.0.1:${port}`, requests);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

function baseInput(baseUrl: string, overrides: Partial<AgentProbeInput> = {}): AgentProbeInput {
	return {
		providerName: "local-llama",
		baseUrl,
		modelId: "qwen3.8-27b",
		serverType: "llama.cpp",
		repairSchemas: true,
		reasoning: true,
		offParams: { chat_template_kwargs: { enable_thinking: false } },
		activeParams: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" } },
		...overrides,
	};
}

function toolCallOkResponse(): MockResponse {
	return {
		body: {
			id: "chatcmpl-tool",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: {
									name: "get_status",
									arguments: JSON.stringify({ target: { service: "api" } }),
								},
							},
						],
					},
				},
			],
		},
	};
}

function textResponse(content: string, extraMessage: Json = {}, extraBody: Json = {}): MockResponse {
	return {
		body: {
			id: "chatcmpl-msg",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content,
						...extraMessage,
					},
				},
			],
			...extraBody,
		},
	};
}

test("full ready pass: tool_calls + clean reasoning_content + cached_tokens + timings", async () => {
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			if (idx === 1) return textResponse("OK"); // thinking off
			if (idx === 2) return textResponse("OK", { reasoning_content: "Simple acknowledgement." }); // thinking on
			if (idx === 3) return textResponse("1"); // kv turn 1
			return textResponse(
				"2",
				{},
				{
					usage: {
						prompt_tokens: 182,
						completion_tokens: 2,
						prompt_tokens_details: { cached_tokens: 142 },
					},
					timings: {
						prompt_ms: 41.8,
						prompt_per_second: 956.4,
						predicted_per_second: 140.2,
					},
				},
			);
		},
		async (url, requests) => {
			const report = await runAgentReadinessProbe(
				baseInput(`${url}/v1/`, { apiKey: "sk-test-token-999" }),
			);

			assert.equal(report.overall, "ready");
			assert.equal(report.providerName, "local-llama");
			assert.equal(report.modelId, "qwen3.8-27b");
			assert.equal(report.serverType, "llama.cpp");
			assert.equal(report.checks.length, 3);
			assert.equal(report.checks[0].name, "tool-calling");
			assert.equal(report.checks[0].status, "pass");
			assert.equal(report.checks[1].name, "thinking-control");
			assert.equal(report.checks[1].status, "pass");
			assert.match(report.checks[1].summary, /reasoning_content/);
			assert.equal(report.checks[2].name, "kv-cache");
			assert.equal(report.checks[2].status, "pass");
			assert.equal(report.checks[2].summary, "Cache hit 78% (142/182 tok) · 140 tok/s");

			assert.deepEqual(report.metrics, {
				ttftMs: 41.8,
				cachedTokens: 142,
				promptTokens: 182,
				cacheHitPct: 78,
				decodeTps: 140.2,
				prefillTps: 956.4,
			});
			assert.ok(report.totalDurationMs >= 0);

			// Verify wire requests: normalized URL, Bearer auth, stream:false, max_tokens:64, temperature:0
			assert.equal(requests.length, 5);
			for (const req of requests) {
				assert.equal(req.method, "POST");
				assert.equal(req.url, "/v1/chat/completions");
				assert.equal(req.headers.authorization, "Bearer sk-test-token-999");
				assert.equal(req.body.model, "qwen3.8-27b");
				assert.equal(req.body.stream, false);
				assert.equal(req.body.max_tokens, 64);
				assert.equal(req.body.temperature, 0);
			}

			// Verify KV-cache turns keep identical activeParams & static ~180-word system prompt
			const turn1Messages = requests[3].body.messages as Array<{ role: string; content: string }>;
			const turn2Messages = requests[4].body.messages as Array<{ role: string; content: string }>;
			assert.equal(turn1Messages[0].role, "system");
			assert.equal(turn1Messages[0].content, turn2Messages[0].content);
			const wordCount = turn1Messages[0].content.split(/\s+/).filter(Boolean).length;
			assert.ok(wordCount >= 160 && wordCount <= 220, `expected ~180-word prompt, got ${wordCount}`);
			assert.equal(turn1Messages[1].content, "Say 1");
			assert.equal(turn2Messages[2].role, "assistant");
			assert.equal(turn2Messages[2].content, "1");
			assert.equal(turn2Messages[3].content, "Say 2");
			assert.deepEqual(requests[3].body.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "low",
			});
			assert.deepEqual(requests[4].body.chat_template_kwargs, requests[3].body.chat_template_kwargs);
		},
	);
});

test("repairRequestToolSchemas hoists and inlines nested $defs/$ref when repairSchemas is true", async () => {
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			return textResponse(
				"2",
				{},
				{ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 140 } } },
			);
		},
		async (url, requests) => {
			await runAgentReadinessProbe(
				baseInput(url, { repairSchemas: true, reasoning: false }),
			);
			const toolReq = requests[0].body;
			const tools = toolReq.tools as Array<{ function: { name: string; parameters: Json } }>;
			assert.equal(tools[0].function.name, "get_status");
			const serialized = JSON.stringify(tools[0].function.parameters);
			assert.equal(serialized.includes("$defs"), false, "repaired schema must not leak $defs");
			assert.equal(serialized.includes("$ref"), false, "repaired schema must not leak $ref");
			const props = tools[0].function.parameters.properties as Record<string, Json>;
			assert.equal(props.target.type, "object");
			assert.ok((props.target.properties as Record<string, Json>).service);
		},
	);

	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			return textResponse(
				"2",
				{},
				{ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 140 } } },
			);
		},
		async (url, requests) => {
			await runAgentReadinessProbe(
				baseInput(url, { repairSchemas: false, reasoning: false }),
			);
			const tools = requests[0].body.tools as Array<{ function: { parameters: Json } }>;
			const serialized = JSON.stringify(tools[0].function.parameters);
			assert.equal(serialized.includes("$defs"), true, "unrepaired schema keeps nested $defs");
			assert.equal(serialized.includes("$ref"), true, "unrepaired schema keeps $ref");
		},
	);
});

test("thinking-control warns on raw <think> and [THINK] tags leaking into content", async () => {
	for (const leakedContent of [
		"<think>I should just say OK.</think>\nOK",
		"[THINK]Checking answer[/THINK] OK",
	]) {
		await withMockServer(
			(_req, idx) => {
				if (idx === 0) return toolCallOkResponse();
				if (idx === 1) return textResponse("OK");
				if (idx === 2) return textResponse(leakedContent);
				if (idx === 3) return textResponse("1");
				return textResponse(
					"2",
					{},
					{ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 150 } } },
				);
			},
			async (url) => {
				const report = await runAgentReadinessProbe(baseInput(url));
				assert.equal(report.overall, "degraded");
				const thinking = report.checks.find((c) => c.name === "thinking-control")!;
				assert.equal(thinking.status, "warn");
				assert.match(thinking.hint ?? "", /Raw <think> leaked into content/);
				assert.match(thinking.hint ?? "", /--reasoning-parser/);
			},
		);
	}
});

test("thinking-control warns when message.reasoning is populated without reasoning_content", async () => {
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			if (idx === 1) return textResponse("OK");
			if (idx === 2) return textResponse("OK", { reasoning: "internal chain of thought" });
			if (idx === 3) return textResponse("1");
			return textResponse(
				"2",
				{},
				{ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 150 } } },
			);
		},
		async (url) => {
			const report = await runAgentReadinessProbe(baseInput(url));
			assert.equal(report.overall, "degraded");
			const thinking = report.checks.find((c) => c.name === "thinking-control")!;
			assert.equal(thinking.status, "warn");
			assert.equal(
				thinking.hint,
				"Server emitted 'reasoning' instead of 'reasoning_content'; check replay template compatibility.",
			);
		},
	);
});

test("thinking-control warns when off request still emits thinking despite offParams disabling it", async () => {
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			if (idx === 1) return textResponse("OK", { reasoning_content: "Still thinking anyway." });
			if (idx === 2) return textResponse("OK", { reasoning_content: "Thinking on." });
			if (idx === 3) return textResponse("1");
			return textResponse(
				"2",
				{},
				{ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 150 } } },
			);
		},
		async (url) => {
			const report = await runAgentReadinessProbe(baseInput(url));
			assert.equal(report.overall, "degraded");
			const thinking = report.checks.find((c) => c.name === "thinking-control")!;
			assert.equal(thinking.status, "warn");
			assert.match(thinking.summary, /despite off/i);
		},
	);
});

test("tool-calling warns when model answers with plain text instead of calling tool", async () => {
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return textResponse("The api service is healthy.");
			if (idx === 1) return textResponse("1");
			return textResponse(
				"2",
				{},
				{ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 140 } } },
			);
		},
		async (url) => {
			const report = await runAgentReadinessProbe(baseInput(url, { reasoning: false }));
			assert.equal(report.overall, "degraded");
			const toolCheck = report.checks.find((c) => c.name === "tool-calling")!;
			assert.equal(toolCheck.status, "warn");
			assert.match(toolCheck.hint ?? "", /--jinja/);
			assert.match(toolCheck.hint ?? "", /--tool-call-parser/);
		},
	);
});

test("tool-calling fails on malformed JSON tool call arguments", async () => {
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) {
				return {
					body: {
						choices: [
							{
								message: {
									role: "assistant",
									tool_calls: [
										{
											id: "call_bad",
											type: "function",
											function: { name: "get_status", arguments: "{not-valid-json" },
										},
									],
								},
							},
						],
					},
				};
			}
			if (idx === 1) return textResponse("1");
			return textResponse(
				"2",
				{},
				{ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 140 } } },
			);
		},
		async (url) => {
			const report = await runAgentReadinessProbe(baseInput(url, { reasoning: false }));
			assert.equal(report.overall, "failed");
			const toolCheck = report.checks.find((c) => c.name === "tool-calling")!;
			assert.equal(toolCheck.status, "fail");
			assert.match(toolCheck.summary, /malformed JSON/i);
		},
	);
});

test("HTTP 400 and 500 failures report fail and redact apiKey everywhere", async () => {
	const secret = "sk-live-secret-do-not-leak-42";
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) {
				return {
					status: 400,
					body: {
						error: {
							message: `JSON schema conversion failed for key ${secret}: $defs not in root`,
						},
					},
				};
			}
			return {
				status: 500,
				body: `Upstream failure using bearer ${secret}`,
			};
		},
		async (url) => {
			const report = await runAgentReadinessProbe(
				baseInput(url, { apiKey: secret, repairSchemas: false }),
			);

			assert.equal(report.overall, "failed");
			const toolCheck = report.checks.find((c) => c.name === "tool-calling")!;
			const thinkingCheck = report.checks.find((c) => c.name === "thinking-control")!;
			const kvCheck = report.checks.find((c) => c.name === "kv-cache")!;

			assert.equal(toolCheck.status, "fail");
			assert.match(toolCheck.summary, /HTTP 400/);
			assert.match(toolCheck.summary, /\[redacted\]/);
			assert.match(toolCheck.hint ?? "", /schema|HTTP 400/i);

			assert.equal(thinkingCheck.status, "fail");
			assert.match(thinkingCheck.summary, /HTTP 500/);
			assert.match(thinkingCheck.summary, /\[redacted\]/);

			assert.equal(kvCheck.status, "fail");
			assert.match(kvCheck.summary, /HTTP 500/);

			const serializedReport = JSON.stringify(report);
			assert.equal(serializedReport.includes(secret), false, "secret must never appear in report");
			const formatted = formatAgentReadinessLines(report).join("\n");
			assert.equal(formatted.includes(secret), false, "secret must never appear in formatted lines");
		},
	);
});

test("non-reasoning model skips thinking-control check and still reaches ready", async () => {
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			if (idx === 1) return textResponse("1");
			return textResponse(
				"2",
				{},
				{
					usage: { prompt_tokens: 200, completion_tokens: 4, prompt_cache_hit_tokens: 160 },
				},
			);
		},
		async (url, requests) => {
			const report = await runAgentReadinessProbe(
				baseInput(url, { reasoning: false, offParams: undefined, activeParams: undefined }),
			);
			assert.equal(report.overall, "ready");
			assert.equal(requests.length, 3, "only tool-calling + 2 kv-cache turns should run");
			const thinking = report.checks.find((c) => c.name === "thinking-control")!;
			assert.equal(thinking.status, "skipped");
			assert.equal(thinking.summary, "Model has no thinking controls");
			assert.equal(report.metrics.cachedTokens, 160);
			assert.equal(report.metrics.cacheHitPct, 80);
			assert.ok(report.metrics.decodeTps !== undefined && report.metrics.decodeTps > 0);
		},
	);
});

test("kv-cache reads timings.cache_n fallback and warns when cachedTokens is 0 or omitted", async () => {
	// timings.cache_n fallback
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			if (idx === 1) return textResponse("1");
			return textResponse(
				"2",
				{},
				{
					usage: { prompt_tokens: 200, completion_tokens: 5 },
					timings: { cache_n: 150, predicted_per_second: 85.4 },
				},
			);
		},
		async (url) => {
			const report = await runAgentReadinessProbe(baseInput(url, { reasoning: false }));
			assert.equal(report.overall, "ready");
			assert.equal(report.metrics.cachedTokens, 150);
			assert.equal(report.metrics.cacheHitPct, 75);
			const kv = report.checks.find((c) => c.name === "kv-cache")!;
			assert.equal(kv.status, "pass");
			assert.equal(kv.summary, "Cache hit 75% (150/200 tok) · 85 tok/s");
		},
	);

	// 0 cached tokens -> warn
	await withMockServer(
		(_req, idx) => {
			if (idx === 0) return toolCallOkResponse();
			if (idx === 1) return textResponse("1");
			return textResponse(
				"2",
				{},
				{
					usage: { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 0 } },
				},
			);
		},
		async (url) => {
			const report = await runAgentReadinessProbe(
				baseInput(url, { reasoning: false, serverType: "vLLM" }),
			);
			assert.equal(report.overall, "degraded");
			const kv = report.checks.find((c) => c.name === "kv-cache")!;
			assert.equal(kv.status, "warn");
			assert.equal(kv.summary, "No cached tokens reported on turn 2");
			assert.match(kv.hint ?? "", /--enable-prefix-caching/);
		},
	);
});

test("formatAgentReadinessLines renders header, check badges, hints, and metrics", () => {
	const report: AgentReadinessReport = {
		providerName: "mac-m3",
		modelId: "qwen3.8-27b",
		serverType: "oMLX",
		overall: "degraded",
		checks: [
			{
				name: "tool-calling",
				status: "pass",
				summary: "Tool call 'get_status' succeeded (schema repaired)",
				latencyMs: 120,
			},
			{
				name: "thinking-control",
				status: "warn",
				summary: "Raw <think> tags leaked into message content",
				hint: "Raw <think> leaked into content — check reasoning parser / chat template configuration on oMLX.",
				latencyMs: 210,
			},
			{
				name: "kv-cache",
				status: "pass",
				summary: "Cache hit 78% (142/182 tok) · 140 tok/s",
				latencyMs: 310,
			},
		],
		metrics: {
			ttftMs: 42,
			cachedTokens: 142,
			promptTokens: 182,
			cacheHitPct: 78,
			prefillTps: 950,
			decodeTps: 140,
		},
		totalDurationMs: 640,
	};

	const lines = formatAgentReadinessLines(report);
	assert.equal(lines[0], "Agent Readiness: mac-m3/qwen3.8-27b (oMLX) — DEGRADED (640 ms)");
	assert.equal(
		lines[1],
		"- [PASS] tool-calling: Tool call 'get_status' succeeded (schema repaired) (120 ms)",
	);
	assert.equal(
		lines[2],
		"- [WARN] thinking-control: Raw <think> tags leaked into message content (210 ms)",
	);
	assert.match(lines[3], /^  Hint: Raw <think> leaked into content/);
	assert.equal(lines[4], "- [PASS] kv-cache: Cache hit 78% (142/182 tok) · 140 tok/s (310 ms)");
	assert.equal(
		lines[5],
		"Metrics: cache 78% (142/182 tok) · TTFT 42 ms · prefill 950 tok/s · decode 140 tok/s",
	);
});
