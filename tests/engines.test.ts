/**
 * Ollama, LM Studio and llama-swap: detection, native data and the member check.
 * The fixtures in `tests/fixtures/engines/` are trimmed copies of real answers
 * (captured 2026-11-27). Each test uses a local fake server. No test calls a real engine.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { loadBundledFamilies } from "../extensions/family-store.ts";
import { resolveModel } from "../extensions/model-plan.ts";
import {
	backgroundScanBlock,
	detectServerType,
	ENRICH_KEY,
	enrichModels,
	extractModelConfig,
	fetchDoctorCacheTelemetry,
	fetchModels,
	fetchRunningMembers,
	normalizeEndpointUrl,
	parsePrometheusMetric,
	restoreEnrichment,
	upstreamMember,
	type ModelEnrichment,
} from "../extensions/providers.ts";

type Json = Record<string, unknown>;

function fixture(name: string): Json {
	return JSON.parse(readFileSync(new URL(`./fixtures/engines/${name}`, import.meta.url), "utf8")) as Json;
}

/** A route gives a JSON body, or an HTTP status code. A path that is not in the map gives 404. */
type Routes = Record<string, Json | number | ((body: Json) => Json | number)>;

interface FakeServer {
	url: string;
	/** Each request as `METHOD path`, in the order of arrival. */
	requests: string[];
	close(): Promise<void>;
}

