/**
 * Tests for provider detection + native-endpoint enrichment (providers.ts).
 * Runs a local HTTP fixture server per test — no network access needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	detectServerType,
	enrichModels,
	extractModelConfig,
	fetchModels,
} from "../extensions/providers.ts";

// ---------------------------------------------------------------------------
// Fixture server
// ---------------------------------------------------------------------------

type Route = unknown | ((req: IncomingMessage) => unknown);

async function jsonServer(routes: Record<string, Route>): Promise<{ url: string; close: () => Promise<void> }> {
	const server: Server = createServer((req, res) => {
		const route = routes[req.url ?? ""];
		if (route === undefined) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "not found" }));
			return;
		}
		const body = typeof route === "function" ? route(req) : route;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(body ?? null));
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				url: `http://127.0.0.1:${port}`,
				close: () => new Promise<void>((r) => server.close(() => r())),
			});
		});
	});
}

// ---------------------------------------------------------------------------
// detectServerType
// ---------------------------------------------------------------------------

test("detects servers from headers first", () => {
	const headers: [string, Record<string, string>, string][] = [
		["llama.cpp", { server: "llama.cpp/b9999" }, "llama.cpp"],
		["Ollama", { server: "Ollama v0.13.0" }, "Ollama"],
		["vLLM", { server: "vllm/0.10.0" }, "vLLM"],
		["SGLang", { server: "sglang/0.4.0" }, "SGLang"],
		["LM Studio", { server: "LM-Studio/0.3.20" }, "LM Studio"],
		["oMLX (powered-by)", { "x-powered-by": "omlx" }, "oMLX"],
	];
	for (const [label, map, expected] of headers) {
		assert.equal(detectServerType(new Headers(map), []), expected, label);
	}
});

test("detects oMLX, Basalt, llama.cpp and llama-swap from owned_by and body fingerprints", () => {
	assert.equal(detectServerType(new Headers({}), [{ id: "m", owned_by: "omlx" }]), "oMLX");
	assert.equal(detectServerType(new Headers({}), [{ id: "m", owned_by: "basalt" }]), "Basalt");
	assert.equal(detectServerType(new Headers({ server: "basalt/0.8.0" }), []), "Basalt");
	assert.equal(detectServerType(new Headers({}), [{ id: "m", basalt: { gpus: 1 } }]), "Basalt");
	assert.equal(detectServerType(new Headers({}), [{ id: "m.gguf", owned_by: "llamacpp" }]), "llama.cpp");
	assert.equal(detectServerType(new Headers({}), [{ id: "m", owned_by: "llama-swap" }]), "llama-swap");
	assert.equal(detectServerType(new Headers({}), [{ id: "m", meta: { llamaswap: { type: "model" } } }]), "llama-swap");
});

test("detects MTPLX from the capability field on /v1/models entries", () => {
	assert.equal(
		detectServerType(new Headers({}), [{ id: "qwen3.8-27b", capability: "chat" }]),
		"MTPLX",
	);
});

test("Ollama name:tag ids still detect after the MTPLX check", () => {
	assert.equal(detectServerType(new Headers({}), [{ id: "llama3.2:8b" }]), "Ollama");
});

test("unknown servers stay generic", () => {
	assert.equal(detectServerType(new Headers({}), [{ id: "some-model" }]), "OpenAI-compatible");
});

// ---------------------------------------------------------------------------
// enrichModels — llama.cpp /props
// ---------------------------------------------------------------------------

test("llama.cpp: /props supplies runtime context and the VLM flag", async () => {
	const { url, close } = await jsonServer({
		"/props": {
			default_generation_settings: { n_ctx: 32768, params: { temperature: 0.8 } },
			modalities: { vision: true },
		},
	});
	const models = [{ id: "/models/gemma-3-4b.gguf" }];
	await enrichModels(url, undefined, "llama.cpp", models);
	const cfg = extractModelConfig(models[0]);
	assert.equal(cfg.contextWindow, 32768);
	assert.deepEqual(cfg.input, ["text", "image"]);
	assert.equal(cfg.vision, true);
	await close();
});

test("llama.cpp: one model with vision false gets text input only and the chat template", async () => {
	const { url, close } = await jsonServer({
		"/props": {
			default_generation_settings: { n_ctx: 8192 },
			modalities: { vision: false },
			chat_template: "{% if enable_thinking %}{% endif %}",
		},
	});
	const models = [{ id: "qwen3-8b" }];
	await enrichModels(url, undefined, "llama.cpp", models);
	const cfg = extractModelConfig(models[0]);
	assert.equal(cfg.contextWindow, 8192);
	assert.equal(cfg.vision, false);
	assert.deepEqual(cfg.input, ["text"]);
	assert.deepEqual(cfg.thinking, { chatTemplate: "{% if enable_thinking %}{% endif %}" });
	await close();
});

test("llama.cpp: a router answer is applied to no model", async () => {
	const { url, close } = await jsonServer({
		"/props": { role: "router", default_generation_settings: { n_ctx: 4096 }, modalities: { vision: true } },
	});
	const single = [{ id: "only-model" }];
	await enrichModels(url, undefined, "llama.cpp", single);
	assert.equal((single[0] as Record<string, unknown>)["__md"], undefined);
	const many = [{ id: "a" }, { id: "b" }];
	await enrichModels(url, undefined, "llama.cpp", many);
	for (const m of many) assert.equal((m as Record<string, unknown>)["__md"], undefined);
	await close();
});

test("llama.cpp: /props is applied only to the model that it is for", async () => {
	const props = {
		default_generation_settings: { n_ctx: 16384 },
		modalities: { vision: true },
		chat_template: "{{ messages }}",
	};
	for (const [label, extra, id] of [
		["model_alias", { model_alias: "gemma4-e4b" }, "gemma4-e4b"],
		["file name of model_path", { model_path: "/models/gemma-4-e4b-Q4.gguf" }, "gemma-4-e4b-Q4.gguf"],
		["file name with no .gguf", { model_path: "/models/gemma-4-e4b-Q4.gguf" }, "gemma-4-e4b-Q4"],
	] as const) {
		const { url, close } = await jsonServer({ "/props": { ...props, ...extra } });
		const models = [{ id: "other-model" }, { id }];
		await enrichModels(url, undefined, "llama.cpp", models);
		const other = extractModelConfig(models[0]);
		assert.equal(other.contextWindow, null, label);
		assert.equal(other.vision, null, label);
		assert.equal(other.thinking, null, label);
		const target = extractModelConfig(models[1]);
		assert.equal(target.contextWindow, 16384, label);
		assert.equal(target.vision, true, label);
		assert.equal(target.thinking?.chatTemplate, "{{ messages }}", label);
		await close();
	}
});

test("llama.cpp: /props that matches no model of two is applied to no model", async () => {
	const { url, close } = await jsonServer({
		"/props": { model_alias: "c", default_generation_settings: { n_ctx: 4096 }, modalities: { vision: true } },
	});
	const models = [{ id: "a" }, { id: "b" }];
	await enrichModels(url, undefined, "llama.cpp", models);
	for (const m of models) assert.equal(extractModelConfig(m).contextWindow, null);
	await close();
});

test("llama.cpp: a missing /props leaves the catalogue untouched", async () => {
	const { url, close } = await jsonServer({});
	const models = [{ id: "/models/gemma.gguf" }];
	await enrichModels(url, undefined, "llama.cpp", models);
	assert.equal(extractModelConfig(models[0]).contextWindow, null);
	await close();
});

test("llama.cpp: a zero n_ctx (still loading) is ignored", async () => {
	const { url, close } = await jsonServer({
		"/props": { default_generation_settings: { n_ctx: 0 }, modalities: { vision: false } },
	});
	const models = [{ id: "m" }];
	await enrichModels(url, undefined, "llama.cpp", models);
	assert.equal(extractModelConfig(models[0]).contextWindow, null);
	await close();
});

// ---------------------------------------------------------------------------
// enrichModels — oMLX /v1/models/status
// ---------------------------------------------------------------------------

test("oMLX: status supplies effective context, max tokens, load state, thinking", async () => {
	const { url, close } = await jsonServer({
		"/v1/models/status": {
			models: [
				{
					id: "/data/models/Qwen3.8-27B",
					model_alias: "qwen27",
					max_context_window: 262144,
					max_tokens: 16384,
					loaded: true,
					thinking_default: true,
				},
				{ id: "/data/models/other", max_context_window: 4096, max_tokens: 512, loaded: false },
			],
		},
	});
	const models = [{ id: "qwen27" }, { id: "/data/models/other" }];
	await enrichModels(url, undefined, "oMLX", models);

	const aliased = extractModelConfig(models[0]);
	assert.equal(aliased.contextWindow, 262144);
	assert.equal(aliased.maxTokens, 16384);
	assert.equal(aliased.loaded, true);
	assert.equal(aliased.reasoning, true);

	const other = extractModelConfig(models[1]);
	assert.equal(other.contextWindow, 4096);
	assert.equal(other.maxTokens, 512);
	assert.notEqual(other.loaded, true);
	assert.equal(other.reasoning, null);
	await close();
});

test("oMLX: status supplies the model type, the vision fact and the thinking fields", async () => {
	const { url, close } = await jsonServer({
		"/v1/models/status": {
			models: [
				{
					id: "Huihui-Qwen3.8-27B-abliterated-mlx-4Bit",
					model_alias: "Qwen3.8-27B",
					engine_type: "vlm",
					model_type: "vlm",
					thinking_default: true,
					preserve_thinking_default: true,
					reasoning_efforts: ["low", "medium", "xhigh"],
				},
				{
					id: "gemma-4-e4b",
					model_type: "vlm",
					thinking_default: false,
					preserve_thinking_default: true,
					reasoning_efforts: null,
				},
				{
					id: "Inkling-2-Mini",
					model_type: "vlm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: [],
				},
				{ id: "text-only", engine_type: "batched", model_type: "llm", thinking_default: null },
				{
					id: "non-thinking",
					engine_type: "batched",
					model_type: "llm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: null,
					reasoning_levels: [],
				},
				{ id: "Qwen3-ASR", engine_type: "audio_stt", model_type: "audio_stt" },
				{ id: "engine-only", engine_type: "embedding" },
			],
		},
	});
	try {
		const models = [
			{ id: "Qwen3.8-27B" },
			{ id: "gemma-4-e4b" },
			{ id: "Inkling-2-Mini" },
			{ id: "text-only" },
			{ id: "non-thinking" },
			{ id: "Qwen3-ASR" },
			{ id: "engine-only" },
		];
		await enrichModels(url, undefined, "oMLX", models);
		const [qwen, gemma, inkling, textOnly, nonThinking, asr, engineOnly] = models.map(extractModelConfig);

		// The alias of /v1/models gets the status entry of the real name.
		assert.equal(qwen.modelType, "vlm");
		assert.equal(qwen.vision, true);
		assert.deepEqual(qwen.input, ["text", "image"]);
		assert.equal(qwen.reasoning, true);
		assert.deepEqual(qwen.thinking, {
			thinkingDefault: true,
			preserveThinkingDefault: true,
			reasoningEfforts: ["low", "medium", "xhigh"],
		});

		assert.deepEqual(gemma.thinking, { thinkingDefault: false, preserveThinkingDefault: true, reasoningEfforts: null });
		assert.equal(gemma.reasoning, null);

		// null and [] stay as they are: they have a meaning.
		assert.deepEqual(inkling.thinking, { thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: [] });

		// All-null template fields without reasoning_levels produce no report so family fallbacks are not suppressed.
		assert.equal(textOnly.modelType, "llm");
		assert.equal(textOnly.vision, false);
		assert.deepEqual(textOnly.input, ["text"]);
		assert.equal(textOnly.thinking, null);

		// Explicit empty reasoning_levels: [] reports no thinking control.
		assert.deepEqual(nonThinking.thinking, {
			thinkingDefault: null,
			preserveThinkingDefault: null,
			reasoningEfforts: null,
		});

		// An entry with no thinking field gives no thinking report.
		assert.equal(asr.modelType, "audio_stt");
		assert.equal(asr.vision, null);
		assert.equal(asr.thinking, null);
		assert.equal(engineOnly.modelType, "embedding");
	} finally {
		await close();
	}
});

test("oMLX: reasoning_levels populates thinking controls when template probes are all null", async () => {
	const { url, close } = await jsonServer({
		"/v1/models/status": {
			models: [
				{
					id: "qwen4-35b-a3b",
					model_type: "vlm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: null,
					reasoning_levels: ["off", "low", "high", "xhigh"],
				},
				{
					id: "efforts-only",
					model_type: "vlm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: null,
					reasoning_levels: ["low", "high", "max"],
				},
				{
					id: "toggle-only",
					model_type: "llm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: null,
					reasoning_levels: ["off", "on"],
				},
				{
					id: "none-effort",
					model_type: "llm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: null,
					reasoning_levels: ["none", "low", "high"],
				},
				{
					id: "all-null-explicit",
					model_type: "vlm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: null,
					reasoning_levels: null,
				},
				{
					id: "only-off",
					model_type: "llm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: null,
					reasoning_levels: ["off"],
				},
				{
					id: "template-wins",
					model_type: "vlm",
					thinking_default: false,
					preserve_thinking_default: true,
					reasoning_efforts: ["low"],
					reasoning_levels: ["off", "low", "medium", "xhigh"],
				},
				{
					id: "empty-efforts-wins",
					model_type: "vlm",
					thinking_default: null,
					preserve_thinking_default: null,
					reasoning_efforts: [],
					reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
				},
			],
		},
	});
	try {
		const models = [
			{ id: "qwen4-35b-a3b" },
			{ id: "efforts-only" },
			{ id: "toggle-only" },
			{ id: "none-effort" },
			{ id: "all-null-explicit" },
			{ id: "only-off" },
			{ id: "template-wins" },
			{ id: "empty-efforts-wins" },
		];
		await enrichModels(url, undefined, "oMLX", models);
		const [qwen4, effortsOnly, toggleOnly, noneEffort, allNull, onlyOff, templateWins, emptyEffortsWins] =
			models.map(extractModelConfig);

		assert.equal(qwen4.reasoning, true);
		assert.equal(qwen4.vision, true);
		assert.deepEqual(qwen4.thinking, {
			thinkingDefault: true,
			preserveThinkingDefault: undefined,
			reasoningEfforts: ["low", "high", "xhigh"],
		});

		assert.deepEqual(effortsOnly.thinking, {
			thinkingDefault: null,
			preserveThinkingDefault: undefined,
			reasoningEfforts: ["low", "high", "max"],
		});

		assert.deepEqual(toggleOnly.thinking, {
			thinkingDefault: true,
			preserveThinkingDefault: undefined,
			reasoningEfforts: null,
		});

		assert.deepEqual(noneEffort.thinking, {
			thinkingDefault: null,
			preserveThinkingDefault: undefined,
			reasoningEfforts: ["none", "low", "high"],
		});

		assert.equal(allNull.thinking, null);

		assert.deepEqual(onlyOff.thinking, {
			thinkingDefault: null,
			preserveThinkingDefault: null,
			reasoningEfforts: null,
		});

		assert.deepEqual(templateWins.thinking, {
			thinkingDefault: false,
			preserveThinkingDefault: true,
			reasoningEfforts: ["low"],
		});

		assert.deepEqual(emptyEffortsWins.thinking, {
			thinkingDefault: null,
			preserveThinkingDefault: null,
			reasoningEfforts: [],
		});
	} finally {
		await close();
	}
});

test("oMLX: model_type on a /v1/models entry gives the model type and vision with no enrichment", () => {
	const vlm = extractModelConfig({ id: "Qwen3.8-27B", model_type: "vlm" });
	assert.equal(vlm.modelType, "vlm");
	assert.equal(vlm.vision, true);
	assert.deepEqual(vlm.input, ["text", "image"]);
	const llm = extractModelConfig({ id: "text-only", model_type: "llm" });
	assert.equal(llm.vision, false);
	assert.deepEqual(llm.input, ["text"]);
	const stt = extractModelConfig({ id: "Qwen3-ASR", model_type: "audio_stt" });
	assert.equal(stt.modelType, "audio_stt");
	assert.equal(stt.vision, null);
});

test("vision is a server fact: positive signs give true, no sign gives null", () => {
	assert.equal(extractModelConfig({ id: "m" }).vision, null);
	assert.equal(extractModelConfig({ id: "m" }).modelType, null);
	assert.equal(extractModelConfig({ id: "m" }).thinking, null);
	assert.equal(extractModelConfig({ id: "m", status: { args: ["--mmproj", "p.gguf"] } }).vision, true);
	assert.equal(extractModelConfig({ id: "m", capabilities: ["vision"] }).vision, true);
	assert.equal(extractModelConfig({ id: "m", architecture: { input_modalities: ["text", "image"] } }).vision, true);
	assert.equal(extractModelConfig({ id: "m", architecture: { input_modalities: ["text"] } }).vision, false);
	// A positive sign wins over `model_type: llm`.
	assert.equal(extractModelConfig({ id: "m", model_type: "llm", capabilities: ["vision"] }).vision, true);
});

test("oMLX: /v1/models values still win over enrichment", async () => {
	const { url, close } = await jsonServer({
		"/v1/models/status": {
			models: [{ id: "m", max_context_window: 262144, max_tokens: 8192 }],
		},
	});
	const models = [{ id: "m", max_model_len: 999 }];
	await enrichModels(url, undefined, "oMLX", models);
	assert.equal(extractModelConfig(models[0]).contextWindow, 999);
	assert.equal(extractModelConfig(models[0]).maxTokens, 8192);
	await close();
});

test("oMLX: the API key header is forwarded to the native endpoint", async () => {
	const { url, close } = await jsonServer({
		"/v1/models/status": (req: IncomingMessage) =>
			req.headers.authorization === "Bearer sekret"
				? { models: [{ id: "m", max_context_window: 4096 }] }
				: { models: [] },
	});
	const models = [{ id: "m" }];
	await enrichModels(url, "sekret", "oMLX", models);
	assert.equal(extractModelConfig(models[0]).contextWindow, 4096);
	await close();
});

// ---------------------------------------------------------------------------
// enrichModels — Ollama /api/tags + /api/ps
// (tests/engines.test.ts has the tests with the real answers of Ollama and LM Studio)
// ---------------------------------------------------------------------------

test("Ollama: /api/ps gives the registered context; the model card gives only the maximum", async () => {
	const { url, close } = await jsonServer({
		"/api/tags": {
			models: [
				{ name: "llama3.2:8b", capabilities: ["completion"], details: { family: "llama", context_length: 131072 } },
				{ name: "qwen3:8b", capabilities: ["completion"], details: { family: "qwen3", context_length: 40960 } },
			],
		},
		"/api/ps": { models: [{ name: "llama3.2:8b", context_length: 4096 }] },
	});
	try {
		const models = [{ id: "llama3.2:8b" }, { id: "qwen3:8b" }];
		await enrichModels(url, undefined, "Ollama", models);

		const loaded = extractModelConfig(models[0]);
		assert.equal(loaded.contextWindow, 4096);
		assert.equal(loaded.maxContextWindow, 131072);
		assert.equal(loaded.loaded, true);

		// Not loaded: the value of the loaded model, never the maximum of the card.
		const idle = extractModelConfig(models[1]);
		assert.equal(idle.contextWindow, 4096);
		assert.equal(idle.contextWindowFrom, "other-model");
		assert.equal(idle.maxContextWindow, 40960);
		assert.notEqual(idle.loaded, true);
	} finally {
		await close();
	}
});

// ---------------------------------------------------------------------------
// enrichModels — resilience
// ---------------------------------------------------------------------------

test("enrichment never throws on connection refusal", async () => {
	const models = [{ id: "m" }];
	await enrichModels("http://127.0.0.1:1", undefined, "oMLX", models);
	assert.equal(extractModelConfig(models[0]).contextWindow, null);
});

test("unknown server types skip enrichment entirely", async () => {
	const models = [{ id: "m" }];
	await enrichModels("http://127.0.0.1:1", undefined, "MTPLX", models);
	assert.equal((models[0] as Record<string, unknown>)["__md"], undefined);
});

// ---------------------------------------------------------------------------
// fetchModels — end-to-end probe (catalogue + enrichment)
// ---------------------------------------------------------------------------

test("fetchModels: Ollama-style server gets tags enrichment end-to-end", async () => {
	const { url, close } = await jsonServer({
		"/v1/models": {
			object: "list",
			data: [{ id: "llama3.2:8b", object: "model", created: 1, owned_by: "library" }],
		},
		"/api/tags": { models: [{ name: "llama3.2:8b", capabilities: ["completion"], details: { context_length: 131072 } }] },
		"/api/ps": { models: [] },
	});
	try {
		const { models, serverType, enrichment } = await fetchModels(url);
		assert.equal(serverType, "Ollama");
		assert.equal(enrichment, "ok");
		// No model is loaded: the context is unknown. The maximum of the card is not the context.
		assert.equal(extractModelConfig(models[0]).contextWindow, null);
		assert.equal(extractModelConfig(models[0]).maxContextWindow, 131072);
	} finally {
		await close();
	}
});

test("fetchModels: a 404 on the native endpoint never fails the scan", async () => {
	const { url, close } = await jsonServer({
		"/v1/models": {
			object: "list",
			data: [{ id: "llama3.2:8b", object: "model", created: 1, owned_by: "library" }],
		},
		// no /api/tags, no /api/ps
	});
	const { models, serverType } = await fetchModels(url);
	assert.equal(serverType, "Ollama");
	assert.equal(extractModelConfig(models[0]).contextWindow, null);
	await close();
});

test("Basalt: /props enriches runtime context, vision and preserve_reasoning capability", async () => {
	const { url, close } = await jsonServer({
		"/v1/models": {
			object: "list",
			data: [
				{
					id: "qwen4-35b",
					owned_by: "basalt",
					status: { value: "loaded" },
					reasoning: { supported_efforts: ["max", "high", "low", "none"], default_effort: "high" },
					basalt: { gpus: 1, kv: "int8" },
				},
			],
		},
		"/props": {
			default_generation_settings: { n_ctx: 1000000 },
			model_alias: "qwen4-35b",
			chat_template: "qwen4 encoder (serve/models/qwen4_encoding.py)",
			modalities: { vision: true, video: true },
			chat_template_caps: { supports_reasoning_effort: true, supports_preserve_reasoning: true },
			build_info: "basalt 0.8.0",
			basalt: { version: "0.8.0" },
		},
	});
	try {
		const { models, serverType, enrichment } = await fetchModels(url);
		assert.equal(serverType, "Basalt");
		assert.equal(enrichment, "ok");
		const cfg = extractModelConfig(models[0]);
		assert.equal(cfg.contextWindow, 1000000);
		assert.equal(cfg.vision, true);
		assert.deepEqual(cfg.input, ["text", "image"]);
		assert.equal(cfg.loaded, true);
		assert.equal(cfg.reasoning, true);
		assert.deepEqual(cfg.thinking, {
			thinkingDefault: true,
			preserveThinkingDefault: true,
			reasoningEfforts: ["max", "high", "low"],
		});
	} finally {
		await close();
	}
});

test("Basalt: reasoning object with only none reports reasoning false", () => {
	const cfg = extractModelConfig({
		id: "plain-model",
		owned_by: "basalt",
		reasoning: { supported_efforts: ["none"], default_effort: null },
	});
	assert.equal(cfg.reasoning, false);
});

test("llama.cpp b13432: runtime --ctx-size, preset ctx-size, meta.n_ctx and /props beat training context_length", async () => {
	// Direct router entry: context_length = n_ctx_train (1M), --ctx-size = 204800.
	const inkling = extractModelConfig({
		id: "inkling-2-mini",
		owned_by: "llamacpp",
		context_length: 1048576,
		status: { value: "loaded", args: ["--ctx-size", "204800"] },
	});
	assert.equal(inkling.contextWindow, 204800);

	// Preset string ctx-size beats context_length.
	const presetOnly = extractModelConfig({
		id: "qwen3.8-27b",
		owned_by: "llamacpp",
		context_length: 262144,
		status: { value: "unloaded", preset: "ctx-size = 204800\ntemp = 1.0" },
	});
	assert.equal(presetOnly.contextWindow, 204800);

	// meta.n_ctx beats context_length.
	const metaOnly = extractModelConfig({
		id: "qwen3.8-27b",
		owned_by: "llamacpp",
		context_length: 262144,
		meta: { n_ctx: 131072 },
	});
	assert.equal(metaOnly.contextWindow, 131072);

	// --ctx-size 0 means "use training context" and must fall through to context_length.
	const zeroCtx = extractModelConfig({
		id: "gemma4-26b",
		owned_by: "llamacpp",
		context_length: 262144,
		status: { value: "loaded", args: ["--ctx-size", "0"] },
	});
	assert.equal(zeroCtx.contextWindow, 262144);

	// Single-model /props n_ctx also beats context_length (even without owned_by).
	const { url, close } = await jsonServer({
		"/props": {
			default_generation_settings: { n_ctx: 65536 },
			modalities: { vision: true },
		},
	});
	try {
		const models = [{ id: "qwen3.8-27b", context_length: 262144 }];
		await enrichModels(url, undefined, "llama.cpp", models);
		assert.equal(extractModelConfig(models[0]).contextWindow, 65536);
	} finally {
		await close();
	}
});

test("llama.cpp router: probes GET /models to list unloaded models and enrich status.args", async () => {
	const seen: string[] = [];
	const { url, close } = await jsonServer({
		"/props": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return { role: "router" };
		},
		"/models": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return {
				object: "list",
				data: [
					{
						id: "qwen3.8-27b",
						owned_by: "llamacpp",
						context_length: 262144,
						status: { value: "loaded", args: ["llama-server", "--ctx-size=204800", "--mmproj", "mmproj.gguf"] },
					},
					{
						id: "gemma4-26b",
						path: "/models/gemma4-26b.gguf",
						status: { value: "unloaded", args: ["llama-server", "-c", "131072", "--reasoning-budget", "0"] },
						architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
					},
					{
						id: "inkling-2-mini",
						owned_by: "llamacpp",
						status: { value: "unloaded", preset: "ctx-size = 65536\nn-predict = 8192" },
					},
				],
			};
		},
	});
	try {
		// /v1/models returned only the loaded model without status details.
		const models: Record<string, unknown>[] = [{ id: "qwen3.8-27b", owned_by: "llamacpp", context_length: 262144 }];
		const result = await enrichModels(url, undefined, "llama.cpp", models);
		assert.equal(result, "ok");
		assert.deepEqual(seen, ["/props", "/models"]);
		assert.deepEqual(
			models.map((m) => m.id),
			["qwen3.8-27b", "gemma4-26b", "inkling-2-mini"],
		);

		const qwen = extractModelConfig(models[0]);
		assert.equal(qwen.contextWindow, 204800);
		assert.equal(qwen.vision, true);
		assert.equal(qwen.loaded, true);
		assert.equal(qwen.serverType, "llama.cpp");

		const gemma = extractModelConfig(models[1]);
		assert.equal(gemma.contextWindow, 131072);
		assert.equal(gemma.vision, true);
		assert.equal(gemma.loaded, false);
		assert.equal(gemma.reasoning, false);
		assert.equal(gemma.source, "server args");
		assert.equal(gemma.serverType, "llama.cpp");

		const inkling = extractModelConfig(models[2]);
		assert.equal(inkling.contextWindow, 65536);
		assert.equal(inkling.maxTokens, 8192);
		assert.equal(inkling.loaded, false);
		assert.equal(inkling.serverType, "llama.cpp");
	} finally {
		await close();
	}
});

test("llama.cpp router: fetchModels populates unloaded models even when /v1/models is empty", async () => {
	const server = createServer((req, res) => {
		const headers: Record<string, string> = { "Content-Type": "application/json", Server: "llama.cpp" };
		if (req.url === "/v1/models") {
			res.writeHead(200, headers);
			res.end(JSON.stringify({ object: "list", data: [] }));
			return;
		}
		if (req.url === "/props") {
			res.writeHead(200, headers);
			res.end(JSON.stringify({ role: "router" }));
			return;
		}
		if (req.url === "/models") {
			res.writeHead(200, headers);
			res.end(
				JSON.stringify({
					object: "list",
					data: [
						{
							id: "gemma4-e4b",
							status: { value: "unloaded", args: ["llama-server", "--ctx-size", "32768"] },
						},
					],
				}),
			);
			return;
		}
		res.writeHead(404, headers);
		res.end(JSON.stringify({ error: "not found" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		const scan = await fetchModels(`http://127.0.0.1:${port}`);
		assert.equal(scan.serverType, "llama.cpp");
		assert.equal(scan.enrichment, "ok");
		assert.equal(scan.models.length, 1);
		const cfg = extractModelConfig(scan.models[0]);
		assert.equal(cfg.id, "gemma4-e4b");
		assert.equal(cfg.contextWindow, 32768);
		assert.equal(cfg.loaded, false);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("llama.cpp single-model server: does NOT probe GET /models", async () => {
	const seen: string[] = [];
	const { url, close } = await jsonServer({
		"/props": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return { default_generation_settings: { n_ctx: 16384 }, modalities: { vision: false } };
		},
		"/models": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return { data: [] };
		},
	});
	try {
		const models = [{ id: "single-model" }];
		const result = await enrichModels(url, undefined, "llama.cpp", models);
		assert.equal(result, "ok");
		assert.deepEqual(seen, ["/props"]);
	} finally {
		await close();
	}
});

// ---------------------------------------------------------------------------
// Passive cache metadata enrichment (zero extra requests)
// ---------------------------------------------------------------------------

test("oMLX passive cache enrichment: extracts external_engine and pinned from /v1/models/status", async () => {
	const seen: string[] = [];
	const { url, close } = await jsonServer({
		"/v1/models/status": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return {
				models: [
					{
						id: "Qwen4-35B-A3B-UD-Q8_K_XL",
						model_alias: "main",
						max_context_window: 262144,
						loaded: true,
						external_engine: "splash",
						pinned: true,
					},
					{
						id: "Qwen3.8-27B",
						max_context_window: 131072,
						loaded: false,
						external_engine: null,
						pinned: false,
					},
				],
			};
		},
	});
	try {
		const models = [{ id: "main" }, { id: "Qwen3.8-27B" }];
		const res = await enrichModels(url, undefined, "oMLX", models);
		assert.equal(res, "ok");
		assert.deepEqual(seen, ["/v1/models/status"]);

		const splash = extractModelConfig(models[0]);
		assert.deepEqual(splash.cache, { externalEngine: "splash", pinned: true });

		const nativeMlx = extractModelConfig(models[1]);
		assert.deepEqual(nativeMlx.cache, { externalEngine: null, pinned: false });
	} finally {
		await close();
	}
});

test("Basalt passive cache enrichment: extracts kvFormat, kvSupported, totalSlots, engineVersion", async () => {
	const seen: string[] = [];
	const { url, close } = await jsonServer({
		"/v1/models": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return {
				object: "list",
				data: [
					{
						id: "qwen4-35b",
						owned_by: "basalt",
						status: { value: "loaded" },
						kv: { supported: ["fp16", "int8", "nvfp4"] },
						basalt: { gpus: 1, kv: "int8" },
					},
				],
			};
		},
		"/props": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return {
				default_generation_settings: { n_ctx: 1000000 },
				model_alias: "qwen4-35b",
				total_slots: 1,
				basalt: { version: "0.8.0" },
			};
		},
	});
	try {
		const scan = await fetchModels(url);
		assert.deepEqual(seen, ["/v1/models", "/props"]);
		const cfg = extractModelConfig(scan.models[0]);
		assert.deepEqual(cfg.cache, {
			kvFormat: "int8",
			kvSupported: ["fp16", "int8", "nvfp4"],
			totalSlots: 1,
			engineVersion: "0.8.0",
		});
	} finally {
		await close();
	}
});

test("llama.cpp single-model /props passive cache enrichment: extracts totalSlots, endpointSlots, isSleeping", async () => {
	const seen: string[] = [];
	const { url, close } = await jsonServer({
		"/props": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return {
				default_generation_settings: { n_ctx: 65536 },
				modalities: { vision: false },
				total_slots: 2,
				endpoint_slots: true,
				is_sleeping: false,
			};
		},
	});
	try {
		const models = [{ id: "qwen3.8-27b" }];
		const result = await enrichModels(url, undefined, "llama.cpp", models);
		assert.equal(result, "ok");
		assert.deepEqual(seen, ["/props"]);
		assert.deepEqual(extractModelConfig(models[0]).cache, {
			totalSlots: 2,
			endpointSlots: true,
			isSleeping: false,
		});
	} finally {
		await close();
	}
});

test("llama.cpp router /models passive cache enrichment: parses status.args and status.preset flags", async () => {
	const seen: string[] = [];
	const { url, close } = await jsonServer({
		"/props": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return { role: "router", endpoint_slots: true };
		},
		"/models": (req: IncomingMessage) => {
			seen.push(req.url ?? "");
			return {
				object: "list",
				data: [
					{
						id: "args-model",
						owned_by: "llamacpp",
						status: {
							value: "loaded",
							args: [
								"llama-server",
								"-np",
								"3",
								"--cache-ram",
								"32768",
								"--cache-disk",
								"/nvme/llama-cache",
								"--swa-full",
								"--no-context-shift",
								"--sleep-idle-seconds",
								"-1",
							],
						},
					},
					{
						id: "preset-model",
						owned_by: "llamacpp",
						status: {
							value: "sleeping",
							preset: [
								"ctx-size = 204800",
								"parallel = 1",
								"cache-ram = 0",
								"cache-disk = false",
								"swa-full = false",
								"context-shift = false",
								"sleep-idle-seconds = 300",
							].join("\n"),
						},
					},
					{
						id: "bool-disk-model",
						owned_by: "llamacpp",
						status: {
							value: "unloaded",
							args: ["llama-server", "--parallel=2", "-cram=8192", "--cache-disk", "--no-swa-full", "--context-shift"],
						},
					},
				],
			};
		},
	});
	try {
		const models: Record<string, unknown>[] = [];
		const result = await enrichModels(url, undefined, "llama.cpp", models);
		assert.equal(result, "ok");
		assert.deepEqual(seen, ["/props", "/models"]);

		const byId = new Map(models.map((m) => [String(m.id), extractModelConfig(m)]));
		assert.deepEqual(byId.get("args-model")?.cache, {
			routerMode: true,
			endpointSlots: true,
			parallel: 3,
			cacheRam: 32768,
			cacheDisk: "/nvme/llama-cache",
			swaFull: true,
			noContextShift: true,
			sleepIdleSeconds: -1,
		});
		assert.deepEqual(byId.get("preset-model")?.cache, {
			routerMode: true,
			endpointSlots: true,
			isSleeping: true,
			parallel: 1,
			cacheRam: 0,
			cacheDisk: false,
			swaFull: false,
			noContextShift: true,
			sleepIdleSeconds: 300,
		});
		assert.deepEqual(byId.get("bool-disk-model")?.cache, {
			routerMode: true,
			endpointSlots: true,
			parallel: 2,
			cacheRam: 8192,
			cacheDisk: true,
			swaFull: false,
			noContextShift: false,
		});
	} finally {
		await close();
	}
});

// ---------------------------------------------------------------------------
// Splash standalone enrichment (/v1/models + GET /status)
// ---------------------------------------------------------------------------

test("Splash: extractModelConfig handles top-level vision, input_modalities (filtering pdf), and reasoning modes directly", () => {
	// Multi-effort VLM with pdf modality
	const qwen4 = extractModelConfig({
		id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
		owned_by: "splash",
		context_length: 1048576,
		vision: true,
		input_modalities: ["text", "image", "pdf"],
		reasoning: { thinks: true, efforts: ["low", "high", "xhigh"], default: "high" },
	});
	assert.equal(qwen4.contextWindow, 1048576);
	assert.equal(qwen4.vision, true);
	assert.deepEqual(qwen4.input, ["text", "image"]);
	assert.equal(qwen4.reasoning, true);
	assert.deepEqual(qwen4.thinking, {
		thinkingDefault: true,
		preserveThinkingDefault: undefined,
		reasoningEfforts: ["low", "high", "xhigh"],
	});

	// Toggle-only model
	const toggleOnly = extractModelConfig({
		id: "Qwen3.6-35B-A3B",
		owned_by: "splash",
		vision: false,
		input_modalities: ["text", "pdf"],
		reasoning: { thinks: true, efforts: [], default: null },
	});
	assert.equal(toggleOnly.vision, false);
	assert.deepEqual(toggleOnly.input, ["text"]);
	assert.equal(toggleOnly.reasoning, true);
	assert.deepEqual(toggleOnly.thinking, {
		thinkingDefault: true,
		preserveThinkingDefault: undefined,
		reasoningEfforts: null,
	});

	// NO_REASONING ({ thinks: null, efforts: [], default: null }) must NEVER become reasoning: true
	const noReasoning = extractModelConfig({
		id: "flint-chat",
		owned_by: "splash",
		vision: false,
		reasoning: { thinks: null, efforts: [], default: null },
	});
	assert.equal(noReasoning.vision, false);
	assert.equal(noReasoning.reasoning, false);
	assert.deepEqual(noReasoning.thinking, {
		thinkingDefault: null,
		preserveThinkingDefault: null,
		reasoningEfforts: null,
	});
});

test("Splash: GET /status enriches runtime context, later_system, later_tools, weights.released, prep_slots, gpu_share, and SSD disk info", async () => {
	const seenAuth: Array<string | undefined> = [];
	const { url, close } = await jsonServer({
		"/v1/models": {
			object: "list",
			data: [
				{
					id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
					owned_by: "splash",
					max_model_len: 1048576,
					context_length: 1048576,
					vision: true,
					input_modalities: ["text", "image", "pdf"],
					reasoning: { thinks: true, efforts: ["low", "high", "xhigh"], default: "high" },
				},
			],
		},
		"/status": (req: IncomingMessage) => {
			seenAuth.push(req.headers.authorization);
			return {
				ready: true,
				capabilities: { max_context_tokens: 524288 },
				vision: true,
				reasoning_switch: true,
				chat_template: { later_system: "patched", later_tools: "in_place" },
				weights: { released: true, restoring: false },
				frontend: { preparation_capacity: 4 },
				gpu_share: { percent: 80 },
				disk: { used_bytes: 4 * 1024 ** 3, capacity_bytes: 32 * 1024 ** 3 },
			};
		},
	});
	try {
		const { models, serverType, enrichment } = await fetchModels(url, "splash-secret");
		assert.equal(serverType, "Splash");
		assert.equal(enrichment, "ok");
		assert.deepEqual(seenAuth, ["Bearer splash-secret"]);
		const cfg = extractModelConfig(models[0]);
		assert.equal(cfg.contextWindow, 524288);
		assert.equal(cfg.vision, true);
		assert.deepEqual(cfg.input, ["text", "image"]);
		assert.equal(cfg.loaded, false);
		assert.equal(cfg.reasoning, true);
		assert.deepEqual(cfg.thinking, {
			thinkingDefault: true,
			preserveThinkingDefault: undefined,
			reasoningEfforts: ["low", "high", "xhigh"],
		});
		assert.deepEqual(cfg.cache, {
			splashLaterSystem: "patched",
			splashLaterTools: "in_place",
			splashWeightsReleased: true,
			splashPrepCapacity: 4,
			splashGpuSharePercent: 80,
			splashDiskUsedBytes: 4 * 1024 ** 3,
			splashDiskCapacityBytes: 32 * 1024 ** 3,
		});
	} finally {
		await close();
	}
});

test("Splash: GET /status named-template later_system dict and 404 -> none fallback", async () => {
	// 1. Named template dict with all native/patched -> "patched"; one unsupported -> "unsupported".
	const cases: Array<{ laterSystem: unknown; expected: "native" | "patched" | "unsupported" }> = [
		{ laterSystem: { default: "native", tool: "native" }, expected: "native" },
		{ laterSystem: { default: "native", tool: "patched" }, expected: "patched" },
		{ laterSystem: { default: "native", tool: "unsupported" }, expected: "unsupported" },
	];
	for (const item of cases) {
		const { url, close } = await jsonServer({
			"/status": { ready: true, chat_template: { later_system: item.laterSystem } },
		});
		try {
			const models: Record<string, unknown>[] = [{ id: "m", owned_by: "splash" }];
			const res = await enrichModels(url, undefined, "Splash", models);
			assert.equal(res, "ok");
			assert.equal(extractModelConfig(models[0]).cache?.splashLaterSystem, item.expected);
		} finally {
			await close();
		}
	}

	// 2. Missing /status (404) -> enrichment "none", keeps /v1/models reasoning & vision.
	const { url, close } = await jsonServer({
		"/v1/models": {
			object: "list",
			data: [
				{
					id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
					owned_by: "splash",
					context_length: 1048576,
					vision: true,
					input_modalities: ["text", "image", "pdf"],
					reasoning: { thinks: true, efforts: ["low", "high", "xhigh"], default: "high" },
				},
			],
		},
	});
	try {
		const { models, serverType, enrichment } = await fetchModels(url);
		assert.equal(serverType, "Splash");
		assert.equal(enrichment, "none");
		const cfg = extractModelConfig(models[0]);
		assert.equal(cfg.contextWindow, 1048576);
		assert.equal(cfg.vision, true);
		assert.deepEqual(cfg.input, ["text", "image"]);
		assert.deepEqual(cfg.thinking, {
			thinkingDefault: true,
			preserveThinkingDefault: undefined,
			reasoningEfforts: ["low", "high", "xhigh"],
		});
	} finally {
		await close();
	}
});

// ---------------------------------------------------------------------------
// vLLM & SGLang: detection, /version, /get_server_info, and uvicorn fallback
// ---------------------------------------------------------------------------

test("detectServerType detects vLLM and SGLang via headers, owned_by, and vLLM root+max_model_len", () => {
	assert.equal(detectServerType(new Headers({ server: "vllm/0.11.0" }), []), "vLLM");
	assert.equal(detectServerType(new Headers({ server: "SGLang/0.4.6" }), []), "SGLang");
	assert.equal(detectServerType(new Headers({}), [{ id: "Qwen/Qwen3-32B", owned_by: "vLLM" }]), "vLLM");
	assert.equal(detectServerType(new Headers({}), [{ id: "Qwen/Qwen3-32B", owned_by: "SGLang" }]), "SGLang");
	// vLLM body signature: root + max_model_len (even if model id contains ":" or owned_by is custom)
	assert.equal(
		detectServerType(new Headers({}), [{ id: "org/model:rev1", owned_by: "system", root: "/models/qwen", max_model_len: 65536 }]),
		"vLLM",
	);
	// Splash / oMLX / Basalt win over root+max_model_len
	assert.equal(
		detectServerType(new Headers({}), [{ id: "m", owned_by: "splash", root: "m", max_model_len: 65536 }]),
		"Splash",
	);
	assert.equal(
		detectServerType(new Headers({}), [{ id: "m", owned_by: "omlx", root: "m", max_model_len: 65536 }]),
		"oMLX",
	);
	assert.equal(
		detectServerType(new Headers({}), [{ id: "m", basalt: { kv: "int8" }, root: "m", max_model_len: 65536 }]),
		"Basalt",
	);
});

test("vLLM direct: /version confirms vLLM and records engineVersion; 404 yields none", async () => {
	const seenAuth: Array<string | undefined> = [];
	const { url, close } = await jsonServer({
		"/v1/models": {
			object: "list",
			data: [{ id: "Qwen/Qwen3-32B", owned_by: "vllm", root: "Qwen/Qwen3-32B", max_model_len: 131072 }],
		},
		"/version": (req: IncomingMessage) => {
			seenAuth.push(req.headers.authorization);
			return { version: "0.11.2" };
		},
	});
	try {
		const scan = await fetchModels(url, "vllm-token");
		assert.equal(scan.serverType, "vLLM");
		assert.equal(scan.enrichment, "ok");
		const cfg = extractModelConfig(scan.models[0]);
		assert.equal(cfg.serverType, "vLLM");
		assert.equal(cfg.contextWindow, 131072);
		assert.equal(cfg.cache?.engineVersion, "0.11.2");
		assert.deepEqual(seenAuth, ["Bearer vllm-token"]);
	} finally {
		await close();
	}

	// 404 on /version -> enrichment "none"
	const missing = await jsonServer({
		"/v1/models": { object: "list", data: [{ id: "Qwen/Qwen3-32B", owned_by: "vllm", max_model_len: 65536 }] },
	});
	try {
		const scan = await fetchModels(missing.url);
		assert.equal(scan.serverType, "vLLM");
		assert.equal(scan.enrichment, "none");
		assert.equal(extractModelConfig(scan.models[0]).contextWindow, 65536);
	} finally {
		await missing.close();
	}
});

test("SGLang direct: /get_server_info records version, runtime context_length, max_total_num_tokens, and disable_radix_cache", async () => {
	const { url, close } = await jsonServer({
		"/v1/models": {
			object: "list",
			data: [{ id: "Qwen/Qwen3-32B", owned_by: "sglang" }],
		},
		"/get_server_info": {
			sglang_version: "0.4.6.post1",
			context_length: 98304,
			disable_radix_cache: true,
			max_total_num_tokens: 262144,
		},
	});
	try {
		const scan = await fetchModels(url);
		assert.equal(scan.serverType, "SGLang");
		assert.equal(scan.enrichment, "ok");
		const cfg = extractModelConfig(scan.models[0]);
		assert.equal(cfg.serverType, "SGLang");
		assert.equal(cfg.contextWindow, 98304);
		assert.equal(cfg.cache?.engineVersion, "0.4.6.post1");
		assert.equal(cfg.cache?.sglangRadixCacheDisabled, true);
		assert.equal(cfg.cache?.sglangMaxTotalTokens, 262144);
	} finally {
		await close();
	}

	// 404 on /get_server_info -> enrichment "none"
	const missing = await jsonServer({
		"/v1/models": { object: "list", data: [{ id: "Qwen/Qwen3-32B", owned_by: "sglang" }] },
	});
	try {
		const scan = await fetchModels(missing.url);
		assert.equal(scan.serverType, "SGLang");
		assert.equal(scan.enrichment, "none");
	} finally {
		await missing.close();
	}
});

test("Server: uvicorn generic fallback confirms vLLM via /version and SGLang via /get_server_info", async () => {
	const uvicornServer = async (routes: Record<string, unknown>) => {
		const server: Server = createServer((req, res) => {
			const body = routes[req.url ?? ""];
			if (body === undefined) {
				res.writeHead(404, { "Content-Type": "application/json", Server: "uvicorn" });
				res.end(JSON.stringify({ detail: "Not Found" }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json", Server: "uvicorn" });
			res.end(JSON.stringify(body));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		return {
			url: `http://127.0.0.1:${port}`,
			close: () => new Promise<void>((resolve) => server.close(() => resolve())),
		};
	};

	// 1. uvicorn + /version -> confirmed vLLM
	const vllmSrv = await uvicornServer({
		"/v1/models": { object: "list", data: [{ id: "my-model", owned_by: "custom" }] },
		"/version": { version: "0.10.2" },
	});
	try {
		const scan = await fetchModels(vllmSrv.url);
		assert.equal(scan.serverType, "vLLM");
		assert.equal(scan.enrichment, "ok");
		assert.equal(extractModelConfig(scan.models[0]).cache?.engineVersion, "0.10.2");
	} finally {
		await vllmSrv.close();
	}

	// 2. uvicorn + 404 /version + /get_server_info -> confirmed SGLang
	const sglangSrv = await uvicornServer({
		"/v1/models": { object: "list", data: [{ id: "my-model", owned_by: "custom" }] },
		"/get_server_info": { version: "0.4.5", context_length: 65536, disable_radix_cache: false },
	});
	try {
		const scan = await fetchModels(sglangSrv.url);
		assert.equal(scan.serverType, "SGLang");
		assert.equal(scan.enrichment, "ok");
		const cfg = extractModelConfig(scan.models[0]);
		assert.equal(cfg.serverType, "SGLang");
		assert.equal(cfg.contextWindow, 65536);
		assert.equal(cfg.cache?.engineVersion, "0.4.5");
		assert.equal(cfg.cache?.sglangRadixCacheDisabled, undefined);
	} finally {
		await sglangSrv.close();
	}

	// 3. Plain uvicorn (neither /version nor /get_server_info) stays OpenAI-compatible with "none"
	const genericSrv = await uvicornServer({
		"/v1/models": { object: "list", data: [{ id: "plain-model", owned_by: "custom" }] },
	});
	try {
		const scan = await fetchModels(genericSrv.url);
		assert.equal(scan.serverType, "OpenAI-compatible");
		assert.equal(scan.enrichment, "none");
	} finally {
		await genericSrv.close();
	}
});