async function fakeServer(routes: Routes): Promise<FakeServer> {
	const requests: string[] = [];
	const server: Server = createServer(async (request, response) => {
		requests.push(`${request.method} ${request.url}`);
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const route = routes[request.url ?? ""];
		const text = Buffer.concat(chunks).toString("utf8");
		const answer = typeof route === "function" ? route(text ? (JSON.parse(text) as Json) : {}) : route;
		const status = answer === undefined ? 404 : typeof answer === "number" ? answer : 200;
		response.writeHead(status, { "content-type": "application/json" });
		response.end(JSON.stringify(typeof answer === "object" ? answer : { error: status }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function withServer<T>(routes: Routes, work: (server: FakeServer) => Promise<T>): Promise<T> {
	const server = await fakeServer(routes);
	try {
		return await work(server);
	} finally {
		await server.close();
	}
}

const registry = loadBundledFamilies();
const QWEN_OLLAMA = "qwen3.8-27b:latest";
const QWEN_LMSTUDIO = "qwen3.8-27b";

function configOf(models: Json[], id: string) {
	const raw = models.find((model) => model.id === id);
	assert.ok(raw, `no model ${id}`);
	return extractModelConfig(raw);
}

// ---------------------------------------------------------------------------
// Endpoint URL and llama-swap members
// ---------------------------------------------------------------------------

test("normalizeEndpointUrl removes a trailing /v1 and a trailing slash", () => {
	assert.equal(normalizeEndpointUrl("http://host:8080/v1"), "http://host:8080");
	assert.equal(normalizeEndpointUrl("http://host:8080/v1/"), "http://host:8080");
	assert.equal(normalizeEndpointUrl("host:8080/"), "http://host:8080");
	assert.equal(normalizeEndpointUrl("http://host/upstream/ollama/v1"), "http://host/upstream/ollama");
	// Only a full last path part is removed.
	assert.equal(normalizeEndpointUrl("http://host/api/v1beta"), "http://host/api/v1beta");
	assert.throws(() => normalizeEndpointUrl("ftp://host"), /HTTP or HTTPS/);
	assert.throws(() => normalizeEndpointUrl("  "), /blank/);
});

test("upstreamMember reads the llama-swap member from the URL path", () => {
	assert.deepEqual(upstreamMember("http://192.0.2.10/upstream/ollama"), { origin: "http://192.0.2.10", member: "ollama" });
	assert.deepEqual(upstreamMember("http://host:8080/upstream/lmstudio/v1"), { origin: "http://host:8080", member: "lmstudio" });
	assert.equal(upstreamMember("http://192.0.2.10"), null);
	assert.equal(upstreamMember("http://host/api/upstream/ollama"), null);
	assert.equal(upstreamMember("not a url"), null);
	// A malformed percent escape does not throw. The raw path part is the member.
	assert.deepEqual(upstreamMember("http://host/upstream/%zz"), { origin: "http://host", member: "%zz" });
	assert.deepEqual(upstreamMember("http://host/upstream/my%20engine"), { origin: "http://host", member: "my engine" });
});

test("fetchRunningMembers gives the members whose state is ready", async () => {
	await withServer({ "/running": fixture("llamaswap-running.json") }, async (server) => {
		assert.deepEqual(await fetchRunningMembers(server.url), { state: "llama-swap", ready: ["llamacpp"] });
		assert.deepEqual(server.requests, ["GET /running"]);
	});
	const starting = { running: [{ model: "ollama", state: "starting" }, { model: "llamacpp", state: "ready" }] };
	await withServer({ "/running": starting }, async (server) => {
		assert.deepEqual(await fetchRunningMembers(server.url), { state: "llama-swap", ready: ["llamacpp"] });
	});
	await withServer({ "/running": { running: [] } }, async (server) => {
		assert.deepEqual(await fetchRunningMembers(server.url), { state: "llama-swap", ready: [] });
	});
});

test("fetchRunningMembers: HTTP 404 and a different HTTP 200 body mean that the server is not llama-swap", async () => {
	const notLlamaSwap = { state: "not-llama-swap" };
	await withServer({}, async (server) => assert.deepEqual(await fetchRunningMembers(server.url), notLlamaSwap));
	await withServer({ "/running": { status: "ok" } }, async (server) => assert.deepEqual(await fetchRunningMembers(server.url), notLlamaSwap));
	await withServer({ "/running": { running: ["llamacpp"] } }, async (server) => assert.deepEqual(await fetchRunningMembers(server.url), notLlamaSwap));
});

/** A server that accepts the connection and does not answer. */
async function silentServer(): Promise<{ url: string; close: () => Promise<void> }> {
	const server = createServer(() => {});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

test("fetchRunningMembers: a timeout, a network error and an HTTP 500 give the state unknown", async () => {
	const unknown = { state: "unknown" };
	await withServer({ "/running": 500 }, async (server) => assert.deepEqual(await fetchRunningMembers(server.url), unknown));
	await withServer({ "/running": 503 }, async (server) => assert.deepEqual(await fetchRunningMembers(server.url), unknown));
	await withServer({ "/running": 401 }, async (server) => assert.deepEqual(await fetchRunningMembers(server.url), unknown));
	assert.deepEqual(await fetchRunningMembers("http://127.0.0.1:1"), unknown);
	const silent = await silentServer();
	try {
		assert.deepEqual(await fetchRunningMembers(silent.url, { timeoutMs: 100 }), unknown);
	} finally {
		await silent.close();
	}
});

test("backgroundScanBlock: a member is scanned only when /running lists it as ready", async () => {
	const block = (url: string, timeoutMs?: number) => backgroundScanBlock(`${url}/upstream/ollama`, { timeoutMs });
	const ready = (member: string) => ({ running: [{ model: member, state: "ready" }] });
	// The scan can run.
	await withServer({ "/running": ready("ollama") }, async (server) => assert.equal(await block(server.url), null));
	// The scan must not run.
	// The URL has a member path, so an answer that is not llama-swap gives no engine state (fail closed).
	// Example: a proxy that forwards only /upstream/* answers 404 for /running.
	await withServer({}, async (server) => assert.equal(await block(server.url), "engine-state-unknown"));
	await withServer({ "/running": { status: "ok" } }, async (server) => assert.equal(await block(server.url), "engine-state-unknown"));
	await withServer({ "/running": ready("llamacpp") }, async (server) => assert.equal(await block(server.url), "engine-not-running"));
	await withServer({ "/running": { running: [] } }, async (server) => assert.equal(await block(server.url), "engine-not-running"));
	await withServer({ "/running": 500 }, async (server) => {
		assert.equal(await block(server.url), "engine-state-unknown");
		assert.deepEqual(server.requests, ["GET /running"]);
	});
	assert.equal(await block("http://127.0.0.1:1"), "engine-state-unknown");
	const silent = await silentServer();
	try {
		assert.equal(await block(silent.url, 100), "engine-state-unknown");
	} finally {
		await silent.close();
	}
	// A URL with no member path has no check and no request.
	await withServer({ "/running": 500 }, async (server) => {
		assert.equal(await backgroundScanBlock(server.url), null);
		assert.deepEqual(server.requests, []);
	});
});

// ---------------------------------------------------------------------------
// Detection through a proxy
// ---------------------------------------------------------------------------

test("a proxy removes the engine headers: the body of /v1/models gives the engine", () => {
	// The headers that the proxy gave on 2026-11-27. They name no engine.
	const lmStudioHeaders = new Headers({ server: "nginx/1.24.0 (Ubuntu)", "x-powered-by": "Express" });
	const ollamaHeaders = new Headers({ server: "nginx/1.24.0 (Ubuntu)" });
	assert.equal(detectServerType(lmStudioHeaders, fixture("lmstudio-v1-models.json").data as Json[]), "LM Studio");
	assert.equal(detectServerType(ollamaHeaders, fixture("ollama-v1-models.json").data as Json[]), "Ollama");
	assert.equal(detectServerType(new Headers(), [{ id: "m", owned_by: "organization_owner" }]), "LM Studio");
	assert.equal(detectServerType(new Headers(), [{ id: "m", owned_by: "library" }]), "Ollama");
	// `X-Powered-By: Express` alone is too generic to name an engine.
	assert.equal(detectServerType(lmStudioHeaders, [{ id: "m", owned_by: "someone" }]), "OpenAI-compatible");
});

// ---------------------------------------------------------------------------
// Ollama
// ---------------------------------------------------------------------------

const ollamaRoutes = (ps: string): Routes => ({
	"/v1/models": fixture("ollama-v1-models.json"),
	"/api/tags": fixture("ollama-api-tags.json"),
	"/api/ps": fixture(ps),
});

test("Ollama: a loaded model has the context of its load, and the maximum is a separate value", async () => {
	await withServer(ollamaRoutes("ollama-api-ps-after-qwen.json"), async (server) => {
		const scan = await fetchModels(server.url);
		assert.equal(scan.serverType, "Ollama");
		assert.equal(scan.enrichment, "ok");
		assert.equal(scan.models.length, 11);

		const qwen = configOf(scan.models, QWEN_OLLAMA);
		assert.equal(qwen.contextWindow, 32768);
		assert.equal(qwen.contextWindowFrom, "loaded");
		assert.equal(qwen.maxContextWindow, 262144);
		assert.equal(qwen.loaded, true);
		// The capability list has no "vision": the server says no image input.
		assert.equal(qwen.vision, false);
		assert.deepEqual(qwen.thinking, { thinkingDefault: true, preserveThinkingDefault: null, reasoningEfforts: null });

		// A model that was never seen loaded gets the value of the loaded model.
		const gemma = configOf(scan.models, "gemma4-e4b:latest");
		assert.equal(gemma.contextWindow, 32768);
		assert.equal(gemma.contextWindowFrom, "other-model");
		assert.equal(gemma.maxContextWindow, 131072);
		assert.notEqual(gemma.loaded, true);

		// Each card has a capability list, so /api/show is not called.
		assert.deepEqual(server.requests.sort(), ["GET /api/ps", "GET /api/tags", "GET /v1/models"]);
	});
});

test("Ollama: a model that is not loaded keeps the value of its last load, else the context is unknown", async () => {
	const loadedScan = await withServer(ollamaRoutes("ollama-api-ps-after-qwen.json"), (server) => fetchModels(server.url));

	await withServer(ollamaRoutes("ollama-api-ps-empty.json"), async (server) => {
		// With the cache of the earlier scan.
		const withCache = await fetchModels(server.url, undefined, undefined, { previous: loadedScan.models });
		const qwen = configOf(withCache.models, QWEN_OLLAMA);
		assert.equal(qwen.contextWindow, 32768);
		assert.equal(qwen.contextWindowFrom, "last-seen");
		assert.notEqual(qwen.loaded, true);
		// The value of another model is not a value of this model. It is not kept.
		assert.equal(configOf(withCache.models, "gemma4-e4b:latest").contextWindow, null);

		// With no cache: the context is unknown. The maximum is never the registered window.
		const noCache = await fetchModels(server.url);
		const unknown = configOf(noCache.models, QWEN_OLLAMA);
		assert.equal(unknown.contextWindow, null);
		assert.equal(unknown.maxContextWindow, 262144);
		const resolved = resolveModel({}, unknown, registry, "Ollama");
		assert.notEqual(resolved.contextWindowSource, "server");
		assert.equal(resolved.maxContextWindow, 262144);
		assert.equal(resolved.contextWarning, undefined);
	});
});

test("Ollama: an unknown loaded context uses the source default, then the family, then 128000", () => {
	const unknown = { ...extractModelConfig({ id: "some-model:latest" }), maxContextWindow: 262144 };
	const fromSource = resolveModel({ defaultContextWindow: 65536 }, unknown, registry, "Ollama");
	assert.deepEqual([fromSource.contextWindow, fromSource.contextWindowSource], [65536, "source default"]);
	const fallback = resolveModel({}, unknown, registry, "Ollama");
	assert.deepEqual([fallback.contextWindow, fallback.contextWindowSource], [128000, "default"]);
	const family = resolveModel({}, { ...unknown, id: QWEN_OLLAMA, name: QWEN_OLLAMA }, registry, "Ollama");
	assert.equal(family.contextWindowSource, "family");
});

test("Ollama: the capability list gives the model type, image input and thinking", async () => {
	const tags = {
		models: [
			{ name: "chat:latest", capabilities: ["completion", "vision"], details: { context_length: 8192 } },
			{ name: "embed:latest", capabilities: ["embedding"], details: { context_length: 2048 } },
			{ name: "levels:latest", capabilities: ["completion", "thinking"], thinking: { values: ["low", "medium", "high"] } },
		],
	};
	const models: Json[] = [{ id: "chat:latest" }, { id: "embed:latest" }, { id: "levels:latest" }];
	await withServer({ "/api/tags": tags, "/api/ps": { models: [] } }, async (server) => {
		assert.equal(await enrichModels(server.url, undefined, "Ollama", models), "ok");
	});
	const chat = extractModelConfig(models[0]);
	assert.equal(chat.vision, true);
	assert.equal(chat.modelType, null);
	// A capability list with no "thinking": the engine reports no thinking control.
	const chatResolved = resolveModel({}, chat, registry, "Ollama");
	assert.deepEqual(chatResolved.thinking, { toggle: false, efforts: [], preserveThinking: false, defaultOn: true, source: "server" });
	assert.deepEqual([chatResolved.reasoning, chatResolved.reasoningSource], [false, "server"]);
	// No family: no presets. No level sends a field, and the extension compat stays on.
	assert.equal(chatResolved.defaults, undefined);
	assert.equal(chatResolved.baseThinkingLevelMap, undefined);
	assert.deepEqual(chatResolved.baseLevelParams?.high, {});

	const embed = resolveModel({}, extractModelConfig(models[1]), registry, "Ollama");
	assert.equal(embed.kind, "embedding");
	assert.equal(embed.hidden, true);

	// The server names levels and no switch.
	const levels = resolveModel({}, extractModelConfig(models[2]), registry, "Ollama");
	assert.deepEqual(levels.thinking?.efforts, ["low", "medium", "high"]);
	assert.equal(levels.thinking?.toggle, false);
});

test("Ollama: /api/show is called only for a card with no capability list", async () => {
	const tags = {
		models: [
			{ name: "new:latest", capabilities: ["completion"], details: { context_length: 8192 } },
			{ name: "gemma4-e4b:latest", details: {} },
			{ name: "qwen3.8-27b:latest", details: {} },
		],
	};
	const shows: Record<string, Json> = {
		"gemma4-e4b:latest": fixture("ollama-api-show-gemma4-e4b.json"),
		"qwen3.8-27b:latest": fixture("ollama-api-show-qwen3.8-27b.json"),
	};
	const models: Json[] = [{ id: "new:latest" }, { id: "gemma4-e4b:latest" }, { id: "qwen3.8-27b:latest" }];
	await withServer(
		{ "/api/tags": tags, "/api/ps": { models: [] }, "/api/show": (body) => shows[String(body.model)] ?? 404 },
		async (server) => {
			assert.equal(await enrichModels(server.url, undefined, "Ollama", models), "ok");
			assert.equal(server.requests.filter((request) => request === "POST /api/show").length, 2);
		},
	);
	// `model_info["<arch>.context_length"]` gives the maximum.
	const gemma = extractModelConfig(models[1]);
	assert.equal(gemma.maxContextWindow, 131072);
	assert.equal(gemma.contextWindow, null);
	// `thinking.values` false and true: the switch.
	assert.deepEqual(gemma.thinking, { thinkingDefault: true, preserveThinkingDefault: null, reasoningEfforts: null });
	const qwen = extractModelConfig(models[2]);
	assert.equal(qwen.maxContextWindow, 262144);
	assert.equal(qwen.thinking?.thinkingDefault, true);
});

test("Ollama: Gemma 4 and Qwen 3.8 get the switch as a top-level reasoning_effort, with OpenAI sampling only", async () => {
	const scan = await withServer(ollamaRoutes("ollama-api-ps-after-qwen.json"), (server) => fetchModels(server.url));
	const gemma = resolveModel({}, configOf(scan.models, "gemma4-e4b:latest"), registry, "Ollama");
	assert.equal(gemma.family?.id, "gemma4");
	assert.deepEqual(gemma.levelMap?.offered, ["off", "high"]);
	assert.deepEqual(gemma.baseLevelParams?.off, { temperature: 1, top_p: 0.95, reasoning_effort: "none" });
	assert.deepEqual(gemma.baseLevelParams?.high, { temperature: 1, top_p: 0.95, reasoning_effort: "medium" });

	// The server report gives a switch only. The family efforts are not used.
	const qwen = resolveModel({}, configOf(scan.models, QWEN_OLLAMA), registry, "Ollama");
	assert.deepEqual(qwen.thinking, { toggle: true, efforts: [], preserveThinking: false, defaultOn: true, source: "server" });
	assert.deepEqual(qwen.baseLevelParams?.off, { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5, reasoning_effort: "none" });
	assert.deepEqual(qwen.baseLevelParams?.high, { temperature: 1, top_p: 0.95, presence_penalty: 0, reasoning_effort: "medium" });
	assert.equal(qwen.contextWindow, 32768);
	assert.match(qwen.contextWarning ?? "", /32,768 \(loaded\) of 262,144 maximum/);
});

test("the context of another loaded model is not more than the maximum of the model", async () => {
	const tags = {
		models: [
			{ name: "big:latest", capabilities: ["completion"], details: { context_length: 262144 } },
			{ name: "small:latest", capabilities: ["completion"], details: { context_length: 131072 } },
			{ name: "no-maximum:latest", capabilities: ["completion"], details: {} },
		],
	};
	const models: Json[] = [{ id: "big:latest" }, { id: "small:latest" }, { id: "no-maximum:latest" }];
	await withServer({ "/api/tags": tags, "/api/ps": { models: [{ name: "big:latest", context_length: 200000 }] } }, async (server) => {
		await enrichModels(server.url, undefined, "Ollama", models);
	});
	assert.equal(extractModelConfig(models[0]).contextWindow, 200000);
	const small = extractModelConfig(models[1]);
	assert.deepEqual([small.contextWindow, small.contextWindowFrom, small.maxContextWindow], [131072, "other-model", 131072]);
	// At its maximum, the model needs no context line.
	assert.equal(resolveModel({}, small, registry, "Ollama").contextWarning, undefined);
	// With no known maximum the value of the other model is used as it is.
	assert.equal(extractModelConfig(models[2]).contextWindow, 200000);

	// The same rule for LM Studio.
	const v0 = {
		data: [
			{ id: "big", type: "llm", state: "loaded", max_context_length: 262144, loaded_context_length: 200000 },
			{ id: "small", type: "llm", state: "not-loaded", max_context_length: 131072 },
		],
	};
	const lm: Json[] = [{ id: "big" }, { id: "small" }];
	await withServer({ "/api/v0/models": v0 }, async (server) => {
		await enrichModels(server.url, undefined, "LM Studio", lm);
	});
	assert.equal(extractModelConfig(lm[1]).contextWindow, 131072);
});

test("only a loaded chat model gives the context of another loaded model, and a source default wins over it", async () => {
	// Review finding 2026-11-28: the loaded embedding model gave its 2048 to the chat model.
	const tags = {
		models: [
			{ name: "nomic-embed-text:latest", capabilities: ["embedding"], details: { context_length: 2048 } },
			{ name: "qwen3:32b", capabilities: ["completion"], details: { context_length: 40960 } },
		],
	};
	const ps = (...entries: Array<[string, number]>) => ({ models: entries.map(([name, context_length]) => ({ name, context_length })) });
	const scan = async (running: Json) => {
		const models: Json[] = [{ id: "nomic-embed-text:latest" }, { id: "qwen3:32b" }];
		await withServer({ "/api/tags": tags, "/api/ps": running }, (server) => enrichModels(server.url, undefined, "Ollama", models));
		return extractModelConfig(models[1]);
	};
	// Only the embedding model is loaded: the chat model gets no estimate.
	const alone = await scan(ps(["nomic-embed-text:latest", 2048]));
	assert.equal(alone.contextWindow, null);
	assert.equal(alone.contextWindowFrom, undefined);
	assert.equal(resolveModel({ defaultContextWindow: 131072 }, alone, registry, "Ollama").contextWindow, 131072);

	// A loaded chat model gives the estimate. A source default of the user wins over it, with no warning.
	const models: Json[] = [{ id: "nomic-embed-text:latest" }, { id: "qwen3:32b" }, { id: "other:latest" }];
	const tags2 = { models: [...tags.models, { name: "other:latest", capabilities: ["completion"], details: { context_length: 262144 } }] };
	await withServer({ "/api/tags": tags2, "/api/ps": ps(["nomic-embed-text:latest", 2048], ["other:latest", 16384]) }, (server) =>
		enrichModels(server.url, undefined, "Ollama", models),
	);
	const estimated = extractModelConfig(models[1]);
	assert.deepEqual([estimated.contextWindow, estimated.contextWindowFrom], [16384, "other-model"]);
	const withoutDefault = resolveModel({}, estimated, registry, "Ollama");
	assert.deepEqual([withoutDefault.contextWindow, withoutDefault.contextWindowSource], [16384, "server"]);
	const withDefault = resolveModel({ defaultContextWindow: 32768 }, estimated, registry, "Ollama");
	assert.deepEqual([withDefault.contextWindow, withDefault.contextWindowSource], [32768, "source default"]);
	assert.equal(withDefault.contextWarning, undefined);
	// A measured load value still wins over the source default.
	const loaded = resolveModel({ defaultContextWindow: 32768 }, extractModelConfig(models[2]), registry, "Ollama");
	assert.deepEqual([loaded.contextWindow, loaded.contextWindowSource], [16384, "server"]);
});

// ---------------------------------------------------------------------------
// LM Studio
// ---------------------------------------------------------------------------

const lmStudioRoutes = (v0: string, v1: string): Routes => ({
	"/v1/models": fixture("lmstudio-v1-models.json"),
	"/api/v0/models": fixture(v0),
	"/api/v1/models": fixture(v1),
});

/** The ids that stay visible with the rules of 2026-11-27. `mtp` is a draft file: a known limit. */
const LM_STUDIO_VISIBLE = [
	"qwen3.8-27b",
	"mtp",
	"gemma-4-12b-it@q4_k_xl",
	"gemma-4-e2b-it@q4_k_xl",
	"gemma-4-e4b-it@q4_k_xl",
	"gemma-4-31b-it@q4_k_xl",
	"gemma-4-26b-a4b-it@q4_k_xl",
	"qwen3.5-9b-mtp@q6_k",
	"qwen3.5-9b-mtp@q8_0",
	"qwen3.5-9b-mtp@q4_k_xl",
	"qwen3.5-4b-mtp@q6_k",
	"qwen3.5-4b-mtp@q8_0",
	"qwen3.5-4b-mtp@q4_k_xl",
	"qwen3.5-2b-mtp@q6_k",
	"qwen3.5-2b-mtp@q8_0",
	"qwen3.5-2b-mtp@q4_k_xl",
	"qwen3.5-0.8b-mtp@q6_k",
	"qwen3.5-0.8b-mtp@q8_0",
	"qwen3.5-0.8b-mtp@q4_k_xl",
	"qwen3.6-35b-a3b-mtp",
];

test("LM Studio: the loaded context, the maximum, image input and thinking of the loaded model", async () => {
	await withServer(lmStudioRoutes("lmstudio-api-v0-models-after-qwen.json", "lmstudio-api-v1-models.json"), async (server) => {
		const scan = await fetchModels(server.url);
		assert.equal(scan.serverType, "LM Studio");
		assert.equal(scan.enrichment, "ok");
		assert.equal(scan.models.length, 38);

		const qwen = configOf(scan.models, QWEN_LMSTUDIO);
		assert.equal(qwen.contextWindow, 8192);
		assert.equal(qwen.contextWindowFrom, "loaded");
		assert.equal(qwen.maxContextWindow, 262144);
		assert.equal(qwen.loaded, true);
		assert.equal(qwen.vision, true);
		assert.deepEqual(qwen.thinking, { thinkingDefault: true, preserveThinkingDefault: null, reasoningEfforts: null });

		// `mtp` is a text-only draft file: the server says no image input.
		assert.equal(configOf(scan.models, "mtp").vision, false);
		// A model that is not loaded gets the value of the loaded model.
		const gemma = configOf(scan.models, "gemma-4-e4b-it@q4_k_xl");
		assert.deepEqual([gemma.contextWindow, gemma.contextWindowFrom, gemma.maxContextWindow], [8192, "other-model", 131072]);
	});
});

test("LM Studio: 38 ids are listed and 20 stay visible (19 chat models and the mtp draft file)", async () => {
	const scan = await withServer(lmStudioRoutes("lmstudio-api-v0-models.json", "lmstudio-api-v1-models.json"), (server) =>
		fetchModels(server.url),
	);
	const resolved = scan.models.map((raw) => resolveModel({}, extractModelConfig(raw), registry, "LM Studio"));
	assert.equal(resolved.length, 38);
	assert.deepEqual(resolved.filter((model) => !model.hidden).map((model) => model.config.id), LM_STUDIO_VISIBLE);

	const kindOf = (id: string) => resolved.find((model) => model.config.id === id)?.kind;
	assert.equal(kindOf("text-embedding-nomic-embed-text-v1.5"), "embedding");
	// `arch` with "tts".
	assert.equal(kindOf("qwen3-tts-12hz-1.7b-customvoice"), "text-to-speech");
	assert.equal(kindOf("speech_tokenizer"), "text-to-speech");
	// `arch` eagle3, `arch` gemma4-assistant, `format` torch_safetensors, and an id that v1 does not list.
	assert.equal(kindOf("qwen3.6-27b-prism-eagle3"), "other");
	assert.equal(kindOf("gemma-4-12b-it@?"), "other");
	assert.equal(kindOf("compressed"), "other");
	// The server calls it a chat model. The name rule finds "asr".
	assert.equal(kindOf("qwen3-asr-1.7b@q8_0"), "speech-to-text");

	// No model is loaded: the context is unknown, and the maximum is not the registered window.
	const qwen = resolved.find((model) => model.config.id === QWEN_LMSTUDIO);
	assert.equal(qwen?.config.contextWindow, null);
	assert.equal(qwen?.maxContextWindow, 262144);
	assert.notEqual(qwen?.contextWindowSource, "server");
});

test("LM Studio: thinking is the switch, sent as a top-level reasoning_effort, for Qwen 3.8 and Gemma 4", async () => {
	const scan = await withServer(lmStudioRoutes("lmstudio-api-v0-models-after-qwen.json", "lmstudio-api-v1-models.json"), (server) =>
		fetchModels(server.url),
	);
	const qwen = resolveModel({}, configOf(scan.models, QWEN_LMSTUDIO), registry, "LM Studio", { repetitionPenaltyKey: "repeat_penalty" });
	assert.deepEqual(qwen.levelMap?.offered, ["off", "high"]);
	assert.equal(qwen.baseLevelParams?.off.reasoning_effort, "none");
	assert.equal(qwen.baseLevelParams?.high.reasoning_effort, "medium");
	// LM Studio keeps the sampling fields of llama.cpp.
	assert.equal(qwen.baseLevelParams?.high.top_k, 20);
	assert.match(qwen.contextWarning ?? "", /8,192 \(loaded\) of 262,144 maximum/);

	const gemma = resolveModel({}, configOf(scan.models, "gemma-4-e4b-it@q4_k_xl"), registry, "LM Studio");
	assert.equal(gemma.thinking?.toggle, true);
	assert.equal(gemma.baseLevelParams?.high.reasoning_effort, "medium");
});

test("LM Studio: with no /api/v0 the loaded instance of /api/v1 gives the context; a missing endpoint is not an error", async () => {
	const routes: Routes = { "/api/v1/models": fixture("lmstudio-api-v1-models-qwen-loaded.json") };
	const models = (fixture("lmstudio-v1-models.json").data as Json[]).map((model) => ({ ...model }));
	await withServer(routes, async (server) => {
		assert.equal(await enrichModels(server.url, undefined, "LM Studio", models), "ok");
	});
	const qwen = configOf(models, QWEN_LMSTUDIO);
	assert.deepEqual([qwen.contextWindow, qwen.contextWindowFrom, qwen.maxContextWindow, qwen.loaded], [65536, "loaded", 262144, true]);

	// More option names than off and on: the names are levels.
	const levels = {
		models: [{ key: "m", type: "llm", format: "gguf", capabilities: { vision: false, reasoning: { allowed_options: ["off", "low", "high"], default: "low" } } }],
	};
	const one: Json[] = [{ id: "m" }];
	await withServer({ "/api/v1/models": levels }, async (server) => {
		await enrichModels(server.url, undefined, "LM Studio", one);
	});
	assert.deepEqual(extractModelConfig(one[0]).thinking, { thinkingDefault: true, preserveThinkingDefault: null, reasoningEfforts: ["low", "high"] });

	// An older LM Studio has no native endpoint: no data, no error, and the family decides the thinking.
	const old: Json[] = [{ id: QWEN_LMSTUDIO }];
	await withServer({}, async (server) => {
		assert.equal(await enrichModels(server.url, undefined, "LM Studio", old), "none");
	});
	assert.equal(old[0][ENRICH_KEY], undefined);
	assert.equal(extractModelConfig(old[0]).thinking, null);
});

// ---------------------------------------------------------------------------
// Inkling 2 Mini: the engine reports no thinking control (probes of 2026-11-28)
// ---------------------------------------------------------------------------

const INKLING_OLLAMA = "inkling-2-mini:latest";
const INKLING_LMSTUDIO = "ggml-org/inkling-2-mini";

/** Ollama with Inkling loaded. The /api/tags entry is built from the reported values, not captured (see its `_note`). */
const inklingOllamaRoutes: Routes = {
	"/v1/models": { object: "list", data: [{ id: INKLING_OLLAMA, object: "model", created: 1795850880, owned_by: "library" }] },
	"/api/tags": fixture("ollama-api-tags-inkling-reported.json"),
	"/api/ps": { models: [{ name: INKLING_OLLAMA, model: INKLING_OLLAMA, size: 29178892122, size_vram: 28002305965, context_length: 65536 }] },
};

const inklingLmStudioRoutes = (v1: Json | number = fixture("lmstudio-api-v1-models-inkling.json")): Routes => ({
	"/v1/models": fixture("lmstudio-v1-models-inkling.json"),
	"/api/v0/models": fixture("lmstudio-api-v0-models-inkling.json"),
	"/api/v1/models": v1,
});

/** The checks that are the same on both engines: no thinking control, the family sampling only, pi offers "off". */
function assertNoThinkingControl(resolved: ReturnType<typeof resolveModel>): void {
	assert.equal(resolved.family?.id, "inkling2-mini");
	assert.deepEqual(resolved.thinking, { toggle: false, efforts: [], preserveThinking: false, defaultOn: true, source: "server" });
	assert.deepEqual([resolved.reasoning, resolved.reasoningSource], [false, "server"]);
	assert.deepEqual(resolved.levelMap?.offered, ["off"]);
	assert.equal(resolved.baseThinkingLevelMap, undefined);
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		assert.deepEqual(resolved.baseLevelParams?.[level], { temperature: 1 }, `level ${level}`);
		assert.deepEqual(resolved.plan?.levelParams[level], {}, `plan level ${level}`);
	}
	assert.deepEqual(resolved.defaults?.presets, [{ slug: "default", sampling: { temperature: 1 }, exposeAsModel: false }]);
	assert.deepEqual(Object.values(resolved.defaults?.routing.levels ?? {}), Array(7).fill("default"));
	assert.equal(resolved.defaults?.routing.aliasSlug, "adaptive");
}

test("Ollama: Inkling has no thinking capability, thus it gets no thinking control and the family sampling only", async () => {
	const scan = await withServer(inklingOllamaRoutes, (server) => fetchModels(server.url));
	assert.equal(scan.serverType, "Ollama");
	const config = configOf(scan.models, INKLING_OLLAMA);
	assert.deepEqual(config.thinking, { thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null });
	assert.equal(config.vision, true);
	assert.deepEqual([config.contextWindow, config.maxContextWindow], [65536, 1048576]);
	const resolved = resolveModel({}, config, registry, "Ollama");
	assertNoThinkingControl(resolved);
	assert.equal(resolved.vision, true);
	assert.equal(resolved.visionSource, "server");
});

test("LM Studio: the dflash drafters are hidden, and Inkling (an id with a slash) has image input and no thinking control", async () => {
	const scan = await withServer(inklingLmStudioRoutes(), (server) => fetchModels(server.url));
	assert.equal(scan.serverType, "LM Studio");
	const resolved = scan.models.map((raw) => resolveModel({}, extractModelConfig(raw), registry, "LM Studio"));
	assert.deepEqual(
		resolved.map((model) => [model.config.id, model.config.modelType, model.kind, model.hidden]),
		[
			["inkling-2-mini-dflash2", "helper", "other", true],
			["unsloth/inkling-2-mini", "helper", "other", true],
			[INKLING_LMSTUDIO, null, "chat", false],
		],
	);
	// A hidden drafter gets no family, although its id matches the family pattern.
	assert.equal(resolved[1].family, undefined);
	const inkling = resolved[2];
	assert.deepEqual(inkling.config.thinking, { thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null });
	assert.deepEqual([inkling.vision, inkling.visionSource], [true, "server"]);
	assert.equal(inkling.config.maxContextWindow, 1048576);
	assertNoThinkingControl(inkling);
});

test("LM Studio: with /api/v1 missing or failed, the dflash rule still hides both drafters", async () => {
	for (const v1 of [404, 500]) {
		const scan = await withServer(inklingLmStudioRoutes(v1), (server) => fetchModels(server.url));
		const kinds = scan.models.map((raw) => {
			const model = resolveModel({}, extractModelConfig(raw), registry, "LM Studio");
			return [model.config.id, model.kind, model.hidden];
		});
		assert.deepEqual(
			kinds,
			[
				["inkling-2-mini-dflash2", "other", true],
				["unsloth/inkling-2-mini", "other", true],
				[INKLING_LMSTUDIO, "chat", false],
			],
			`/api/v1 answers ${v1}`,
		);
		// With no /api/v1 there is no thinking report. The family profile applies (the risk R3 of the plan).
		assert.equal(configOf(scan.models, INKLING_LMSTUDIO).thinking, null);
	}
});

test("LM Studio: only an /api/v1 entry with a capabilities object gives a thinking report", async () => {
	const v1 = { models: [{ key: "a", type: "llm", format: "gguf" }, { key: "b", type: "llm", format: "gguf", capabilities: {} }] };
	const models: Json[] = [{ id: "a" }, { id: "b" }, { id: "c" }];
	await withServer({ "/api/v1/models": v1 }, async (server) => {
		await enrichModels(server.url, undefined, "LM Studio", models);
	});
	// "a" has no capabilities object, and "c" is not in /api/v1: no report.
	assert.equal(extractModelConfig(models[0]).thinking, null);
	assert.equal(extractModelConfig(models[2]).thinking, null);
	// "c" is a helper (not in /api/v1), thus it is hidden. The missing report has no effect on it.
	assert.equal(resolveModel({}, extractModelConfig(models[2]), registry, "LM Studio").hidden, true);
	// "b" has a capabilities object with no "reasoning": no thinking control.
	assert.deepEqual(extractModelConfig(models[1]).thinking, { thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null });
});

test("oMLX: a status entry with no thinking value keeps the earlier result (no profile, no family)", () => {
	// The rule of no thinking control is for the engines that list capabilities only.
	const config = extractModelConfig({ id: "Inkling-2-Mini", __md: { hasThinkingReport: true, thinkingDefault: null, preserveThinkingDefault: true, reasoningEfforts: null } });
	const resolved = resolveModel({}, config, registry, "oMLX");
	assert.equal(resolved.thinking, undefined);
	assert.equal(resolved.reasoningSource, "default");
});

test("oMLX: qwen4-35b-a3b with only reasoning_levels resolves full Qwen 4 controls, preserve_thinking and sampling (issue #1)", async () => {
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [{ id: "qwen4-35b-a3b", owned_by: "omlx", model_type: "vlm" }],
			},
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
				],
			},
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "oMLX");
			assert.equal(scan.enrichment, "ok");

			const cfg = configOf(scan.models, "qwen4-35b-a3b");
			const resolved = resolveModel({}, cfg, registry, scan.serverType);
			assert.equal(resolved.family?.id, "qwen4");
			assert.equal(resolved.reasoning, true);
			assert.equal(resolved.reasoningSource, "server");
			assert.equal(resolved.vision, true);
			assert.deepEqual(resolved.thinking, {
				toggle: true,
				efforts: ["low", "high", "xhigh"],
				preserveThinking: true,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(resolved.levelMap?.offered, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
			assert.deepEqual(
				resolved.defaults?.presets.map((p) => p.slug),
				["instruct", "thinking-low", "thinking-high", "thinking-xhigh"],
			);
			assert.equal(resolved.defaults?.routing.aliasSlug, "adaptive");

			const qwen4Off = { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5 };
			const qwen4On = { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0 };
			assert.deepEqual(resolved.baseLevelParams?.off, {
				...qwen4Off,
				chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
			});
			for (const [level, effort] of [
				["minimal", "low"],
				["low", "low"],
				["medium", "high"],
				["high", "high"],
				["xhigh", "xhigh"],
				["max", "xhigh"],
			] as const) {
				assert.deepEqual(
					resolved.baseLevelParams?.[level],
					{
						...qwen4On,
						chat_template_kwargs: { enable_thinking: true, reasoning_effort: effort, preserve_thinking: true },
					},
					`qwen4 level ${level}`,
				);
			}
		},
	);
});

test("oMLX: unknown models with only reasoning_levels, all-null fallbacks, non-thinking models and precedence", async () => {
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [
					{ id: "mystery-toggle-efforts", owned_by: "omlx", model_type: "llm" },
					{ id: "mystery-efforts-only", owned_by: "omlx", model_type: "llm" },
					{ id: "mystery-toggle-only", owned_by: "omlx", model_type: "llm" },
					{ id: "qwen4-all-null-omitted", owned_by: "omlx", model_type: "vlm" },
					{ id: "qwen4-all-null-explicit", owned_by: "omlx", model_type: "vlm" },
					{ id: "plain-instruct-8b", owned_by: "omlx", model_type: "llm" },
					{ id: "Qwen3-30B-A3B-Instruct-2507", owned_by: "omlx", model_type: "llm" },
					{ id: "Inkling-2-Mini", owned_by: "omlx", model_type: "vlm" },
					{ id: "Qwen3.8-27B", owned_by: "omlx", model_type: "vlm" },
				],
			},
			"/v1/models/status": {
				models: [
					{
						id: "mystery-toggle-efforts",
						model_type: "llm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: null,
						reasoning_levels: ["off", "low", "high", "xhigh"],
					},
					{
						id: "mystery-efforts-only",
						model_type: "llm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: null,
						reasoning_levels: ["low", "high", "max"],
					},
					{
						id: "mystery-toggle-only",
						model_type: "llm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: null,
						reasoning_levels: ["off", "on"],
					},
					{
						id: "qwen4-all-null-omitted",
						model_type: "vlm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: null,
					},
					{
						id: "qwen4-all-null-explicit",
						model_type: "vlm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: null,
						reasoning_levels: null,
					},
					{
						id: "plain-instruct-8b",
						model_type: "llm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: null,
						reasoning_levels: [],
					},
					{
						id: "Qwen3-30B-A3B-Instruct-2507",
						model_type: "llm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: null,
						reasoning_levels: [],
					},
					{
						id: "Inkling-2-Mini",
						model_type: "vlm",
						thinking_default: null,
						preserve_thinking_default: null,
						reasoning_efforts: [],
						reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
					},
					{
						id: "Qwen3.8-27B",
						model_type: "vlm",
						thinking_default: true,
						preserve_thinking_default: true,
						reasoning_efforts: ["low", "medium"],
						reasoning_levels: ["off", "low", "medium", "xhigh"],
					},
				],
			},
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			const resolve = (id: string) => resolveModel({}, configOf(scan.models, id), registry, scan.serverType);

			// Unknown model with "off" + efforts in reasoning_levels
			const toggleEfforts = resolve("mystery-toggle-efforts");
			assert.equal(toggleEfforts.family, undefined);
			assert.equal(toggleEfforts.reasoning, true);
			assert.equal(toggleEfforts.reasoningSource, "server");
			assert.deepEqual(toggleEfforts.thinking, {
				toggle: true,
				efforts: ["low", "high", "xhigh"],
				preserveThinking: false,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(toggleEfforts.baseLevelParams?.off, { chat_template_kwargs: { enable_thinking: false } });
			assert.deepEqual(toggleEfforts.baseLevelParams?.medium, {
				chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" },
			});
			assert.deepEqual(toggleEfforts.baseLevelParams?.max, {
				chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh" },
			});

			// Unknown model with efforts only (no "off") in reasoning_levels
			const effortsOnly = resolve("mystery-efforts-only");
			assert.equal(effortsOnly.family, undefined);
			assert.equal(effortsOnly.reasoning, true);
			assert.equal(effortsOnly.reasoningSource, "server");
			assert.deepEqual(effortsOnly.thinking, {
				toggle: false,
				efforts: ["low", "high", "max"],
				preserveThinking: false,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(effortsOnly.baseLevelParams?.off, { chat_template_kwargs: { reasoning_effort: "low" } });
			assert.deepEqual(effortsOnly.baseLevelParams?.medium, { chat_template_kwargs: { reasoning_effort: "high" } });
			assert.deepEqual(effortsOnly.baseLevelParams?.max, { chat_template_kwargs: { reasoning_effort: "max" } });

			// Unknown model with ["off", "on"] toggle-only reasoning_levels
			const toggleOnly = resolve("mystery-toggle-only");
			assert.equal(toggleOnly.reasoning, true);
			assert.deepEqual(toggleOnly.thinking, {
				toggle: true,
				efforts: [],
				preserveThinking: false,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(toggleOnly.levelMap?.offered, ["off", "high"]);

			// All-null status entries (reasoning_levels omitted or null) MUST NOT suppress family file
			for (const id of ["qwen4-all-null-omitted", "qwen4-all-null-explicit"]) {
				const qwen4 = resolve(id);
				assert.equal(qwen4.family?.id, "qwen4", id);
				assert.equal(qwen4.reasoning, true, id);
				assert.equal(qwen4.reasoningSource, "family", id);
				assert.deepEqual(
					qwen4.thinking,
					{
						toggle: true,
						efforts: ["low", "high", "xhigh"],
						preserveThinking: true,
						defaultOn: true,
						source: "family",
					},
					id,
				);
			}

			// Genuine non-thinking models on oMLX (reasoning_levels: []) get no thinking controls (no false positives)
			for (const id of ["plain-instruct-8b", "Qwen3-30B-A3B-Instruct-2507"]) {
				const nonThinking = resolve(id);
				assert.equal(nonThinking.thinking, undefined, id);
				assert.equal(nonThinking.reasoning, false, id);
			}

			// Precedence: existing reasoning_efforts ([] or explicit list) wins over reasoning_levels
			const inkling = resolve("Inkling-2-Mini");
			assert.deepEqual(inkling.thinking?.efforts, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
			assert.equal(inkling.thinking?.toggle, false);

			const qwen38 = resolve("Qwen3.8-27B");
			assert.deepEqual(qwen38.thinking?.efforts, ["low", "medium"]);
		},
	);
});

test("no thinking control: a reasoning flag of /v1/models and the user setting win over the report", () => {
	const raw = { id: INKLING_OLLAMA, capabilities: ["reasoning"], __md: { hasThinkingReport: true, thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null } };
	const flagged = resolveModel({}, extractModelConfig(raw), registry, "Ollama");
	assert.deepEqual([flagged.reasoning, flagged.reasoningSource], [true, "server"]);
	assert.equal(flagged.baseThinkingLevelMap, undefined);
	const user = resolveModel({ modelOverrides: { [INKLING_OLLAMA]: { reasoning: true } } }, extractModelConfig({ ...raw, capabilities: [] }), registry, "Ollama");
	assert.deepEqual([user.reasoning, user.reasoningSource], [true, "your setting"]);
	// Still no thinking value at any level.
	assert.deepEqual(user.baseLevelParams?.max, { temperature: 1 });
});

// ---------------------------------------------------------------------------
// A native call that fails
// ---------------------------------------------------------------------------

test("a failed native call gives the result failed, and the earlier server values stay", async () => {
	const loadedScan = await withServer(ollamaRoutes("ollama-api-ps-after-qwen.json"), (server) => fetchModels(server.url));
	const broken: Routes = { "/v1/models": fixture("ollama-v1-models.json"), "/api/tags": 500, "/api/ps": 500 };

	await withServer(broken, async (server) => {
		// With no cache the scan still succeeds, with no native data.
		const bare = await fetchModels(server.url);
		assert.equal(bare.enrichment, "failed");
		assert.equal(configOf(bare.models, QWEN_OLLAMA).maxContextWindow, undefined);

		// With the cache, each model with the same id gets its earlier values back.
		const kept = await fetchModels(server.url, undefined, undefined, { previous: loadedScan.models });
		assert.equal(kept.enrichment, "failed");
		const qwen = configOf(kept.models, QWEN_OLLAMA);
		assert.equal(qwen.maxContextWindow, 262144);
		assert.equal(qwen.contextWindow, 32768);
		// The load state of the earlier scan is not a fact of this scan.
		assert.equal(qwen.contextWindowFrom, "last-seen");
		assert.notEqual(qwen.loaded, true);
		assert.equal(qwen.vision, false);
	});
});

test("restoreEnrichment keeps a value of the new scan and fills only the gaps", () => {
	const previous: Json[] = [{ id: "a", [ENRICH_KEY]: { maxContextWindow: 1000, vision: true, loaded: true } satisfies ModelEnrichment }];
	const models: Json[] = [{ id: "a", [ENRICH_KEY]: { maxContextWindow: 2000 } satisfies ModelEnrichment }, { id: "b" }];
	restoreEnrichment(models, previous);
	assert.deepEqual(models[0][ENRICH_KEY], { maxContextWindow: 2000, vision: true });
	assert.equal(models[1][ENRICH_KEY], undefined);
});

test("the result is ok for a call that gives data and none for an engine with no native endpoint", async () => {
	await withServer({ "/v1/models/status": { models: [] } }, async (server) => {
		assert.equal(await enrichModels(server.url, undefined, "oMLX", [{ id: "m" }]), "ok");
		assert.equal(await enrichModels(server.url, undefined, "vLLM", [{ id: "m" }]), "none");
		// A llama.cpp server with no /props, and an Ollama id rule on a server that is not Ollama.
		assert.equal(await enrichModels(server.url, undefined, "llama.cpp", [{ id: "m" }]), "none");
		assert.equal(await enrichModels(server.url, undefined, "Basalt", [{ id: "m" }]), "none");
		assert.equal(await enrichModels(server.url, undefined, "Ollama", [{ id: "m:1" }]), "none");
	});
	assert.equal(await enrichModels("http://127.0.0.1:1", undefined, "oMLX", [{ id: "m" }]), "failed");
});

// ---------------------------------------------------------------------------
// Basalt (direct and behind mixed llama-swap)
// ---------------------------------------------------------------------------

test("Basalt direct: detects Basalt, enriches 1M context, vision, thinking and preserve_reasoning", async () => {
	await withServer(
		{
			"/v1/models": fixture("basalt-v1-models.json"),
			"/props": fixture("basalt-props.json"),
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "Basalt");
			assert.equal(scan.enrichment, "ok");
			const cfg = configOf(scan.models, "qwen4-35b");
			assert.equal(cfg.contextWindow, 1000000);
			assert.equal(cfg.vision, true);
			assert.deepEqual(cfg.input, ["text", "image"]);
			assert.equal(cfg.loaded, true);
			assert.deepEqual(cfg.thinking, {
				thinkingDefault: true,
				preserveThinkingDefault: true,
				reasoningEfforts: ["max", "high", "low"],
			});

			const resolved = resolveModel({}, cfg, registry, scan.serverType);
			assert.equal(resolved.family?.id, "qwen4");
			assert.equal(resolved.contextWindow, 1000000);
			assert.equal(resolved.contextWindowSource, "server");
			assert.equal(resolved.vision, true);
			assert.equal(resolved.visionSource, "server");
			assert.deepEqual(resolved.thinking, {
				toggle: true,
				efforts: ["low", "high", "max"],
				preserveThinking: true,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(resolved.baseLevelParams?.off?.chat_template_kwargs, {
				enable_thinking: false,
				preserve_reasoning: true,
			});
			assert.deepEqual(resolved.baseLevelParams?.low?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "low",
				preserve_reasoning: true,
			});
			assert.deepEqual(resolved.baseLevelParams?.high?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "high",
				preserve_reasoning: true,
			});
			assert.deepEqual(resolved.baseLevelParams?.max?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "max",
				preserve_reasoning: true,
			});
		},
	);
});

test("Basalt: switch-only and non-reasoning models map cleanly from supported_efforts", async () => {
	const v1 = {
		object: "list",
		data: [
			{
				id: "gemma4-26b",
				owned_by: "basalt",
				reasoning: { supported_efforts: ["max", "none"], default_effort: "none" },
				basalt: { gpus: 1 },
			},
			{
				id: "plain-chat",
				owned_by: "basalt",
				reasoning: { supported_efforts: ["none"], default_effort: null },
				basalt: { gpus: 1 },
			},
		],
	};
	await withServer({ "/v1/models": v1 }, async (server) => {
		const scan = await fetchModels(server.url);
		assert.equal(scan.serverType, "Basalt");
		const gemma = resolveModel({}, configOf(scan.models, "gemma4-26b"), registry, "Basalt");
		assert.deepEqual(gemma.thinking, {
			toggle: true,
			efforts: [],
			preserveThinking: false,
			defaultOn: false,
			source: "server",
		});
		assert.deepEqual(gemma.levelMap?.offered, ["off", "high"]);
		assert.deepEqual(gemma.baseLevelParams?.off?.chat_template_kwargs, { enable_thinking: false });
		assert.deepEqual(gemma.baseLevelParams?.high?.chat_template_kwargs, { enable_thinking: true });

		const plain = resolveModel({}, configOf(scan.models, "plain-chat"), registry, "Basalt");
		assert.deepEqual(plain.thinking, {
			toggle: false,
			efforts: [],
			preserveThinking: false,
			defaultOn: true,
			source: "server",
		});
		assert.equal(plain.reasoning, false);
		assert.equal(plain.reasoningSource, "server");
		assert.deepEqual(plain.baseLevelParams?.high, {});
	});
});

test("mixed llama-swap: probes ONLY ready members, enriches Basalt 1M+vision, never wakes unloaded members", async () => {
	await withServer(
		{
			"/v1/models": fixture("llamaswap-v1-models-basalt-loaded.json"),
			"/running": fixture("llamaswap-running-basalt.json"),
			"/upstream/basalt-qwen4/v1/models": fixture("basalt-v1-models.json"),
			"/upstream/basalt-qwen4/props": fixture("basalt-props.json"),
			"/upstream/llamacpp/v1/models": 500,
			"/upstream/llamacpp/props": 500,
			"/upstream/embed-gemma2/v1/models": 500,
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "llama-swap");
			assert.equal(scan.enrichment, "ok");
			// L019: ONLY basalt-qwen4 was ready; unloaded members got zero requests.
			assert.deepEqual(server.requests.sort(), [
				"GET /running",
				"GET /upstream/basalt-qwen4/props",
				"GET /upstream/basalt-qwen4/v1/models",
				"GET /v1/models",
			]);

			// Basalt alias: 1M ctx, vision true (overriding llama-swap's ["text"]), preserve_reasoning.
			const qwen4 = configOf(scan.models, "qwen4-35b");
			assert.equal(qwen4.serverType, "Basalt");
			assert.equal(qwen4.contextWindow, 1000000);
			assert.equal(qwen4.vision, true);
			assert.deepEqual(qwen4.input, ["text", "image"]);
			const resolved4 = resolveModel({}, qwen4, registry, scan.serverType);
			assert.deepEqual(resolved4.baseLevelParams?.high?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "high",
				preserve_reasoning: true,
			});

			// Unloaded llama.cpp alias on the same source: inferred llama.cpp, sends preserve_thinking.
			const qwen38 = configOf(scan.models, "qwen3.8-27b");
			assert.equal(qwen38.serverType, "llama.cpp");
			const resolved38 = resolveModel({}, qwen38, registry, scan.serverType);
			assert.deepEqual(resolved38.baseLevelParams?.high?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "xhigh",
				preserve_thinking: true,
			});
		},
	);
});

test("mixed llama-swap: idle or failing /running probes zero members and preserves cached Basalt enrichment", async () => {
	// First scan with basalt-qwen4 ready.
	const readyScan = await withServer(
		{
			"/v1/models": fixture("llamaswap-v1-models-basalt-loaded.json"),
			"/running": fixture("llamaswap-running-basalt.json"),
			"/upstream/basalt-qwen4/v1/models": fixture("basalt-v1-models.json"),
			"/upstream/basalt-qwen4/props": fixture("basalt-props.json"),
		},
		(server) => fetchModels(server.url),
	);

	// Second scan when nothing is running: zero /upstream/* probes, cached 1M+vision+Basalt kept (without loaded).
	await withServer(
		{
			"/v1/models": fixture("llamaswap-v1-models-unloaded.json"),
			"/running": { running: [] },
		},
		async (server) => {
			const idle = await fetchModels(server.url, undefined, undefined, { previous: readyScan.models });
			assert.equal(idle.serverType, "llama-swap");
			assert.equal(idle.enrichment, "none");
			assert.deepEqual(server.requests.sort(), ["GET /running", "GET /v1/models"]);
			const qwen4 = configOf(idle.models, "qwen4-35b");
			assert.equal(qwen4.serverType, "Basalt");
			assert.equal(qwen4.contextWindow, 1000000);
			assert.equal(qwen4.vision, true);
			assert.notEqual(qwen4.loaded, true);
		},
	);

	// Third scan when /running fails (HTTP 500): fail closed, zero /upstream/* probes, cached enrichment restored.
	await withServer(
		{
			"/v1/models": fixture("llamaswap-v1-models-unloaded.json"),
			"/running": 500,
		},
		async (server) => {
			const broken = await fetchModels(server.url, undefined, undefined, { previous: readyScan.models });
			assert.equal(broken.serverType, "llama-swap");
			assert.equal(broken.enrichment, "failed");
			assert.deepEqual(server.requests.sort(), ["GET /running", "GET /v1/models"]);
			const qwen4 = configOf(broken.models, "qwen4-35b");
			assert.equal(qwen4.serverType, "Basalt");
			assert.equal(qwen4.contextWindow, 1000000);
			assert.equal(qwen4.vision, true);
		},
	);
});

test("mixed llama-swap: ready llama.cpp router enriches per-model args and tags llama.cpp without waking Basalt", async () => {
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [
					{
						id: "basalt-qwen4",
						owned_by: "llama-swap",
						name: "Basalt v0.8.0 — Qwen4-35B-A3B",
						// llama-swap keeps synthetic text-only architecture even after unload.
						architecture: { input_modalities: ["text"], modality: "text->text", output_modalities: ["text"] },
						meta: { llamaswap: { aliases: ["qwen4-35b"], type: "model" } },
						status: { value: "unloaded" },
					},
					{
						id: "qwen4-35b",
						owned_by: "llama-swap",
						name: "Basalt v0.8.0 — Qwen4-35B-A3B",
						architecture: { input_modalities: ["text"], modality: "text->text", output_modalities: ["text"] },
						meta: { llamaswap: { modelID: "basalt-qwen4", type: "alias" } },
						status: { value: "unloaded" },
					},
					{
						id: "llamacpp",
						owned_by: "llama-swap",
						name: "llama.cpp router",
						meta: { llamaswap: { aliases: ["qwen3.8-27b", "inkling-2-mini", "gemma4-26b"], type: "model" } },
						status: { value: "loaded" },
					},
					{
						id: "qwen3.8-27b",
						owned_by: "llama-swap",
						name: "llama.cpp router",
						// llama-swap marks every alias of a ready member "loaded" and may expose n_ctx_train.
						context_length: 262144,
						meta: { llamaswap: { modelID: "llamacpp", type: "alias" } },
						status: { value: "loaded" },
					},
					{
						id: "inkling-2-mini",
						owned_by: "llama-swap",
						name: "llama.cpp router",
						context_length: 1048576,
						meta: { llamaswap: { modelID: "llamacpp", type: "alias" } },
						status: { value: "loaded" },
					},
					{
						id: "gemma4-26b",
						owned_by: "llama-swap",
						name: "llama.cpp router",
						meta: { llamaswap: { modelID: "llamacpp", type: "alias" } },
						status: { value: "loaded" },
					},
				],
			},
			"/running": fixture("llamaswap-running.json"),
			"/upstream/llamacpp/v1/models": {
				object: "list",
				data: [
					{
						id: "qwen3.8-27b",
						owned_by: "llamacpp",
						context_length: 262144,
						status: { value: "loaded", args: ["--ctx-size", "204800", "--mmproj", "mmproj.gguf"] },
					},
					{
						id: "inkling-2-mini",
						owned_by: "llamacpp",
						context_length: 1048576,
						status: { value: "unloaded", preset: "ctx-size = 204800" },
					},
					{
						id: "gemma4-26b",
						owned_by: "llamacpp",
						context_length: 262144,
						status: { value: "unloaded", args: ["--ctx-size", "0"] },
					},
				],
			},
			"/upstream/llamacpp/props": { role: "router" },
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "llama-swap");
			assert.equal(scan.enrichment, "ok");
			assert.deepEqual(server.requests.sort(), [
				"GET /running",
				"GET /upstream/llamacpp/props",
				"GET /upstream/llamacpp/v1/models",
				"GET /v1/models",
			]);

			// Bug #1 + #2: runtime --ctx-size (204800) beats n_ctx_train, and upstream loaded/unloaded overrides proxy status.
			const qwen38 = configOf(scan.models, "qwen3.8-27b");
			assert.equal(qwen38.serverType, "llama.cpp");
			assert.equal(qwen38.contextWindow, 204800);
			assert.equal(qwen38.vision, true);
			assert.equal(qwen38.loaded, true);

			const inkling = configOf(scan.models, "inkling-2-mini");
			assert.equal(inkling.contextWindow, 204800);
			assert.equal(inkling.loaded, false);

			const gemma = configOf(scan.models, "gemma4-26b");
			assert.equal(gemma.contextWindow, 262144);
			assert.equal(gemma.loaded, false);

			// Bug #4: cold unloaded Basalt with llama-swap synthetic ["text"] leaves vision null so qwen4 family gives vision: true.
			const qwen4 = configOf(scan.models, "qwen4-35b");
			assert.equal(qwen4.serverType, "Basalt");
			assert.equal(qwen4.vision, null);
			const resolved4 = resolveModel({}, qwen4, registry, scan.serverType);
			assert.equal(resolved4.vision, true);
			assert.equal(resolved4.visionSource, "family");
			assert.deepEqual(resolved4.input, ["text", "image"]);
		},
	);
});

test("mixed llama-swap: non-router /props with multiple upstream models applies only to the matching model", async () => {
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [
					{ id: "model-a", owned_by: "llama-swap", meta: { llamaswap: { modelID: "llamacpp", type: "alias" } } },
					{ id: "model-b", owned_by: "llama-swap", meta: { llamaswap: { modelID: "llamacpp", type: "alias" } } },
				],
			},
			"/running": fixture("llamaswap-running.json"),
			"/upstream/llamacpp/v1/models": {
				object: "list",
				data: [
					{ id: "model-a", owned_by: "llamacpp", status: { value: "loaded", args: ["--ctx-size", "32768"] } },
					{ id: "model-b", owned_by: "llamacpp", status: { value: "unloaded", args: ["--ctx-size", "8192"] } },
				],
			},
			"/upstream/llamacpp/props": {
				model_alias: "model-a",
				default_generation_settings: { n_ctx: 65536 },
				modalities: { vision: true },
			},
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			const a = configOf(scan.models, "model-a");
			const b = configOf(scan.models, "model-b");
			assert.equal(a.contextWindow, 65536);
			assert.equal(a.vision, true);
			// Bug #3: model-b must NOT receive model-a's /props; it gets its own upstream /v1/models entry.
			assert.equal(b.contextWindow, 8192);
			assert.equal(b.vision, null);
			assert.equal(b.loaded, false);
		},
	);
});

test("mixed llama-swap: ready llama.cpp router falls back to /upstream/<member>/models when /v1/models omits unloaded aliases", async () => {
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [
					{
						id: "llamacpp",
						owned_by: "llama-swap",
						meta: { llamaswap: { aliases: ["qwen3.8-27b", "gemma4-26b"], type: "model" } },
						status: { value: "loaded" },
					},
					{
						id: "qwen3.8-27b",
						owned_by: "llama-swap",
						meta: { llamaswap: { modelID: "llamacpp", type: "alias" } },
						status: { value: "loaded" },
					},
					{
						id: "gemma4-26b",
						owned_by: "llama-swap",
						meta: { llamaswap: { modelID: "llamacpp", type: "alias" } },
						status: { value: "loaded" },
					},
					{
						id: "basalt-qwen4",
						owned_by: "llama-swap",
						meta: { llamaswap: { aliases: ["qwen4-35b"], type: "model" } },
						status: { value: "unloaded" },
					},
				],
			},
			"/running": fixture("llamaswap-running.json"),
			// Upstream /v1/models lists only the loaded model.
			"/upstream/llamacpp/v1/models": {
				object: "list",
				data: [
					{
						id: "qwen3.8-27b",
						owned_by: "llamacpp",
						status: { value: "loaded", args: ["--ctx-size", "204800"] },
					},
				],
			},
			"/upstream/llamacpp/props": { role: "router" },
			// Native /models lists both loaded and unloaded models.
			"/upstream/llamacpp/models": {
				object: "list",
				data: [
					{
						id: "qwen3.8-27b",
						owned_by: "llamacpp",
						status: { value: "loaded", args: ["--ctx-size", "204800"] },
					},
					{
						id: "gemma4-26b",
						owned_by: "llamacpp",
						status: { value: "unloaded", args: ["-c", "131072", "--mmproj", "mm.gguf"] },
					},
				],
			},
			"/upstream/basalt-qwen4/v1/models": 500,
			"/upstream/basalt-qwen4/models": 500,
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "llama-swap");
			assert.equal(scan.enrichment, "ok");
			assert.deepEqual(server.requests.sort(), [
				"GET /running",
				"GET /upstream/llamacpp/models",
				"GET /upstream/llamacpp/props",
				"GET /upstream/llamacpp/v1/models",
				"GET /v1/models",
			]);
			const qwen = configOf(scan.models, "qwen3.8-27b");
			assert.equal(qwen.contextWindow, 204800);
			assert.equal(qwen.loaded, true);

			const gemma = configOf(scan.models, "gemma4-26b");
			assert.equal(gemma.contextWindow, 131072);
			assert.equal(gemma.vision, true);
			assert.equal(gemma.loaded, false);
		},
	);
});

test("Basalt standalone --lazy: unloaded with is_sleeping=true keeps full metadata and starting/503 preserves cache", async () => {
	// 1. Idle --lazy: /v1/models status=unloaded + /props 200 is_sleeping=true.
	const lazyScan = await withServer(
		{
			"/v1/models": fixture("basalt-lazy-v1-models.json"),
			"/props": fixture("basalt-lazy-props.json"),
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "Basalt");
			assert.equal(scan.enrichment, "ok");
			const cfg = configOf(scan.models, "qwen4-35b");
			assert.equal(cfg.contextWindow, 1000000);
			assert.equal(cfg.vision, true);
			assert.equal(cfg.loaded, false);
			assert.deepEqual(cfg.thinking, {
				thinkingDefault: true,
				preserveThinkingDefault: true,
				reasoningEfforts: ["max", "high", "low"],
			});
			return scan;
		},
	);

	// 2. Boot window (~3.5 s --gpu-plan): /v1/models status=starting + /props 503.
	await withServer(
		{
			"/v1/models": fixture("basalt-starting-v1-models.json"),
			"/props": 503,
		},
		async (server) => {
			const starting = await fetchModels(server.url, undefined, undefined, { previous: lazyScan.models });
			assert.equal(starting.serverType, "Basalt");
			assert.equal(starting.enrichment, "failed");
			const cfg = configOf(starting.models, "qwen4-35b");
			assert.equal(cfg.contextWindow, 1000000);
			assert.equal(cfg.vision, true);
			assert.equal(cfg.loaded, undefined);
			// Cached preserveThinkingDefault=true from earlier /props MUST survive 503.
			assert.deepEqual(cfg.thinking, {
				thinkingDefault: true,
				preserveThinkingDefault: true,
				reasoningEfforts: ["max", "high", "low"],
			});
		},
	);
});

test("Basalt multi-model (--config): probes /props?model=<id> per model instead of only plain /props", async () => {
	await withServer(
		{
			"/v1/models": fixture("basalt-multi-v1-models.json"),
			"/props": fixture("basalt-props.json"),
			"/props?model=qwen4-35b": fixture("basalt-props.json"),
			"/props?model=gemma4-26b": fixture("basalt-multi-props-gemma4.json"),
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "Basalt");
			assert.equal(scan.enrichment, "ok");
			assert.deepEqual(server.requests.sort(), [
				"GET /props?model=gemma4-26b",
				"GET /props?model=qwen4-35b",
				"GET /v1/models",
			]);

			const qwen = configOf(scan.models, "qwen4-35b");
			assert.equal(qwen.contextWindow, 1000000);
			assert.equal(qwen.vision, true);
			assert.equal(qwen.loaded, true);
			assert.equal(qwen.thinking?.preserveThinkingDefault, true);
			const resolvedQwen = resolveModel({}, qwen, registry, "Basalt");
			assert.deepEqual(resolvedQwen.baseLevelParams?.high?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "high",
				preserve_reasoning: true,
			});

			const gemma = configOf(scan.models, "gemma4-26b");
			assert.equal(gemma.contextWindow, 262144);
			assert.equal(gemma.vision, true);
			assert.equal(gemma.loaded, false);
			assert.equal(gemma.thinking?.preserveThinkingDefault, null);
			const resolvedGemma = resolveModel({}, gemma, registry, "Basalt");
			assert.deepEqual(resolvedGemma.levelMap?.offered, ["off", "high"]);
			assert.deepEqual(resolvedGemma.baseLevelParams?.high?.chat_template_kwargs, {
				enable_thinking: true,
			});
		},
	);
});

test("llama-swap cold metadata (issue #264): reads meta.llamaswap for unloaded model + alias without waking, live ready overrides", async () => {
	// 1. Cold scan (nothing running): zero /upstream/* probes, full metadata from meta.llamaswap.
	await withServer(
		{
			"/v1/models": fixture("llamaswap-v1-models-metadata-cold.json"),
			"/running": { running: [] },
			"/upstream/basalt-qwen4/v1/models": 500,
			"/upstream/basalt-qwen4/props": 500,
			"/upstream/custom-text-member/v1/models": 500,
		},
		async (server) => {
			const cold = await fetchModels(server.url);
			assert.equal(cold.serverType, "llama-swap");
			assert.equal(cold.enrichment, "none");
			assert.deepEqual(server.requests.sort(), ["GET /running", "GET /v1/models"]);

			for (const id of ["basalt-qwen4", "qwen4-35b"]) {
				const cfg = configOf(cold.models, id);
				assert.equal(cfg.serverType, "Basalt", id);
				assert.equal(cfg.contextWindow, 1000000, id);
				assert.equal(cfg.vision, true, id);
				assert.deepEqual(cfg.thinking, {
					thinkingDefault: true,
					preserveThinkingDefault: undefined,
					reasoningEfforts: ["max", "high", "low"],
				});
				// Even with source.defaultContextWindow=128000, server metadata 1M wins.
				const resolved = resolveModel({ defaultContextWindow: 128000 }, cfg, registry, cold.serverType);
				assert.equal(resolved.contextWindow, 1000000, id);
				assert.equal(resolved.contextWindowSource, "server", id);
				assert.equal(resolved.vision, true, id);
			}

			// Alias without duplicated fields inherits from parent type="model" meta.llamaswap.
			const plain = configOf(cold.models, "my-plain-chat");
			assert.equal(plain.serverType, "llama.cpp");
			assert.equal(plain.contextWindow, 65536);
			assert.equal(plain.vision, false);
		},
	);

	// 2. When member is ready, live /upstream/<member>/* takes highest priority over static meta.llamaswap.
	await withServer(
		{
			"/v1/models": fixture("llamaswap-v1-models-metadata-cold.json"),
			"/running": fixture("llamaswap-running-basalt.json"),
			"/upstream/basalt-qwen4/v1/models": fixture("basalt-v1-models.json"),
			"/upstream/basalt-qwen4/props": {
				...fixture("basalt-props.json"),
				default_generation_settings: { n_ctx: 524288 },
			},
			"/upstream/custom-text-member/v1/models": 500,
		},
		async (server) => {
			const ready = await fetchModels(server.url);
			assert.equal(ready.enrichment, "ok");
			assert.deepEqual(server.requests.sort(), [
				"GET /running",
				"GET /upstream/basalt-qwen4/props",
				"GET /upstream/basalt-qwen4/v1/models",
				"GET /v1/models",
			]);
			const qwen4 = configOf(ready.models, "qwen4-35b");
			// Live /props n_ctx (524288) + preserve_reasoning (true) win over static meta.llamaswap (1000000).
			assert.equal(qwen4.contextWindow, 524288);
			assert.equal(qwen4.thinking?.preserveThinkingDefault, true);
			assert.equal(qwen4.loaded, true);

			// Unloaded sibling still uses meta.llamaswap with zero upstream requests.
			const plain = configOf(ready.models, "my-plain-chat");
			assert.equal(plain.serverType, "llama.cpp");
			assert.equal(plain.contextWindow, 65536);
		},
	);
});

// ---------------------------------------------------------------------------
// Passive cache enrichment (Ollama, LM Studio, Basalt, restoreEnrichment)
// ---------------------------------------------------------------------------

test("Ollama /api/ps passive cache enrichment extracts sizeBytes, sizeVramBytes, expiresAt with zero extra requests", async () => {
	await withServer(ollamaRoutes("ollama-api-ps-after-qwen.json"), async (server) => {
		const scan = await fetchModels(server.url);
		assert.deepEqual(server.requests.sort(), ["GET /api/ps", "GET /api/tags", "GET /v1/models"]);
		const qwen = configOf(scan.models, QWEN_OLLAMA);
		assert.deepEqual(qwen.cache, {
			sizeBytes: 18968865668,
			sizeVramBytes: 18968865668,
			expiresAt: "2026-11-27T18:28:25.666094292-03:00",
		});
		// Unloaded model has no /api/ps cache entry.
		assert.equal(configOf(scan.models, "gemma4-e4b:latest").cache, undefined);
	});
});

test("LM Studio /api/v1/models loaded_instances[] passive cache enrichment extracts KV & TTL config", async () => {
	const routes: Routes = { "/api/v1/models": fixture("lmstudio-api-v1-models-qwen-loaded.json") };
	const models = (fixture("lmstudio-v1-models.json").data as Json[]).map((model) => ({ ...model }));
	await withServer(routes, async (server) => {
		assert.equal(await enrichModels(server.url, undefined, "LM Studio", models), "ok");
		assert.deepEqual(server.requests.sort(), ["GET /api/v0/models", "GET /api/v1/models"]);
	});
	const qwen = configOf(models, QWEN_LMSTUDIO);
	assert.deepEqual(qwen.cache, {
		kvOffloadToGpu: true,
		flashAttention: true,
		parallel: 4,
		contextCheckpoints: 32,
		remainingTtlSeconds: 3600,
		loadedEngine: "llama.cpp",
	});
	assert.equal(configOf(models, "gemma-4-e4b-it@q4_k_xl").cache, undefined);
});

test("restoreEnrichment merges nested cache fields additively on failed native calls", async () => {
	// Direct unit check: new scan cache field wins, untouched old cache fields survive.
	const previous: Json[] = [
		{
			id: "qwen4-35b",
			[ENRICH_KEY]: {
				contextWindow: 1000000,
				loaded: true,
				cache: { kvFormat: "int8", totalSlots: 1, engineVersion: "0.8.0" },
			} satisfies ModelEnrichment,
		},
	];
	const current: Json[] = [
		{
			id: "qwen4-35b",
			[ENRICH_KEY]: {
				cache: { kvFormat: "nvfp4", kvSupported: ["fp16", "int8", "nvfp4"] },
			} satisfies ModelEnrichment,
		},
	];
	restoreEnrichment(current, previous);
	assert.deepEqual((current[0][ENRICH_KEY] as ModelEnrichment).cache, {
		kvFormat: "nvfp4",
		kvSupported: ["fp16", "int8", "nvfp4"],
		totalSlots: 1,
		engineVersion: "0.8.0",
	});

	// End-to-end Basalt boot 503 preserves /props cache fields (totalSlots, engineVersion) from earlier scan.
	const initial = await withServer(
		{
			"/v1/models": fixture("basalt-v1-models.json"),
			"/props": fixture("basalt-props.json"),
		},
		(server) => fetchModels(server.url),
	);
	assert.deepEqual(configOf(initial.models, "qwen4-35b").cache, {
		kvFormat: "int8",
		kvSupported: ["fp16", "int8", "nvfp4", "k8v4", "k8v5"],
		totalSlots: 1,
		engineVersion: "0.8.0",
	});
	await withServer(
		{
			"/v1/models": fixture("basalt-starting-v1-models.json"),
			"/props": 503,
		},
		async (server) => {
			const duringBoot = await fetchModels(server.url, undefined, undefined, { previous: initial.models });
			assert.equal(duringBoot.enrichment, "failed");
			assert.deepEqual(configOf(duringBoot.models, "qwen4-35b").cache, {
				kvFormat: "int8",
				kvSupported: ["fp16", "int8", "nvfp4", "k8v4", "k8v5"],
				totalSlots: 1,
				engineVersion: "0.8.0",
			});
		},
	);
});

// ---------------------------------------------------------------------------
// fetchDoctorCacheTelemetry (read-only, fail-closed L019)
// ---------------------------------------------------------------------------

test("fetchDoctorCacheTelemetry: oMLX probes /api/status with Bearer auth and NEVER calls /admin/api/stats", async () => {
	const seen: { path: string; auth?: string }[] = [];
	const server = createServer((req, res) => {
		seen.push({ path: req.url ?? "", auth: req.headers.authorization });
		if (req.url === "/api/status") {
			if (req.headers.authorization !== "Bearer omlx-secret-token") {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					status: "ok",
					cache_efficiency: 96.7,
					total_cached_tokens: 118_100_000,
					total_prompt_tokens: 122_100_000,
					avg_prefill_tps: 764.9,
				}),
			);
			return;
		}
		res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "forbidden endpoint" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		const telemetry = await fetchDoctorCacheTelemetry({
			name: "mac-m3",
			baseUrl: `http://127.0.0.1:${port}`,
			apiKey: "omlx-secret-token",
			serverType: "oMLX",
		});
		assert.deepEqual(telemetry, {
			engine: "oMLX",
			cacheEfficiency: 96.7,
			cachedTokens: 118_100_000,
			promptTokens: 122_100_000,
			avgPrefillTps: 764.9,
		});
		assert.deepEqual(seen, [{ path: "/api/status", auth: "Bearer omlx-secret-token" }]);
		assert.equal(seen.some((r) => r.path.includes("/admin")), false);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("fetchDoctorCacheTelemetry: Basalt direct probes /v1/status", async () => {
	await withServer(
		{
			"/v1/status": {
				context: { elastic_kv_ceiling: 1_000_000 },
				concurrency: { serving: 1, preemptions: 2 },
				last_timings: { cache_n: 24576 },
			},
		},
		async (server) => {
			const telemetry = await fetchDoctorCacheTelemetry({
				name: "basalt",
				baseUrl: server.url,
				serverType: "Basalt",
			});
			assert.deepEqual(telemetry, {
				engine: "Basalt",
				elasticKvCeiling: 1_000_000,
				serving: 1,
				preemptions: 2,
				lastCacheN: 24576,
			});
			assert.deepEqual(server.requests, ["GET /v1/status"]);
		},
	);
});

test("fetchDoctorCacheTelemetry: llama.cpp probes /slots ONLY when endpointSlots === true", async () => {
	await withServer(
		{
			"/slots": [
				{ id: 0, is_processing: false, n_prompt_tokens_cache: 12000 },
				{ id: 1, is_processing: true, n_prompt_tokens_cache: 6432 },
			] as unknown as Json,
		},
		async (server) => {
			// Without endpointSlots=true -> ZERO requests.
			const skipped = await fetchDoctorCacheTelemetry({
				name: "llama",
				baseUrl: server.url,
				serverType: "llama.cpp",
				cachedModels: [{ id: "qwen", [ENRICH_KEY]: { cache: { totalSlots: 2, endpointSlots: false } } }],
			});
			assert.equal(skipped, undefined);
			assert.deepEqual(server.requests, []);

			// With endpointSlots=true -> probes GET /slots.
			const live = await fetchDoctorCacheTelemetry({
				name: "llama",
				baseUrl: server.url,
				serverType: "llama.cpp",
				cachedModels: [{ id: "qwen", [ENRICH_KEY]: { cache: { totalSlots: 2, endpointSlots: true } } }],
			});
			assert.deepEqual(live, {
				engine: "llama.cpp",
				slotCount: 2,
				busySlots: 1,
				cachedTokens: 18432,
			});
			assert.deepEqual(server.requests, ["GET /slots"]);
		},
	);
});

test("fetchDoctorCacheTelemetry: STRICT L019 fail-closed for /upstream/<member> URLs", async () => {
	// 1. Idle member -> ZERO requests to /upstream/*.
	await withServer(
		{
			"/running": fixture("llamaswap-running.json"), // only llamacpp ready
			"/upstream/basalt-qwen4/v1/status": { context: { elastic_kv_ceiling: 1_000_000 } },
		},
		async (server) => {
			const res = await fetchDoctorCacheTelemetry({
				name: "desk-basalt",
				baseUrl: `${server.url}/upstream/basalt-qwen4`,
				serverType: "Basalt",
			});
			assert.equal(res, undefined);
			assert.deepEqual(server.requests, ["GET /running"]);
		},
	);

	// 2. Failing /running -> fail closed, ZERO requests to /upstream/*.
	await withServer(
		{
			"/running": 500,
			"/upstream/basalt-qwen4/v1/status": { context: { elastic_kv_ceiling: 1_000_000 } },
		},
		async (server) => {
			const res = await fetchDoctorCacheTelemetry({
				name: "desk-basalt",
				baseUrl: `${server.url}/upstream/basalt-qwen4`,
				serverType: "Basalt",
			});
			assert.equal(res, undefined);
			assert.deepEqual(server.requests, ["GET /running"]);
		},
	);

	// 3. Ready member -> probes /upstream/basalt-qwen4/v1/status.
	await withServer(
		{
			"/running": fixture("llamaswap-running-basalt.json"),
			"/upstream/basalt-qwen4/v1/status": {
				context: { elastic_kv_ceiling: 1_000_000 },
				concurrency: { serving: 0, preemptions: 0 },
				last_timings: { cache_n: 8192 },
			},
		},
		async (server) => {
			const res = await fetchDoctorCacheTelemetry({
				name: "desk-basalt",
				baseUrl: `${server.url}/upstream/basalt-qwen4`,
				serverType: "Basalt",
			});
			assert.deepEqual(res, {
				engine: "Basalt",
				elasticKvCeiling: 1_000_000,
				serving: 0,
				preemptions: 0,
				lastCacheN: 8192,
			});
			assert.deepEqual(server.requests, ["GET /running", "GET /upstream/basalt-qwen4/v1/status"]);
		},
	);
});

test("fetchDoctorCacheTelemetry: STRICT L019 fail-closed for mixed llama-swap sources", async () => {
	const cachedModels: Json[] = [
		{
			id: "qwen4-35b",
			owned_by: "llama-swap",
			meta: { llamaswap: { modelID: "basalt-qwen4", type: "alias" } },
			[ENRICH_KEY]: { serverType: "Basalt" },
		},
		{
			id: "qwen3.8-27b",
			owned_by: "llama-swap",
			meta: { llamaswap: { modelID: "llamacpp", type: "alias" } },
			[ENRICH_KEY]: { serverType: "llama.cpp", cache: { endpointSlots: true } },
		},
	];

	// 1. Only basalt-qwen4 is ready -> probes ONLY basalt-qwen4/v1/status, NEVER llamacpp/slots.
	await withServer(
		{
			"/running": fixture("llamaswap-running-basalt.json"),
			"/upstream/basalt-qwen4/v1/status": {
				context: { elastic_kv_ceiling: 1_000_000 },
				concurrency: { serving: 0, preemptions: 1 },
				last_timings: { cache_n: 4096 },
			},
			"/upstream/llamacpp/slots": 500,
		},
		async (server) => {
			const res = await fetchDoctorCacheTelemetry({
				name: "Desktop",
				baseUrl: server.url,
				serverType: "llama-swap",
				cachedModels,
			});
			assert.deepEqual(res, {
				engine: "Basalt",
				member: "basalt-qwen4",
				elasticKvCeiling: 1_000_000,
				serving: 0,
				preemptions: 1,
				lastCacheN: 4096,
			});
			assert.deepEqual(server.requests, ["GET /running", "GET /upstream/basalt-qwen4/v1/status"]);
		},
	);

	// 2. Only llamacpp is ready (endpointSlots=true) -> probes ONLY llamacpp/slots, NEVER basalt-qwen4.
	await withServer(
		{
			"/running": fixture("llamaswap-running.json"),
			"/upstream/llamacpp/slots": [{ id: 0, is_processing: false, n_prompt_tokens_cache: 9000 }] as unknown as Json,
			"/upstream/basalt-qwen4/v1/status": 500,
		},
		async (server) => {
			const res = await fetchDoctorCacheTelemetry({
				name: "Desktop",
				baseUrl: server.url,
				serverType: "llama-swap",
				cachedModels,
			});
			assert.deepEqual(res, {
				engine: "llama.cpp",
				member: "llamacpp",
				slotCount: 1,
				busySlots: 0,
				cachedTokens: 9000,
			});
			assert.deepEqual(server.requests, ["GET /running", "GET /upstream/llamacpp/slots"]);
		},
	);

	// 3. Nothing running -> ZERO /upstream/* calls.
	await withServer(
		{
			"/running": { running: [] },
			"/upstream/basalt-qwen4/v1/status": 500,
			"/upstream/llamacpp/slots": 500,
		},
		async (server) => {
			const res = await fetchDoctorCacheTelemetry({
				name: "Desktop",
				baseUrl: server.url,
				serverType: "llama-swap",
				cachedModels,
			});
			assert.equal(res, undefined);
			assert.deepEqual(server.requests, ["GET /running"]);
		},
	);
});

test("fetchDoctorCacheTelemetry: never throws on timeout, network error or HTTP 500", async () => {
	assert.equal(
		await fetchDoctorCacheTelemetry({ name: "down", baseUrl: "http://127.0.0.1:1", serverType: "oMLX" }),
		undefined,
	);
	await withServer({ "/api/status": 500 }, async (server) => {
		assert.equal(
			await fetchDoctorCacheTelemetry({ name: "err", baseUrl: server.url, serverType: "oMLX" }),
			undefined,
		);
	});
	const silent = await silentServer();
	try {
		assert.equal(
			await fetchDoctorCacheTelemetry(
				{ name: "slow", baseUrl: silent.url, serverType: "Basalt" },
				{ timeoutMs: 50 },
			),
			undefined,
		);
	} finally {
		await silent.close();
	}
});

// ---------------------------------------------------------------------------
// Splash standalone + behind llama-swap (detection, reasoning modes, telemetry)
// ---------------------------------------------------------------------------

test("Splash: detectServerType recognizes Server: Splash and owned_by: splash BEFORE the colon Ollama heuristic", () => {
	const ggufModel = { id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL", owned_by: "splash" };
	assert.equal(detectServerType(new Headers({ server: "Splash" }), [{ id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL" }]), "Splash");
	// Behind a reverse proxy that strips Server: Splash, owned_by: "splash" still beats id.includes(":") -> Ollama.
	assert.equal(detectServerType(new Headers({ server: "nginx" }), [ggufModel]), "Splash");
	assert.equal(detectServerType(new Headers(), [ggufModel]), "Splash");
});

test("Splash: Qwen4 multi-effort, Qwen3.6 toggle-only, Inkling-2-Mini (reasoning_switch: false), and NO_REASONING resolution", async () => {
	// 1. Qwen4 multi-effort with reasoning_switch: true
	await withServer(
		{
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
			"/status": {
				ready: true,
				capabilities: { max_context_tokens: 1048576 },
				vision: true,
				reasoning_switch: true,
				chat_template: { later_system: "native", later_tools: "in_place" },
				weights: { released: false, restoring: false },
			},
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			assert.equal(scan.serverType, "Splash");
			assert.equal(scan.enrichment, "ok");
			const cfg = configOf(scan.models, "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL");
			const resolved = resolveModel({}, cfg, registry, scan.serverType);
			assert.equal(resolved.family?.id, "qwen4");
			assert.equal(resolved.contextWindow, 1048576);
			assert.equal(resolved.vision, true);
			assert.deepEqual(resolved.input, ["text", "image"]);
			assert.equal(resolved.reasoning, true);
			assert.equal(resolved.reasoningSource, "server");
			assert.deepEqual(resolved.thinking, {
				toggle: true,
				efforts: ["low", "high", "xhigh"],
				preserveThinking: true,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(resolved.baseLevelParams?.off?.chat_template_kwargs, {
				enable_thinking: false,
				preserve_thinking: true,
			});
			assert.deepEqual(resolved.baseLevelParams?.low?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "low",
				preserve_thinking: true,
			});
			assert.deepEqual(resolved.baseLevelParams?.medium?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "high",
				preserve_thinking: true,
			});
			assert.deepEqual(resolved.baseLevelParams?.max?.chat_template_kwargs, {
				enable_thinking: true,
				reasoning_effort: "xhigh",
				preserve_thinking: true,
			});
			assert.equal(resolved.baseLevelParams?.off?.reasoning_effort, undefined);
		},
	);

	// 2. Qwen3.6 toggle-only (thinks: true, efforts: [])
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [
					{
						id: "Qwen3.6-35B-A3B",
						owned_by: "splash",
						context_length: 262144,
						vision: true,
						reasoning: { thinks: true, efforts: [], default: null },
					},
				],
			},
			"/status": { ready: true, reasoning_switch: true, chat_template: { later_system: "patched" } },
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			const resolved = resolveModel({}, configOf(scan.models, "Qwen3.6-35B-A3B"), registry, scan.serverType);
			assert.equal(resolved.reasoning, true);
			assert.deepEqual(resolved.thinking, {
				toggle: true,
				efforts: [],
				preserveThinking: true,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(resolved.levelMap?.offered, ["off", "high"]);
			assert.deepEqual(resolved.baseLevelParams?.off?.chat_template_kwargs, {
				enable_thinking: false,
				preserve_thinking: true,
			});
			assert.deepEqual(resolved.baseLevelParams?.high?.chat_template_kwargs, {
				enable_thinking: true,
				preserve_thinking: true,
			});
		},
	);

	// 3. Inkling-2-Mini on Splash (reasoning_switch: false -> no enable_thinking toggle; off sends reasoning_effort: "none")
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [
					{
						id: "Inkling-2-Mini",
						owned_by: "splash",
						context_length: 1010000,
						vision: true,
						reasoning: {
							thinks: true,
							efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
							default: "high",
						},
					},
				],
			},
			"/status": { ready: true, reasoning_switch: false, chat_template: { later_system: "native" } },
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			const resolved = resolveModel({}, configOf(scan.models, "Inkling-2-Mini"), registry, scan.serverType);
			assert.equal(resolved.family?.id, "inkling2-mini");
			assert.equal(resolved.reasoning, true);
			assert.deepEqual(resolved.thinking, {
				toggle: false,
				efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
				preserveThinking: false,
				defaultOn: true,
				source: "server",
			});
			assert.deepEqual(resolved.baseLevelParams?.off?.chat_template_kwargs, { reasoning_effort: "none" });
			assert.deepEqual(resolved.baseLevelParams?.low?.chat_template_kwargs, { reasoning_effort: "low" });
			assert.deepEqual(resolved.baseLevelParams?.max?.chat_template_kwargs, { reasoning_effort: "max" });
		},
	);

	// 4. NO_REASONING (even on a Qwen4 model ID locked with --reasoning-effort) must NOT fall back to family thinking!
	await withServer(
		{
			"/v1/models": {
				object: "list",
				data: [
					{
						id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
						owned_by: "splash",
						context_length: 262144,
						vision: false,
						reasoning: { thinks: null, efforts: [], default: null },
					},
				],
			},
			"/status": { ready: true, reasoning_switch: false, chat_template: { later_system: "native" } },
		},
		async (server) => {
			const scan = await fetchModels(server.url);
			const resolved = resolveModel(
				{},
				configOf(scan.models, "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL"),
				registry,
				scan.serverType,
			);
			assert.equal(resolved.family?.id, "qwen4");
			assert.equal(resolved.reasoning, false);
			assert.equal(resolved.reasoningSource, "server");
			assert.deepEqual(resolved.thinking, {
				toggle: false,
				efforts: [],
				preserveThinking: false,
				defaultOn: true,
				source: "server",
			});
			assert.equal(resolved.baseThinkingLevelMap, undefined);
			assert.equal(resolved.baseLevelParams?.off?.chat_template_kwargs, undefined);
			assert.equal(resolved.baseLevelParams?.high?.chat_template_kwargs, undefined);
		},
	);
});

test("fetchDoctorCacheTelemetry: Splash direct probes GET /status with Bearer auth and respects L019 fail-closed behind llama-swap", async () => {
	const seen: Array<{ path: string; auth?: string }> = [];
	const server = createServer((req, res) => {
		const path = req.url ?? "";
		seen.push({ path, auth: req.headers.authorization });
		if (path === "/status") {
			res.writeHead(200, { "content-type": "application/json", server: "Splash" });
			res.end(
				JSON.stringify({
					ready: true,
					cache: {
						token_hit_rate: 0.885,
						reused_tokens: 14200,
						prompt_tokens: 16000,
						reused_disk_tokens: 3100,
					},
					metrics: {
						prefill_tokens_per_second: 720.4,
						decode_tokens_per_second: 84.2,
						draft_acceptance_rate: 0.764,
					},
					disk: {
						used_bytes: 4.5 * 1024 ** 3,
						capacity_bytes: 32 * 1024 ** 3,
						writes_gated: "daily_cap",
					},
					scheduler: { prefilling: 1, decoding: 1, queued: 0 },
					gpu_share: { percent: 85 },
					memory_pressure: "warn",
					thermal_state: "serious",
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		const telemetry = await fetchDoctorCacheTelemetry({
			name: "splash-local",
			baseUrl: `http://127.0.0.1:${port}`,
			apiKey: "splash-secret-key",
			serverType: "Splash",
		});
		assert.deepEqual(telemetry, {
			engine: "Splash",
			cacheEfficiency: 88.5,
			cachedTokens: 14200,
			promptTokens: 16000,
			diskCachedTokens: 3100,
			avgPrefillTps: 720.4,
			avgDecodeTps: 84.2,
			draftAcceptanceRate: 0.764,
			diskUsedBytes: 4.5 * 1024 ** 3,
			diskCapacityBytes: 32 * 1024 ** 3,
			diskWritesGated: "daily_cap",
			serving: 2,
			gpuSharePercent: 85,
			memoryPressure: "warn",
			thermalState: "serious",
		});
		assert.deepEqual(seen, [{ path: "/status", auth: "Bearer splash-secret-key" }]);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	// Strict L019 fail-closed when Splash is behind /upstream/<member> and not running
	await withServer(
		{
			"/running": fixture("llamaswap-running.json"), // only llamacpp ready
			"/upstream/splash-qwen4/status": { cache: { token_hit_rate: 0.9 } },
		},
		async (srv) => {
			const blocked = await fetchDoctorCacheTelemetry({
				name: "swap-splash",
				baseUrl: `${srv.url}/upstream/splash-qwen4`,
				serverType: "Splash",
			});
			assert.equal(blocked, undefined);
			assert.deepEqual(srv.requests, ["GET /running"]);
		},
	);

	// Ready Splash member in mixed llama-swap probes /upstream/splash-qwen4/status
	await withServer(
		{
			"/running": { running: [{ model: "splash-qwen4", state: "ready" }] },
			"/upstream/splash-qwen4/status": {
				cache: { token_hit_rate: 0.75, reused_tokens: 6000, prompt_tokens: 8000 },
				disk: { used_bytes: 2 * 1024 ** 3, capacity_bytes: 16 * 1024 ** 3, writes_gated: "no" },
			},
		},
		async (srv) => {
			const live = await fetchDoctorCacheTelemetry({
				name: "swap-root",
				baseUrl: srv.url,
				serverType: "llama-swap",
				cachedModels: [
					{
						id: "qwen4-splash",
						owned_by: "llama-swap",
						meta: { llamaswap: { modelID: "splash-qwen4", type: "alias" } },
						[ENRICH_KEY]: { serverType: "Splash" },
					},
				],
			});
			assert.deepEqual(live, {
				engine: "Splash",
				member: "splash-qwen4",
				cacheEfficiency: 75,
				cachedTokens: 6000,
				promptTokens: 8000,
				diskUsedBytes: 2 * 1024 ** 3,
				diskCapacityBytes: 16 * 1024 ** 3,
				diskWritesGated: "no",
			});
			assert.deepEqual(srv.requests, ["GET /running", "GET /upstream/splash-qwen4/status"]);
		},
	);
});

// ---------------------------------------------------------------------------
// Prometheus /metrics parser and vLLM / SGLang doctor telemetry
// ---------------------------------------------------------------------------

test("parsePrometheusMetric reads exact metric names, handles labels/timestamps, ignores comments/NaN, and sums or averages", () => {
	const sample = [
		"# HELP vllm:prefix_cache_hits_total Prefix cache hits",
		"# TYPE vllm:prefix_cache_hits_total counter",
		'vllm:prefix_cache_hits_total{engine="0",model_name="a}b"} 1200.5 1734614400000',
		'vllm:prefix_cache_hits_total{engine="1",model_name="Qwen/Qwen3"} 799.5',
		'vllm:prefix_cache_hits_total_created{engine="0"} 1734600000',
		"vllm:kv_cache_usage_perc{engine=\"0\"} 0.40",
		"vllm:kv_cache_usage_perc{engine=\"1\"} 0.60",
		"vllm:num_requests_running 3",
		"vllm:broken_gauge NaN",
		"vllm:inf_gauge +Inf",
	].join("\n");

	assert.equal(parsePrometheusMetric(sample, "vllm:prefix_cache_hits_total"), 2000);
	assert.equal(parsePrometheusMetric(sample, "vllm:kv_cache_usage_perc", "avg"), 0.5);
	assert.equal(parsePrometheusMetric(sample, "vllm:kv_cache_usage_perc", "sum"), 1.0);
	assert.equal(parsePrometheusMetric(sample, "vllm:num_requests_running"), 3);
	assert.equal(parsePrometheusMetric(sample, "vllm:broken_gauge"), undefined);
	assert.equal(parsePrometheusMetric(sample, "vllm:inf_gauge"), undefined);
	assert.equal(parsePrometheusMetric(sample, "vllm:nonexistent"), undefined);
});

test("fetchDoctorCacheTelemetry parses vLLM and SGLang Prometheus /metrics with Bearer auth and L019 fail-closed", async () => {
	const vllmV1Metrics = [
		"# TYPE vllm:prefix_cache_hits_total counter",
		'vllm:prefix_cache_hits_total{engine="0"} 8250',
		'vllm:prefix_cache_queries_total{engine="0"} 10000',
		'vllm:kv_cache_usage_perc{engine="0"} 0.412',
		'vllm:num_requests_running{engine="0"} 2',
	].join("\n");
	const vllmV0Metrics = [
		'vllm:gpu_prefix_cache_hit_rate{model_name="m"} 0.75',
		'vllm:gpu_cache_usage_perc{model_name="m"} 0.55',
		'vllm:num_requests_running{model_name="m"} 1',
	].join("\n");
	const vllmGpuCounterMetrics = [
		'vllm:gpu_prefix_cache_hits_total{engine="0"} 600',
		'vllm:gpu_prefix_cache_queries_total{engine="0"} 1000',
		'vllm:kv_cache_usage_perc{engine="0"} 0.25',
		'vllm:num_requests_running{engine="0"} 1',
	].join("\n");
	const sglangMetrics = [
		'sglang:cache_hit_rate{tp_rank="0"} 0.90',
		'sglang:cache_hit_rate{tp_rank="1"} 0.80',
		'sglang:token_usage{tp_rank="0"} 0.35',
		'sglang:num_running_reqs{tp_rank="0"} 4',
	].join("\n");

	const seen: Array<{ path: string; auth?: string }> = [];
	const srv: Server = createServer((req, res) => {
		seen.push({ path: req.url ?? "", auth: req.headers.authorization });
		if (req.url === "/vllm-v1/metrics") {
			res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
			res.end(vllmV1Metrics);
			return;
		}
		if (req.url === "/vllm-v0/metrics") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(vllmV0Metrics);
			return;
		}
		if (req.url === "/vllm-gpu-counters/metrics") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(vllmGpuCounterMetrics);
			return;
		}
		if (req.url === "/sglang/metrics") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(sglangMetrics);
			return;
		}
		if (req.url === "/running") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ running: [{ model: "sglang-main", state: "ready" }] }));
			return;
		}
		if (req.url === "/upstream/sglang-main/metrics") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(sglangMetrics);
			return;
		}
		res.writeHead(404);
		res.end("not found");
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const { port } = srv.address() as AddressInfo;
	const base = `http://127.0.0.1:${port}`;
	try {
		// Direct vLLM V1 with Bearer auth
		const v1 = await fetchDoctorCacheTelemetry({
			name: "vllm-v1",
			baseUrl: `${base}/vllm-v1`,
			apiKey: "vllm-secret",
			serverType: "vLLM",
		});
		assert.deepEqual(v1, {
			engine: "vLLM",
			cacheHitPct: 82.5,
			kvUsagePct: 41.2,
			runningRequests: 2,
		});
		assert.deepEqual(seen[0], { path: "/vllm-v1/metrics", auth: "Bearer vllm-secret" });

		// Direct vLLM V0 fallback metrics
		const v0 = await fetchDoctorCacheTelemetry({
			name: "vllm-v0",
			baseUrl: `${base}/vllm-v0`,
			serverType: "vLLM",
		});
		assert.deepEqual(v0, {
			engine: "vLLM",
			cacheHitPct: 75,
			kvUsagePct: 55,
			runningRequests: 1,
		});

		// Direct vLLM V1 gpu_prefix_cache_*_total counter variant
		const vGpu = await fetchDoctorCacheTelemetry({
			name: "vllm-gpu-counters",
			baseUrl: `${base}/vllm-gpu-counters`,
			serverType: "vLLM",
		});
		assert.deepEqual(vGpu, {
			engine: "vLLM",
			cacheHitPct: 60,
			kvUsagePct: 25,
			runningRequests: 1,
		});

		// Direct SGLang
		const sg = await fetchDoctorCacheTelemetry({
			name: "sglang",
			baseUrl: `${base}/sglang`,
			apiKey: "sglang-secret",
			serverType: "SGLang",
		});
		assert.equal(sg?.engine, "SGLang");
		assert.ok(Math.abs((sg?.cacheHitPct ?? 0) - 85) < 1e-6);
		assert.equal(sg?.kvUsagePct, 35);
		assert.equal(sg?.runningRequests, 4);

		// Strict L019 fail-closed: unloaded vLLM member behind /upstream/vllm-idle gets ZERO /metrics request
		const beforeCount = seen.length;
		const blocked = await fetchDoctorCacheTelemetry({
			name: "swap-vllm",
			baseUrl: `${base}/upstream/vllm-idle`,
			serverType: "vLLM",
		});
		assert.equal(blocked, undefined);
		assert.deepEqual(seen.slice(beforeCount).map((r) => r.path), ["/running"]);

		// Mixed llama-swap with ready SGLang member probes /upstream/sglang-main/metrics
		const swapBefore = seen.length;
		const swapLive = await fetchDoctorCacheTelemetry({
			name: "swap-root",
			baseUrl: base,
			serverType: "llama-swap",
			cachedModels: [
				{
					id: "qwen3-sglang",
					owned_by: "llama-swap",
					meta: { llamaswap: { modelID: "sglang-main", type: "alias" } },
					[ENRICH_KEY]: { serverType: "SGLang" },
				},
			],
		});
		assert.equal(swapLive?.engine, "SGLang");
		assert.equal(swapLive?.member, "sglang-main");
		assert.equal(swapLive?.runningRequests, 4);
		assert.deepEqual(seen.slice(swapBefore).map((r) => r.path), ["/running", "/upstream/sglang-main/metrics"]);
	} finally {
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
});
