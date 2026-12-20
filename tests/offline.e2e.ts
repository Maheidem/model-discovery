import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadBundledFamilies } from "../extensions/family-store.ts";
import { resolveModel } from "../extensions/model-plan.ts";
import { extractModelConfig } from "../extensions/providers.ts";

const extensionPath = fileURLToPath(new URL("../extensions/index.ts", import.meta.url));
const model = { id: "Qwen3.8-27B", owned_by: "omlx", context_window: 262144, max_tokens: 32768 };

type ProviderFixture = Record<string, unknown>;

type Env = Record<string, string>;

/**
 * The environment of one pi run. `PI_MODEL_DISCOVERY_NO_FAMILY_UPDATE=1` stops
 * the family data check at start, so no test calls GitHub. The forced update
 * of `/discover families update` still runs, against `PI_MODEL_DISCOVERY_FAMILIES_URL`.
 */
function piEnvironment(home: string, extra: Env = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PI_MODEL_DISCOVERY_NO_FAMILY_UPDATE: "1", ...extra };
	delete env.NODE_TEST_CONTEXT;
	if (!("PI_MODEL_DISCOVERY_FAMILIES_URL" in extra)) delete env.PI_MODEL_DISCOVERY_FAMILIES_URL;
	if (!("PI_MODEL_DISCOVERY_WIRE_LOG" in extra)) delete env.PI_MODEL_DISCOVERY_WIRE_LOG;
	return env;
}

function makeHome(providers: ProviderFixture[]): { home: string; configPath: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "model-discovery-offline-"));
	const home = join(root, "home");
	const agentDir = join(home, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	const configPath = join(agentDir, "model-discovery.json");
	writeFileSync(configPath, JSON.stringify(providers, null, 2));
	return { home, configPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function runPi(home: string, provider: string): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			"pi",
			["--no-extensions", "-e", extensionPath, "--list-models", provider],
			{ env: piEnvironment(home), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error) {
					reject(new Error(`pi failed: ${error.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
					return;
				}
				resolve({ stdout, stderr });
			},
		);
	});
}

type Level = "off" | "low" | "medium" | "max";
const LEVELS: readonly Level[] = ["off", "low", "medium", "max"];

/** Run pi in print mode with only this extension. */
function runPrint(home: string, args: string[], env: Env = {}): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			"pi",
			[
				"--no-approve",
				"--no-extensions",
				"-e",
				extensionPath,
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--no-context-files",
				"--no-tools",
				"--no-session",
				...args,
			],
			{ env: piEnvironment(home, env), encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
			(error, stdout, stderr) => {
				if (error) {
					reject(new Error(`pi ${args.join(" ")} failed: ${error.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
					return;
				}
				resolve({ stdout, stderr });
			},
		);
		child.stdin?.end();
	});
}

function runInference(
	home: string,
	provider: string,
	modelId: string,
	thinking: Level = "off",
	env: Env = {},
): Promise<{ stdout: string; stderr: string }> {
	return runPrint(home, ["--provider", provider, "--model", modelId, "--thinking", thinking, "--print", "Reply briefly."], env);
}

/** Run one `/discover` command in print mode. No request goes to a model. */
async function runDiscover(home: string, args: string, env: Env = {}): Promise<string> {
	const result = await runPrint(home, ["--print", `/discover ${args}`], env);
	return `${result.stdout}\n${result.stderr}`;
}

function startServer(handler: RequestListener): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
	const server = createServer(handler);
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				reject(new Error("Mock server did not expose a TCP port."));
				return;
			}
			resolve({
				server,
				baseUrl: `http://127.0.0.1:${address.port}`,
				close: () => new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done()))),
			});
		});
	});
}

async function unusedLocalUrl(): Promise<string> {
	const fixture = await startServer((_request, response) => response.end());
	const url = fixture.baseUrl;
	await fixture.close();
	return url;
}

// ---------------------------------------------------------------------------
// One fake server for the request tests
// ---------------------------------------------------------------------------

type Body = Record<string, unknown>;

interface FakeServerOptions {
	/** The `/v1/models` entries. */
	models: Body[];
	/** The `/v1/models/status` entries of an oMLX server. Not set = 404, as an older server. */
	status?: Body[];
	/** The `/props` answer of a llama.cpp server. Not set = 404. */
	props?: Body;
	/** Response headers of `/v1/models`, for example `{ server: "llama.cpp" }`. */
	headers?: Record<string, string>;
	/**
	 * More GET routes: the full request path and its JSON answer, or a function that
	 * gives the answer. A number is an HTTP status. For example the native routes of Ollama.
	 */
	routes?: Record<string, unknown>;
	/** A path prefix of the engine, for example `/upstream/ollama` of a llama-swap server. */
	prefix?: string;
}

interface FakeServer {
	baseUrl: string;
	/** Each chat request body, in the order of arrival. */
	chats: Body[];
	/** Each chat request HTTP headers (lowercase keys), in the order of arrival. */
	chatHeaders: Array<Record<string, string | string[] | undefined>>;
	/** Each request path, in the order of arrival. */
	requests: string[];
	lastChat(): Body;
	lastChatHeaders(): Record<string, string | string[] | undefined>;
	close(): Promise<void>;
}

/** A fake OpenAI-compatible server. It keeps each chat request body and answers "fake-server-ok". */
async function startFakeServer(options: FakeServerOptions): Promise<FakeServer> {
	const chats: Body[] = [];
	const chatHeaders: Array<Record<string, string | string[] | undefined>> = [];
	const requests: string[] = [];
	const prefix = options.prefix ?? "";
	const json = (response: Parameters<RequestListener>[1], value: unknown, headers: Record<string, string> = {}) => {
		response.writeHead(200, { "content-type": "application/json", ...headers });
		response.end(JSON.stringify(value));
	};
	const mock = await startServer(async (request, response) => {
		const path = request.url ?? "";
		requests.push(path);
		if (options.routes && path in options.routes) {
			const route = options.routes[path];
			const answer = typeof route === "function" ? (route as () => unknown)() : route;
			// A number is an HTTP status with no JSON body.
			if (typeof answer === "number") {
				response.writeHead(answer);
				response.end("error");
				return;
			}
			return json(response, answer);
		}
		// With a prefix, the engine answers only below the prefix.
		const url = prefix ? (path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : "") : path;
		if (url === "/v1/models") return json(response, { data: options.models }, options.headers);
		if (url === "/v1/models/status" && options.status) return json(response, { models: options.status });
		if (url === "/props" && options.props) return json(response, options.props);
		if (url === "/v1/chat/completions") {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
			chats.push(body);
			chatHeaders.push({ ...request.headers });
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: Body, finishReason: string | null) =>
				response.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-fake",
						object: "chat.completion.chunk",
						created: 1,
						model: body.model,
						choices: [{ index: 0, delta, finish_reason: finishReason }],
					})}\n\n`,
				);
			chunk({ role: "assistant", content: "fake-server-ok" }, null);
			chunk({}, "stop");
			response.end("data: [DONE]\n\n");
			return;
		}
		response.writeHead(404);
		response.end();
	});
	return {
		baseUrl: mock.baseUrl,
		chats,
		chatHeaders,
		requests,
		lastChat: () => {
			const body = chats.at(-1);
			assert.ok(body, "the fake server got no chat request");
			return body;
		},
		lastChatHeaders: () => {
			const headers = chatHeaders.at(-1);
			assert.ok(headers, "the fake server got no chat request");
			return headers;
		},
		close: mock.close,
	};
}

/** A request body with no message text. */
function withoutMessages(body: Body): Body {
	const { messages: _messages, ...rest } = body;
	return rest;
}

/** Strip the historical 0.10.0 `store: false` field that v0.17.0 omits via `supportsStore: false`. */
function withoutStore(body: Body): Body {
	const { store: _store, ...rest } = body;
	return rest;
}

const CONTROLLED_KEYS = [
	"chat_template_kwargs",
	"reasoning_effort",
	"temperature",
	"top_p",
	"top_k",
	"min_p",
	"repetition_penalty",
	"repeat_penalty",
	"presence_penalty",
	"frequency_penalty",
];

/** The request fields that this extension controls: the thinking values and the sampling values. */
function controlled(body: Body): Body {
	return Object.fromEntries(CONTROLLED_KEYS.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
}

function readConfig(configPath: string): ProviderFixture[] {
	return JSON.parse(readFileSync(configPath, "utf8")) as ProviderFixture[];
}

const wire010 = JSON.parse(
	readFileSync(new URL("./fixtures/qwen38-wire-0.10.0.json", import.meta.url), "utf8"),
) as Record<string, Body>;

const QWEN38_OFF = { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5 };
const QWEN38_ON = { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0 };

test("uses a configured API key for discovery and inference without printing the secret", { concurrency: false }, async () => {
	const secret = "test-provider-key-9x7";
	const authenticatedModel = { id: model.id, context_window: 262144, max_tokens: 32768 };
	const requests: Array<{ url: string | undefined; authorization: string | undefined }> = [];
	const mock = await startServer(async (request, response) => {
		requests.push({ url: request.url, authorization: request.headers.authorization });
		if (request.headers.authorization !== `Bearer ${secret}`) {
			response.writeHead(401, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: [authenticatedModel] }));
			return;
		}
		if (request.url === "/v1/chat/completions") {
			for await (const _chunk of request) {
				// Drain the complete request before returning the mock stream.
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
				response.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-auth-test",
						object: "chat.completion.chunk",
						created: 1,
						model: model.id,
						choices: [{ index: 0, delta, finish_reason: finishReason }],
					})}\n\n`,
				);
			chunk({ role: "assistant", content: "authenticated-ok" }, null);
			chunk({}, "stop");
			response.end("data: [DONE]\n\n");
			return;
		}
		response.writeHead(404);
		response.end();
	});
	const fixture = makeHome([
		{
			name: "authenticated",
			baseUrl: mock.baseUrl,
			apiKey: secret,
			modelOverrides: { [model.id]: { reasoning: false } },
		},
	]);
	try {
		let result: { stdout: string; stderr: string };
		try {
			result = await runInference(fixture.home, "authenticated", model.id);
		} catch (error) {
			throw new Error(`${error instanceof Error ? error.message : String(error)}\nrequests: ${JSON.stringify(requests)}`);
		}
		assert.match(result.stdout, /authenticated-ok/);
		assert.deepEqual(
			requests.map((request) => request.url),
			["/v1/models", "/v1/chat/completions"],
		);
		assert.ok(requests.every((request) => request.authorization === `Bearer ${secret}`));
		assert.doesNotMatch(result.stdout, new RegExp(secret));
		assert.doesNotMatch(result.stderr, new RegExp(secret));
		const providers = JSON.parse(readFileSync(fixture.configPath, "utf8")) as ProviderFixture[];
		assert.equal(providers[0].apiKey, secret);
		assert.deepEqual(providers[0].cachedModels, [authenticatedModel]);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("the base model sends the recommended defaults of the family when the server reports no profile", { concurrency: false }, async () => {
	// This case was "preserves the pre-profile oMLX thinking request on base models" in 0.10.0.
	// Then the base model sent the switch only. Now it sends the Qwen 3.8 family values.
	const mock = await startFakeServer({ models: [model] });
	const overrides = { reasoning: true, input: ["text"] };
	const fixture = makeHome([
		{ name: "base-defaults", baseUrl: mock.baseUrl, modelOverrides: { [model.id]: overrides } },
		// Recommended defaults off gives the request of 0.10.0: the switch only, no effort, no sampling.
		{ name: "base-switch", baseUrl: mock.baseUrl, modelOverrides: { [model.id]: { ...overrides, familyDefaults: false } } },
	]);
	try {
		const result = await runInference(fixture.home, "base-defaults", model.id, "max");
		assert.match(result.stdout, /fake-server-ok/);
		assert.deepEqual(controlled(mock.lastChat()), {
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true },
			...QWEN38_ON,
		});

		for (const level of LEVELS) {
			await runInference(fixture.home, "base-switch", model.id, level);
			assert.equal("store" in mock.lastChat(), false, `v0.17.0 omits store at ${level}`);
			assert.deepEqual(withoutMessages(mock.lastChat()), withoutStore(wire010[`${model.id}|${level}`]), `0.10.0 request at ${level}`);
		}
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("redacts an API key echoed by an authentication failure while retaining cache", { concurrency: false }, async () => {
	const secret = "rejected-provider-key-4z2";
	const mock = await startServer((_request, response) => {
		response.writeHead(401, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: `credential ${secret} rejected` }));
	});
	const fixture = makeHome([
		{
			name: "rejected-auth",
			baseUrl: mock.baseUrl,
			apiKey: secret,
			serverType: "oMLX",
			cachedModels: [model],
			lastScanned: 12345,
		},
	]);
	try {
		const result = await runPi(fixture.home, "rejected-auth");
		assert.match(result.stdout, /Qwen3\.8-27B/);
		assert.doesNotMatch(result.stderr, new RegExp(secret));
		assert.match(result.stderr, /\[redacted\]/);
		const providers = JSON.parse(readFileSync(fixture.configPath, "utf8")) as ProviderFixture[];
		assert.doesNotMatch(String(providers[0].lastScanError), new RegExp(secret));
		assert.match(String(providers[0].lastScanError), /\[redacted\]/);
		assert.deepEqual(providers[0].cachedModels, [model]);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("persists a live catalogue and registers it unchanged after the source goes offline", { concurrency: false }, async () => {
	const mock = await startServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json", "x-powered-by": "oMLX" });
		response.end(JSON.stringify({ data: [model] }));
	});
	const fixture = makeHome([{ name: "resilient", baseUrl: mock.baseUrl }]);
	try {
		const live = await runPi(fixture.home, "resilient");
		assert.match(live.stdout, /Qwen3\.8-27B/);
		const afterLive = JSON.parse(readFileSync(fixture.configPath, "utf8")) as ProviderFixture[];
		const successfulAt = afterLive[0].lastScanned;
		assert.deepEqual(afterLive[0].cachedModels, [model]);
		assert.equal(typeof successfulAt, "number");
		assert.equal(afterLive[0].lastScanAttempt, successfulAt);
		assert.equal(afterLive[0].lastScanError, undefined);
		assert.equal(statSync(fixture.configPath).mode & 0o777, 0o600);

		await mock.close();
		const offline = await runPi(fixture.home, "resilient");
		assert.match(offline.stdout, /Qwen3\.8-27B/);
		assert.match(offline.stderr, /registered last known-good cached catalogue/);
		const afterOffline = JSON.parse(readFileSync(fixture.configPath, "utf8")) as ProviderFixture[];
		assert.deepEqual(afterOffline[0].cachedModels, [model]);
		assert.equal(afterOffline[0].lastScanned, successfulAt);
		assert.equal(typeof afterOffline[0].lastScanError, "string");
		assert.ok((afterOffline[0].lastScanAttempt as number) >= (successfulAt as number));
	} finally {
		if (mock.server.listening) await mock.close();
		fixture.cleanup();
	}
});

test("does not poison the last known-good cache with a malformed successful response", { concurrency: false }, async () => {
	const mock = await startServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ data: { malformed: true } }));
	});
	const fixture = makeHome([
		{
			name: "malformed",
			baseUrl: mock.baseUrl,
			serverType: "oMLX",
			cachedModels: [model],
			lastScanned: 12345,
		},
	]);
	try {
		const result = await runPi(fixture.home, "malformed");
		assert.match(result.stdout, /Qwen3\.8-27B/);
		assert.match(result.stderr, /expected a data array/);
		const providers = JSON.parse(readFileSync(fixture.configPath, "utf8")) as ProviderFixture[];
		assert.deepEqual(providers[0].cachedModels, [model]);
		assert.equal(providers[0].lastScanned, 12345);
		assert.match(String(providers[0].lastScanError), /expected a data array/);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("does not replace a populated cache with an empty live catalogue", { concurrency: false }, async () => {
	const mock = await startServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ data: [] }));
	});
	const fixture = makeHome([
		{
			name: "empty",
			baseUrl: mock.baseUrl,
			serverType: "oMLX",
			cachedModels: [model],
			lastScanned: 12345,
		},
	]);
	try {
		const result = await runPi(fixture.home, "empty");
		assert.match(result.stdout, /Qwen3\.8-27B/);
		assert.match(result.stderr, /No models found/);
		const providers = JSON.parse(readFileSync(fixture.configPath, "utf8")) as ProviderFixture[];
		assert.deepEqual(providers[0].cachedModels, [model]);
		assert.equal(providers[0].lastScanned, 12345);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("an uncached offline source cannot prevent an independent healthy source from loading", { concurrency: false }, async () => {
	const mock = await startServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ data: [model] }));
	});
	const fixture = makeHome([
		{ name: "down", baseUrl: await unusedLocalUrl() },
		{ name: "up", baseUrl: mock.baseUrl },
	]);
	try {
		const result = await runPi(fixture.home, "up");
		assert.match(result.stdout, /up\s+Qwen3\.8-27B/);
		assert.match(result.stderr, /down: unavailable with no usable cache.*other sources remain available/);
		const providers = JSON.parse(readFileSync(fixture.configPath, "utf8")) as ProviderFixture[];
		assert.deepEqual(providers.find((provider) => provider.name === "up")?.cachedModels, [model]);
		assert.equal(typeof providers.find((provider) => provider.name === "down")?.lastScanError, "string");
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

// ---------------------------------------------------------------------------
// Model families: what the server gets from the base model and from the aliases
// ---------------------------------------------------------------------------

interface FamilyCase {
	family: string;
	id: string;
	modelType: "vlm" | "llm";
	/** The thinking fields of `/v1/models/status`. */
	status: { thinking_default: boolean | null; preserve_thinking_default: boolean | null; reasoning_efforts: string[] | null };
	/** The thinking values and the sampling values that the server must get at each level. */
	expected: Record<Level, Body>;
}

const QWEN36_OFF = { temperature: 0.7, top_p: 0.8, top_k: 20, presence_penalty: 1.5 };
const QWEN36_ON = { temperature: 0.6, top_p: 0.95, top_k: 20, presence_penalty: 0 };
const GEMMA4 = { temperature: 1, top_p: 0.95, top_k: 64 };

/** The same request at low, medium and max: the model has one thinking state only. */
function offAndOn(off: Body, on: Body): Record<Level, Body> {
	return { off, low: on, medium: on, max: on };
}

const FAMILY_CASES: FamilyCase[] = [
	{
		family: "Qwen 3.8",
		id: "Qwen3.8-27B",
		modelType: "vlm",
		status: { thinking_default: true, preserve_thinking_default: true, reasoning_efforts: ["low", "medium", "xhigh"] },
		expected: {
			off: { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true }, ...QWEN38_OFF },
			low: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low", preserve_thinking: true }, ...QWEN38_ON },
			medium: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "medium", preserve_thinking: true }, ...QWEN38_ON },
			max: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true }, ...QWEN38_ON },
		},
	},
	{
		// A switch and no effort. The model offers the pi levels off and high only.
		// pi changes `--thinking low`, `medium` and `max` to the level high.
		family: "Qwen 3.6",
		id: "Qwen3.6-35B-A3B",
		modelType: "vlm",
		status: { thinking_default: true, preserve_thinking_default: true, reasoning_efforts: null },
		expected: offAndOn(
			{ chat_template_kwargs: { enable_thinking: false, preserve_thinking: true }, ...QWEN36_OFF },
			{ chat_template_kwargs: { enable_thinking: true, preserve_thinking: true }, ...QWEN36_ON },
		),
	},
	{
		// A switch only, and the template does not read `preserve_thinking`. pi uses the level high for low, medium and max.
		family: "Qwen 3.5",
		id: "Qwen3.5-9B",
		modelType: "vlm",
		status: { thinking_default: true, preserve_thinking_default: null, reasoning_efforts: null },
		expected: offAndOn(
			{ chat_template_kwargs: { enable_thinking: false }, ...QWEN36_OFF },
			{ chat_template_kwargs: { enable_thinking: true }, ...QWEN36_ON },
		),
	},
	{
		// The template reads `preserve_thinking`, but the family file says: do not send it.
		// pi uses the level high for low, medium and max.
		family: "Gemma 4",
		id: "gemma-4-e4b",
		modelType: "vlm",
		status: { thinking_default: false, preserve_thinking_default: true, reasoning_efforts: null },
		expected: offAndOn(
			{ chat_template_kwargs: { enable_thinking: false }, ...GEMMA4 },
			{ chat_template_kwargs: { enable_thinking: true }, ...GEMMA4 },
		),
	},
	{
		// No switch. Each pi level sends its effort name. The level off sends the effort "none".
		family: "Inkling 2 Mini",
		id: "Inkling-2-Mini",
		modelType: "vlm",
		status: { thinking_default: null, preserve_thinking_default: null, reasoning_efforts: [] },
		expected: {
			off: { chat_template_kwargs: { reasoning_effort: "none" }, temperature: 1 },
			low: { chat_template_kwargs: { reasoning_effort: "low" }, temperature: 1 },
			medium: { chat_template_kwargs: { reasoning_effort: "medium" }, temperature: 1 },
			max: { chat_template_kwargs: { reasoning_effort: "max" }, temperature: 1 },
		},
	},
];

function omlxServer(entries: Array<{ id: string; modelType: string; status?: Body }>): Promise<FakeServer> {
	return startFakeServer({
		models: entries.map((entry) => ({ id: entry.id, owned_by: "omlx", model_type: entry.modelType })),
		status: entries.map((entry) => ({
			id: entry.id,
			model_type: entry.modelType,
			max_context_window: 262144,
			max_tokens: 32768,
			...entry.status,
		})),
	});
}

for (const item of FAMILY_CASES) {
	test(`${item.family}: the base model, the adaptive alias and a fixed alias send the family values`, { concurrency: false }, async () => {
		const mock = await omlxServer([item]);
		const fixture = makeHome([{ name: "family", baseUrl: mock.baseUrl }]);
		try {
			// 1. The base model, with no stored preset.
			const baseBodies = {} as Record<Level, Body>;
			for (const level of LEVELS) {
				await runInference(fixture.home, "family", item.id, level);
				assert.equal(mock.lastChat().model, item.id);
				assert.deepEqual(controlled(mock.lastChat()), item.expected[level], `base model at ${level}`);
				baseBodies[level] = withoutMessages(mock.lastChat());
			}

			// 2. Copy the recommended presets into the config.
			assert.match(await runDiscover(fixture.home, `preset defaults family ${item.id}`), /Copied \d+ recommended preset\(s\)/);
			const providers = readConfig(fixture.configPath);
			const routing = (providers[0].modelProfileRouting as Record<string, { aliasSlug: string; levels: Record<string, string> }>)[item.id];
			const presets = (providers[0].modelProfiles as Record<string, Array<{ slug: string; exposeAsModel?: boolean }>>)[item.id];
			assert.equal(routing.aliasSlug, "adaptive");
			// Show the preset of the level "off" as a fixed model.
			const offSlug = routing.levels.off;
			const offPreset = presets.find((preset) => preset.slug === offSlug);
			assert.ok(offPreset);
			offPreset.exposeAsModel = true;
			writeFileSync(fixture.configPath, JSON.stringify(providers, null, 2));

			// 3. The adaptive alias sends the same body as the base model at the same level.
			for (const level of LEVELS) {
				await runInference(fixture.home, "family", `${item.id}@adaptive`, level);
				assert.deepEqual(withoutMessages(mock.lastChat()), baseBodies[level], `adaptive alias at ${level}`);
			}
			// 4. The fixed alias sends the values of its preset at each level.
			for (const level of LEVELS) {
				await runInference(fixture.home, "family", `${item.id}@${offSlug}`, level);
				assert.deepEqual(withoutMessages(mock.lastChat()), baseBodies.off, `fixed alias ${offSlug} at ${level}`);
			}
			assert.equal(mock.chats.length, 3 * LEVELS.length);
		} finally {
			await mock.close();
			fixture.cleanup();
		}
	});
}

test("golden: the aliases of the 0.10.0 Qwen 3.8 config send the same requests as 0.10.0", { concurrency: false }, async () => {
	// An oMLX server with no `/v1/models/status`: the thinking profile comes from the family file.
	const mock = await startFakeServer({ models: [model] });
	const thinking = (effort: string, exposeAsModel: boolean) => ({
		slug: `thinking-${effort}`,
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: effort, preserve_thinking: false },
		sampling: { temperature: 1, topP: 0.95, topK: 20, minP: 0, repetitionPenalty: 1, presencePenalty: 0 },
		exposeAsModel,
	});
	const fixture = makeHome([
		{
			name: "golden",
			baseUrl: mock.baseUrl,
			profileSchemaVersion: 2,
			modelOverrides: { [model.id]: { reasoning: true, input: ["text"] } },
			modelProfiles: {
				[model.id]: [
					{
						slug: "instruct",
						chatTemplateKwargs: { enable_thinking: false, preserve_thinking: false },
						sampling: { temperature: 0.7, topP: 0.8, topK: 20, minP: 0, repetitionPenalty: 1, presencePenalty: 1.5 },
						exposeAsModel: false,
					},
					thinking("low", true),
					thinking("medium", false),
					thinking("xhigh", false),
				],
			},
			modelProfileRouting: {
				[model.id]: {
					enabled: true,
					aliasSlug: "adaptive",
					levels: {
						off: "instruct",
						minimal: "thinking-low",
						low: "thinking-low",
						medium: "thinking-medium",
						high: "thinking-xhigh",
						xhigh: "thinking-xhigh",
						max: "thinking-xhigh",
					},
				},
			},
		},
	]);
	try {
		for (const alias of [`${model.id}@adaptive`, `${model.id}@thinking-low`]) {
			for (const level of LEVELS) {
				await runInference(fixture.home, "golden", alias, level);
				assert.equal("store" in mock.lastChat(), false, `v0.17.0 omits store for ${alias} at ${level}`);
				assert.deepEqual(withoutMessages(mock.lastChat()), withoutStore(wire010[`${alias}|${level}`]), `${alias} at ${level}`);
			}
		}
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("reduced profile: no request has an effort that the server does not report", { concurrency: false }, async () => {
	const mock = await omlxServer([
		{ id: model.id, modelType: "vlm", status: { thinking_default: true, preserve_thinking_default: true, reasoning_efforts: ["low"] } },
	]);
	const fixture = makeHome([
		{
			name: "reduced",
			baseUrl: mock.baseUrl,
			profileSchemaVersion: 3,
			modelProfiles: {
				[model.id]: [
					{ slug: "deep", chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "xhigh" }, sampling: { temperature: 1 }, exposeAsModel: true },
				],
			},
		},
	]);
	try {
		const efforts: unknown[] = [];
		for (const level of LEVELS) {
			await runInference(fixture.home, "reduced", model.id, level);
			efforts.push((mock.lastChat().chat_template_kwargs as Body).reasoning_effort);
			assert.equal(mock.lastChat().reasoning_effort, undefined);
		}
		assert.deepEqual(efforts, [undefined, "low", "low", "low"]);

		// v0.14.0 auto-rewrite: the stale preset "deep" asked for "xhigh" which the
		// server does not accept, so registration drops it and rewrites to the
		// bundled presets + adaptive alias. No level ever sends "xhigh".
		const listed = await runPi(fixture.home, "reduced");
		assert.deepEqual(listedModels(listed.stdout, "reduced").map((row) => row.id), [model.id, `${model.id}@adaptive`]);
		const adaptiveEfforts: unknown[] = [];
		for (const level of LEVELS) {
			await runInference(fixture.home, "reduced", `${model.id}@adaptive`, level);
			adaptiveEfforts.push((mock.lastChat().chat_template_kwargs as Body).reasoning_effort);
		}
		assert.deepEqual(adaptiveEfforts, [undefined, "low", "low", "low"]);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("vision: a llama.cpp server that reports no vision part wins over the family", { concurrency: false }, async () => {
	const gemma = { id: "gemma-4-e4b-it", owned_by: "llamacpp" };
	const noVision = await startFakeServer({ models: [gemma], headers: { server: "llama.cpp" }, props: { modalities: { vision: false } } });
	const silent = await startFakeServer({ models: [gemma], headers: { server: "llama.cpp" } });
	const fixture = makeHome([
		{ name: "text-only", baseUrl: noVision.baseUrl },
		{ name: "family-vision", baseUrl: silent.baseUrl },
	]);
	try {
		// `--list-models` prints the column "images": yes or no.
		const row = async (provider: string) => {
			const { stdout } = await runPi(fixture.home, provider);
			const header = stdout.split("\n").find((line) => /\bimages\b/.test(line));
			const line = stdout.split("\n").find((entry) => entry.includes(gemma.id));
			assert.ok(header && line, `no model row in:\n${stdout}`);
			return line.slice(header.indexOf("images")).trim().split(/\s+/)[0];
		};
		assert.equal(await row("text-only"), "no");
		// The same model id with no server fact: the Gemma 4 family says that the model reads images.
		assert.equal(await row("family-vision"), "yes");
	} finally {
		await noVision.close();
		await silent.close();
		fixture.cleanup();
	}
});

test("hidden kinds: only the chat model of a catalogue is registered", { concurrency: false }, async () => {
	const mixed = await omlxServer([
		{ id: "Qwen3-ASR", modelType: "audio_stt" },
		{ id: "embeddinggemma-2", modelType: "embedding" },
		{ id: "Qwen3.6-35B-A3B", modelType: "vlm" },
	]);
	const noChat = await omlxServer([{ id: "embeddinggemma-2", modelType: "embedding" }]);
	const fixture = makeHome([
		{ name: "mixed", baseUrl: mixed.baseUrl },
		{ name: "no-chat", baseUrl: noChat.baseUrl },
	]);
	try {
		const listed = await runPi(fixture.home, "mixed");
		assert.match(listed.stdout, /mixed\s+Qwen3\.6-35B-A3B/);
		assert.doesNotMatch(listed.stdout, /Qwen3-ASR|embeddinggemma/);
		// The hidden models stay in the saved catalogue.
		assert.equal((readConfig(fixture.configPath)[0].cachedModels as unknown[]).length, 3);

		// A catalogue with hidden models only is not an error, and it registers no model.
		const empty = await runPi(fixture.home, "no-chat");
		assert.doesNotMatch(empty.stdout, /embeddinggemma/);
		assert.doesNotMatch(`${listed.stderr}${empty.stderr}`, /No models found|unavailable/);
		assert.equal(readConfig(fixture.configPath)[1].lastScanError, undefined);

		// The user can show a hidden model.
		assert.match(await runDiscover(fixture.home, "model embeddinggemma-2 hidden off --source no-chat"), /Model shown/);
		assert.match((await runPi(fixture.home, "no-chat")).stdout, /no-chat\s+embeddinggemma-2/);
	} finally {
		await mixed.close();
		await noChat.close();
		fixture.cleanup();
	}
});

test("family update: new data changes the request, and an invalid file falls back to the bundled file", { concurrency: false }, async () => {
	const familiesDir = fileURLToPath(new URL("../families/", import.meta.url));
	const bundled = Object.fromEntries(
		readdirSync(familiesDir).map((file) => [file, JSON.parse(readFileSync(join(familiesDir, file), "utf8")) as Body]),
	);
	// The family data server. `served` is the data of the current step.
	let served: Record<string, unknown> = {};
	const data = await startServer((request, response) => {
		const file = (request.url ?? "").split("/").pop() ?? "";
		if (!(file in served)) {
			response.writeHead(404);
			response.end();
			return;
		}
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify(served[file]));
	});
	const mock = await omlxServer([{ id: model.id, modelType: "vlm", status: FAMILY_CASES[0].status }]);
	const fixture = makeHome([{ name: "updated", baseUrl: mock.baseUrl }]);
	const env = { PI_MODEL_DISCOVERY_FAMILIES_URL: `${data.baseUrl}/families/` };
	const offTemperature = async () => {
		await runInference(fixture.home, "updated", model.id, "off");
		return mock.lastChat().temperature;
	};
	try {
		assert.equal(await offTemperature(), 0.7);

		// Step 1: revision 99 has one changed sampling value for Qwen 3.8.
		const qwen = structuredClone(bundled["qwen3.8.json"]) as { sampling: { off: { temperature: number } } };
		qwen.sampling.off.temperature = 0.55;
		served = { ...bundled, "index.json": { ...bundled["index.json"], revision: 99 }, "qwen3.8.json": qwen };
		const updated = await runDiscover(fixture.home, "families update", env);
		assert.match(updated, /Family data update: updated/);
		assert.match(updated, /Family data layer: cache/);
		assert.match(updated, /Revision: 99/);
		assert.equal(await offTemperature(), 0.55);
		// The other values of the request did not change.
		assert.deepEqual(controlled(mock.lastChat()), { ...FAMILY_CASES[0].expected.off, temperature: 0.55 });

		// Step 2: a higher revision has an invalid Qwen 3.8 file. The bundled file is used again.
		served = { ...bundled, "index.json": { ...bundled["index.json"], revision: 100 }, "qwen3.8.json": { id: "qwen3.8", label: 7 } };
		const rejected = await runDiscover(fixture.home, "families update", env);
		assert.match(rejected, /Revision: 100/);
		assert.match(rejected, /Rejected qwen3\.8\.json: label must be a non-empty string\./);
		assert.equal(await offTemperature(), 0.7);
		assert.deepEqual(controlled(mock.lastChat()), FAMILY_CASES[0].expected.off);
		assert.match(await runDiscover(fixture.home, "doctor"), /Family data layer: cache[\s\S]*Rejected qwen3\.8\.json/);
	} finally {
		await data.close();
		await mock.close();
		fixture.cleanup();
	}
});

test("wire log: one JSON line for a request, with the thinking values and no message text", { concurrency: false }, async () => {
	const mock = await omlxServer([{ id: model.id, modelType: "vlm", status: FAMILY_CASES[0].status }]);
	const fixture = makeHome([{ name: "logged", baseUrl: mock.baseUrl }]);
	const logPath = join(fixture.home, "wire.jsonl");
	try {
		await runInference(fixture.home, "logged", model.id, "medium", { PI_MODEL_DISCOVERY_WIRE_LOG: logPath });
		const lines = readFileSync(logPath, "utf8").trim().split("\n");
		assert.equal(lines.length, 1);
		const entry = JSON.parse(lines[0]) as { provider: string; piModel: string; thinkingLevel: string; messageCount: number; request: Body };
		assert.equal(entry.provider, "logged");
		assert.equal(entry.piModel, model.id);
		assert.equal(entry.thinkingLevel, "medium");
		assert.ok(entry.messageCount >= 1);
		assert.deepEqual(entry.request.chat_template_kwargs, { enable_thinking: true, reasoning_effort: "medium", preserve_thinking: true });
		assert.equal("messages" in entry.request, false);
		assert.doesNotMatch(lines[0], /Reply briefly/);
		assert.deepEqual(entry.request, withoutMessages(mock.lastChat()));
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

// ---------------------------------------------------------------------------
// Ollama, LM Studio and llama-swap (fake servers with the real answers of 2026-11-27)
// ---------------------------------------------------------------------------

function engineFixture(name: string): Body {
	return JSON.parse(readFileSync(new URL(`./fixtures/engines/${name}`, import.meta.url), "utf8")) as Body;
}

/** A fake Ollama server: `/v1/models`, `/api/tags` and `/api/ps` with the model `qwen3.8-27b` loaded. */
function ollamaServer(prefix = "", routes: Record<string, unknown> = {}): Promise<FakeServer> {
	return startFakeServer({
		models: engineFixture("ollama-v1-models.json").data as Body[],
		prefix,
		routes: {
			[`${prefix}/api/tags`]: engineFixture("ollama-api-tags.json"),
			[`${prefix}/api/ps`]: engineFixture("ollama-api-ps-after-qwen.json"),
			...routes,
		},
	});
}

/** The model rows of `--list-models`: the model id and the context column of each row. */
function listedModels(stdout: string, provider: string): Array<{ id: string; context: string }> {
	const header = stdout.split("\n").find((line) => /\bcontext\b/.test(line));
	assert.ok(header, `no header in:\n${stdout}`);
	return stdout
		.split("\n")
		.filter((line) => line.startsWith(`${provider} `) || line.startsWith(`${provider}\t`))
		.map((line) => ({
			id: line.trim().split(/\s+/)[1],
			context: line.slice(header.indexOf("context")).trim().split(/\s+/)[0],
		}));
}

test("Ollama: the loaded context is registered, and the request has a top-level reasoning_effort and OpenAI sampling only", { concurrency: false }, async () => {
	const mock = await ollamaServer();
	const fixture = makeHome([{ name: "ollama", baseUrl: mock.baseUrl }]);
	const id = "qwen3.8-27b:latest";
	try {
		const rows = listedModels((await runPi(fixture.home, "ollama")).stdout, "ollama");
		assert.equal(rows.length, 11);
		// The context of the load (32768), not the maximum of the model (262144).
		assert.equal(rows.find((row) => row.id === id)?.context, "32.8K");
		const saved = readConfig(fixture.configPath)[0];
		assert.equal(saved.serverType, "Ollama");
		assert.equal(saved.lastScanError, undefined);
		// Each card has a capability list: no /api/show call.
		assert.deepEqual([...new Set(mock.requests)].sort(), ["/api/ps", "/api/tags", "/v1/models"]);

		const off = { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5, reasoning_effort: "none" };
		const on = { temperature: 1, top_p: 0.95, presence_penalty: 0, reasoning_effort: "medium" };
		// The server reports a switch only. pi uses the level high for low, medium and max.
		const expected: Record<Level, Body> = offAndOn(off, on);
		for (const level of LEVELS) {
			await runInference(fixture.home, "ollama", id, level);
			assert.equal(mock.lastChat().model, id);
			assert.deepEqual(controlled(mock.lastChat()), expected[level], `Ollama request at ${level}`);
		}

		const doctor = await runDiscover(fixture.home, "doctor");
		assert.match(doctor, /qwen3\.8-27b:latest: engine context 32,768 \(loaded\) of 262,144 maximum · raise it: OLLAMA_CONTEXT_LENGTH/);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("LM Studio: helper files are hidden, and the request has a top-level reasoning_effort", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("lmstudio-v1-models.json").data as Body[],
		// The headers that a proxy gave on 2026-11-27. They do not name the engine.
		headers: { "x-powered-by": "Express" },
		routes: {
			"/api/v0/models": engineFixture("lmstudio-api-v0-models-after-qwen.json"),
			"/api/v1/models": engineFixture("lmstudio-api-v1-models.json"),
		},
	});
	const fixture = makeHome([{ name: "lmstudio", baseUrl: mock.baseUrl }]);
	const id = "qwen3.8-27b";
	try {
		const rows = listedModels((await runPi(fixture.home, "lmstudio")).stdout, "lmstudio");
		// 38 ids in the catalogue: 19 chat models and the `mtp` draft file stay visible.
		assert.equal(rows.length, 20);
		assert.ok(rows.some((row) => row.id === "mtp"));
		assert.ok(!rows.some((row) => /embedding|tts|eagle3|asr|@\?|speech_tokenizer|compressed/.test(row.id)));
		// The context of the load (8192), not the maximum of the model (262144).
		assert.equal(rows.find((row) => row.id === id)?.context, "8.2K");
		const saved = readConfig(fixture.configPath)[0];
		assert.equal(saved.serverType, "LM Studio");
		assert.equal((saved.cachedModels as unknown[]).length, 38);

		const expected: Record<Level, Body> = offAndOn(
			{ ...QWEN38_OFF, reasoning_effort: "none" },
			{ ...QWEN38_ON, reasoning_effort: "medium" },
		);
		for (const level of LEVELS) {
			await runInference(fixture.home, "lmstudio", id, level);
			assert.deepEqual(controlled(mock.lastChat()), expected[level], `LM Studio request at ${level}`);
		}
		assert.match(await runDiscover(fixture.home, "doctor"), /qwen3\.8-27b: engine context 8,192 \(loaded\) of 262,144 maximum/);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("LM Studio: a rescan while the engine lists only its embedding model keeps the cached models", { concurrency: false }, async () => {
	// LM Studio behind llama-swap says "ready" about 2 s before its model index is complete.
	// In that gap /v1/models and /api/v0/models list only the bundled embedding model (2026-11-28).
	const embeddingId = "text-embedding-nomic-embed-text-v1.5";
	const full = engineFixture("lmstudio-v1-models.json").data as Body[];
	const v0 = engineFixture("lmstudio-api-v0-models-after-qwen.json");
	const v1 = engineFixture("lmstudio-api-v1-models.json");
	let loading = false;
	const onlyEmbedding = (entries: unknown, key: string) =>
		(entries as Body[]).filter((entry) => entry[key] === embeddingId);
	const mock = await startFakeServer({
		models: full,
		headers: { "x-powered-by": "Express" },
		routes: {
			"/v1/models": () => ({ object: "list", data: loading ? onlyEmbedding(full, "id") : full }),
			"/api/v0/models": () => (loading ? { ...v0, data: onlyEmbedding(v0.data, "id") } : v0),
			// Not seen in the gap. This fake lists only the embedding model there too.
			"/api/v1/models": () => (loading ? { ...v1, models: onlyEmbedding(v1.models, "key") } : v1),
		},
	});
	const fixture = makeHome([{ name: "lmstudio", baseUrl: mock.baseUrl }]);
	const kept = /lmstudio: the engine listed 1 id\(s\) and no visible chat model\. It can still be loading\. The cached models stay registered\. Rescan in a few seconds\./;
	try {
		// 0. A good scan earlier: the cache has 38 ids, 20 of them visible.
		assert.equal(listedModels((await runPi(fixture.home, "lmstudio")).stdout, "lmstudio").length, 20);
		let saved = readConfig(fixture.configPath)[0];
		const goodCache = saved.cachedModels;
		const goodScan = saved.lastScanned as number;
		assert.equal((goodCache as unknown[]).length, 38);

		// 1. The engine starts again. The start of pi is in the gap: /v1/models lists the embedding model only.
		loading = true;
		mock.requests.length = 0;
		const listed = await runPi(fixture.home, "lmstudio");
		assert.equal(mock.requests[0], "/v1/models");
		assert.equal(listedModels(listed.stdout, "lmstudio").length, 20);
		assert.match(listed.stderr, kept);
		saved = readConfig(fixture.configPath)[0];
		assert.deepEqual(saved.cachedModels, goodCache);
		assert.equal(saved.lastScanned, goodScan);
		assert.match(String(saved.lastScanError), kept);

		// 2. A rescan in the gap keeps the cached models, and doctor shows the state.
		const gap = await runDiscover(fixture.home, "source rescan lmstudio");
		assert.match(gap, kept);
		assert.match(gap, /"lmstudio" re-registered from its cached catalogue/);
		saved = readConfig(fixture.configPath)[0];
		assert.deepEqual(saved.cachedModels, goodCache);
		assert.equal(saved.lastScanned, goodScan);
		assert.match(await runDiscover(fixture.home, "doctor"), new RegExp(`lmstudio: degraded[^\\n]*\\n(?:.*\\n)*?\\s+latest error: ${kept.source}`));

		// 3. The engine has its full index: a later rescan gets the full list.
		loading = false;
		const later = await runDiscover(fixture.home, "source rescan lmstudio");
		assert.match(later, /Re-scanned "lmstudio" \(LM Studio\): 38 model\(s\) live\./);
		assert.doesNotMatch(later, kept);
		saved = readConfig(fixture.configPath)[0];
		assert.equal((saved.cachedModels as unknown[]).length, 38);
		assert.equal(saved.lastScanError, undefined);
		assert.ok((saved.lastScanned as number) > goodScan);
		assert.equal(listedModels((await runPi(fixture.home, "lmstudio")).stdout, "lmstudio").length, 20);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("llama-swap: the start of pi sends no request to a member that does not run", { concurrency: false }, async () => {
	const prefix = "/upstream/ollama";
	// The member that runs on the fake llama-swap server. An empty name = `/running` answers HTTP 500.
	let runningMember = "llamacpp";
	const mock = await ollamaServer(prefix, {
		"/running": () => (runningMember ? { running: [{ model: runningMember, state: "ready" }] } : 500),
	});
	const cached = { id: "cached-model:latest", owned_by: "library" };
	const fixture = makeHome([
		{ name: "desk-ollama", baseUrl: `${mock.baseUrl}${prefix}`, serverType: "Ollama", cachedModels: [cached], lastScanned: 12345 },
	]);
	try {
		// 1. The member does not run: pi starts with the cached catalogue.
		const listed = await runPi(fixture.home, "desk-ollama");
		assert.deepEqual(listedModels(listed.stdout, "desk-ollama").map((row) => row.id), [cached.id]);
		assert.deepEqual(mock.requests, ["/running"]);
		assert.doesNotMatch(listed.stderr, /desk-ollama/);
		let saved = readConfig(fixture.configPath)[0];
		assert.equal(saved.lastScanSkipped, "engine-not-running");
		assert.equal(saved.lastScanError, undefined);
		assert.equal(saved.lastScanned, 12345);
		assert.deepEqual(saved.cachedModels, [cached]);

		// 2. Status, doctor and rescan-all send no request to the member.
		assert.match(await runDiscover(fixture.home, "status"), /desk-ollama: engine not running/);
		assert.match(await runDiscover(fixture.home, "rescan-all"), /1 not scanned \(engine not running/);
		assert.deepEqual([...new Set(mock.requests)], ["/running"]);

		// 3. A rescan of the one source is an explicit action. It scans the member.
		const rescan = await runDiscover(fixture.home, "source rescan desk-ollama");
		assert.match(rescan, /This scan starts the llama-swap engine "ollama" and stops the engine that runs now\./);
		assert.match(rescan, /Re-scanned "desk-ollama" \(Ollama\): 11 model\(s\) live\./);
		assert.ok(mock.requests.includes(`${prefix}/v1/models`));
		saved = readConfig(fixture.configPath)[0];
		assert.equal(saved.lastScanSkipped, undefined);
		assert.equal((saved.cachedModels as unknown[]).length, 11);

		// 3b. llama-swap answers /running with HTTP 500: the state is not known, and the member gets no request.
		runningMember = "";
		mock.requests.length = 0;
		const unknown = await runPi(fixture.home, "desk-ollama");
		assert.equal(listedModels(unknown.stdout, "desk-ollama").length, 11);
		assert.deepEqual(mock.requests, ["/running"]);
		assert.doesNotMatch(unknown.stderr, /desk-ollama/);
		assert.equal(readConfig(fixture.configPath)[0].lastScanSkipped, "engine-state-unknown");
		assert.match(await runDiscover(fixture.home, "rescan-all"), /1 not scanned \(engine state unknown/);
		assert.match(await runDiscover(fixture.home, "source defaults desk-ollama ctx 65536"), /Fallback defaults saved/);
		assert.deepEqual([...new Set(mock.requests)], ["/running"]);

		// 4. The member runs now: the start of pi scans it.
		runningMember = "ollama";
		mock.requests.length = 0;
		assert.equal(listedModels((await runPi(fixture.home, "desk-ollama")).stdout, "desk-ollama").length, 11);
		assert.deepEqual([...new Set(mock.requests)].sort(), ["/running", `${prefix}/api/ps`, `${prefix}/api/tags`, `${prefix}/v1/models`]);
		// The chat request goes to the member path.
		await runInference(fixture.home, "desk-ollama", "qwen3.8-27b:latest", "off");
		assert.equal(mock.requests.at(-1), `${prefix}/v1/chat/completions`);
		assert.equal(mock.lastChat().reasoning_effort, "none");
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

// ---------------------------------------------------------------------------
// No thinking control: Inkling 2 Mini on Ollama and LM Studio (probes of 2026-11-28)
// ---------------------------------------------------------------------------

const ALL_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The pi columns of one model row of `--list-models`: provider, model, context, max-out, thinking, images. */
function listedColumns(stdout: string, provider: string, id: string): string[] | undefined {
	return stdout
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.find((columns) => columns[0] === provider && columns[1] === id);
}

/** One request at a pi level. The result is the request body and the wire-log line. */
async function requestAt(home: string, mock: FakeServer, provider: string, modelId: string, level: string, logPath: string) {
	writeFileSync(logPath, "");
	await runPrint(home, ["--provider", provider, "--model", modelId, "--thinking", level, "--print", "Reply briefly."], {
		PI_MODEL_DISCOVERY_WIRE_LOG: logPath,
	});
	const lines = readFileSync(logPath, "utf8").trim().split("\n");
	assert.equal(lines.length, 1, `${modelId} at ${level}: one wire line`);
	return { body: mock.lastChat(), wire: JSON.parse(lines[0]) as { piModel: string; thinkingLevel: string } };
}

/**
 * The checks of one engine. The engine reports no thinking control. Thus pi offers "off" only and
 * clamps each other level to "off". No request has a thinking field. Each request has the family
 * sampling (temperature 1) and the real model id.
 */
async function assertNoThinkingField(source: string, id: string, mock: FakeServer): Promise<void> {
	// An older stored preset with thinking values (auto-rewritten away in 0.14.0)
	// plus a valid custom sampling-only preset (kept by the rewrite).
	const stale = { slug: "stale", chatTemplateKwargs: { reasoning_effort: "high", preserve_thinking: true }, sampling: { temperature: 0.9 }, exposeAsModel: true };
	const warm = { slug: "warm", sampling: { temperature: 0.9 }, exposeAsModel: true };
	const fixture = makeHome([{ name: source, baseUrl: mock.baseUrl, modelProfiles: { [id]: [stale, warm] } }]);
	const logPath = join(fixture.home, "wire.jsonl");
	const noThinking = (body: Body, what: string) => {
		assert.equal(body.reasoning_effort, undefined, `${what}: reasoning_effort`);
		assert.equal(body.chat_template_kwargs, undefined, `${what}: chat_template_kwargs`);
	};
	try {
		const listed = await runPi(fixture.home, source);
		// Auto-rewrite dropped @stale, kept @warm, and added @adaptive.
		assert.deepEqual(listedModels(listed.stdout, source).map((row) => row.id), [id, `${id}@adaptive`, `${id}@warm`]);
		// pi: no thinking, image input yes.
		assert.deepEqual(listedColumns(listed.stdout, source, id)?.slice(4, 6), ["no", "yes"]);

		// 1. The base model: pi clamps each level to "off". The wire log shows the clamped level.
		for (const level of ALL_LEVELS) {
			const { body, wire } = await requestAt(fixture.home, mock, source, id, level, logPath);
			assert.equal(body.model, id);
			assert.equal(wire.thinkingLevel, "off", `base model at ${level}: the wire level`);
			noThinking(body, `base model at ${level}`);
			assert.equal(body.temperature, 1, `base model at ${level}: temperature`);
		}

		// 2. The fixed alias of the custom sampling preset: its sampling, and no thinking value.
		const fixedAlias = await requestAt(fixture.home, mock, source, `${id}@warm`, "high", logPath);
		assert.equal(fixedAlias.body.model, id);
		noThinking(fixedAlias.body, "fixed alias");
		assert.equal(fixedAlias.body.temperature, 0.9);

		// 3. The recommended presets: one preset "default", and the adaptive alias.
		assert.match(await runDiscover(fixture.home, `preset defaults ${source} ${id} --yes`), /Copied 1 recommended preset\(s\) of Inkling 2 Mini/);
		for (const level of ["off", "high", "max"]) {
			const { body, wire } = await requestAt(fixture.home, mock, source, `${id}@adaptive`, level, logPath);
			assert.equal(body.model, id);
			assert.equal(wire.thinkingLevel, "off", `adaptive alias at ${level}: the wire level`);
			noThinking(body, `adaptive alias at ${level}`);
			assert.equal(body.temperature, 1);
		}

		// 4. The user sets Reasoning on: pi offers the levels, and still no thinking field goes out.
		assert.match(await runDiscover(fixture.home, `model ${id} reasoning on --source ${source}`), /Reasoning/);
		for (const model of [id, `${id}@adaptive`]) {
			const { body, wire } = await requestAt(fixture.home, mock, source, model, "high", logPath);
			assert.equal(wire.thinkingLevel, "high", `${model} with Reasoning on`);
			noThinking(body, `${model} with Reasoning on`);
			assert.equal(body.temperature, 1);
		}
	} finally {
		fixture.cleanup();
	}
}

test("Ollama Inkling: no thinking capability, thus no request sends a thinking field at any level", { concurrency: false }, async () => {
	const id = "inkling-2-mini:latest";
	// The /api/tags entry is built from the reported values of 2026-11-28, not captured (see its `_note`).
	const mock = await startFakeServer({
		models: [{ id, object: "model", created: 1795850880, owned_by: "library" }],
		routes: {
			"/api/tags": engineFixture("ollama-api-tags-inkling-reported.json"),
			"/api/ps": { models: [{ name: id, model: id, context_length: 65536 }] },
		},
	});
	try {
		await assertNoThinkingField("ollama", id, mock);
	} finally {
		await mock.close();
	}
});

test("LM Studio Inkling: the dflash drafters are hidden, and the id with a slash gets no thinking field", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("lmstudio-v1-models-inkling.json").data as Body[],
		headers: { "x-powered-by": "Express" },
		routes: {
			"/api/v0/models": engineFixture("lmstudio-api-v0-models-inkling.json"),
			"/api/v1/models": engineFixture("lmstudio-api-v1-models-inkling.json"),
		},
	});
	try {
		await assertNoThinkingField("lmstudio", "ggml-org/inkling-2-mini", mock);
	} finally {
		await mock.close();
	}
});

// ---------------------------------------------------------------------------
// Basalt (direct, /upstream/<member> fail-closed, and mixed llama-swap)
// ---------------------------------------------------------------------------

test("Basalt direct: discovers 1M context and vision, sends preserve_reasoning and repetition_penalty", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("basalt-v1-models.json").data as Body[],
		props: engineFixture("basalt-props.json"),
		headers: { server: "BaseHTTP/0.6 Python/3.12.13" },
	});
	const fixture = makeHome([
		{
			name: "basalt",
			baseUrl: mock.baseUrl,
			modelProfiles: {
				"qwen4-35b": [
					{
						slug: "strict",
						chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "low", preserve_thinking: false },
						sampling: { temperature: 0.6, repetitionPenalty: 1.08 },
						exposeAsModel: true,
					},
				],
			},
		},
	]);
	try {
		const listed = await runPi(fixture.home, "basalt");
		const cols = listedColumns(listed.stdout, "basalt", "qwen4-35b");
		assert.ok(cols, `missing qwen4-35b in:\n${listed.stdout}`);
		assert.equal(cols[2], "1M");
		assert.deepEqual(cols.slice(4, 6), ["yes", "yes"]);
		assert.equal(readConfig(fixture.configPath)[0].serverType, "Basalt");

		await runInference(fixture.home, "basalt", "qwen4-35b", "off");
		assert.deepEqual(controlled(mock.lastChat()), {
			temperature: 0.7,
			top_p: 0.8,
			top_k: 20,
			min_p: 0,
			presence_penalty: 1.5,
			chat_template_kwargs: { enable_thinking: false, preserve_reasoning: true },
		});

		await runInference(fixture.home, "basalt", "qwen4-35b", "max");
		assert.deepEqual(controlled(mock.lastChat()), {
			temperature: 1,
			top_p: 0.95,
			top_k: 20,
			min_p: 0,
			presence_penalty: 0,
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "max", preserve_reasoning: true },
		});

		await runInference(fixture.home, "basalt", "qwen4-35b@strict", "low");
		assert.equal(mock.lastChat().model, "qwen4-35b");
		assert.deepEqual(controlled(mock.lastChat()), {
			temperature: 0.6,
			repetition_penalty: 1.08,
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low", preserve_reasoning: false },
		});
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("Basalt behind llama-swap /upstream/basalt-qwen4: fail-closed when idle, enriches when ready", { concurrency: false }, async () => {
	const prefix = "/upstream/basalt-qwen4";
	let runningMember = "llamacpp";
	const mock = await startFakeServer({
		prefix,
		models: engineFixture("basalt-v1-models.json").data as Body[],
		props: engineFixture("basalt-props.json"),
		routes: {
			"/running": () => ({ running: runningMember ? [{ model: runningMember, state: "ready" }] : [] }),
		},
	});
	const cached = { id: "qwen4-35b", owned_by: "basalt", context_length: 1000000 };
	const fixture = makeHome([
		{
			name: "desk-basalt",
			baseUrl: `${mock.baseUrl}${prefix}`,
			serverType: "Basalt",
			cachedModels: [cached],
			lastScanned: 12345,
		},
	]);
	try {
		// 1. Unloaded: zero requests to /upstream/basalt-qwen4.
		const idle = await runPi(fixture.home, "desk-basalt");
		assert.deepEqual(listedModels(idle.stdout, "desk-basalt").map((r) => r.id), ["qwen4-35b"]);
		assert.deepEqual(mock.requests, ["/running"]);
		assert.equal(readConfig(fixture.configPath)[0].lastScanSkipped, "engine-not-running");

		// 2. Ready: scans /upstream/basalt-qwen4/v1/models and /props cleanly.
		runningMember = "basalt-qwen4";
		mock.requests.length = 0;
		const ready = await runPi(fixture.home, "desk-basalt");
		const cols = listedColumns(ready.stdout, "desk-basalt", "qwen4-35b");
		assert.ok(cols);
		assert.equal(cols[2], "1M");
		assert.deepEqual(cols.slice(4, 6), ["yes", "yes"]);
		assert.deepEqual([...new Set(mock.requests)].sort(), ["/running", `${prefix}/props`, `${prefix}/v1/models`]);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("mixed llama-swap: ready Basalt and unloaded llama.cpp get distinct wire keys with zero unloaded probes", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("llamaswap-v1-models-basalt-loaded.json").data as Body[],
		routes: {
			"/running": engineFixture("llamaswap-running-basalt.json"),
			"/upstream/basalt-qwen4/v1/models": engineFixture("basalt-v1-models.json"),
			"/upstream/basalt-qwen4/props": engineFixture("basalt-props.json"),
			"/upstream/llamacpp/v1/models": 500,
			"/upstream/llamacpp/props": 500,
			"/upstream/embed-gemma2/v1/models": 500,
		},
	});
	const tuned = {
		slug: "tuned",
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
		sampling: { repetitionPenalty: 1.07 },
		exposeAsModel: true,
	};
	const fixture = makeHome([
		{
			name: "desktop",
			baseUrl: mock.baseUrl,
			modelProfiles: {
				"qwen4-35b": [tuned],
				"qwen3.8-27b": [{ ...tuned, chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true } }],
			},
		},
	]);
	try {
		const listed = await runPi(fixture.home, "desktop");
		assert.equal(readConfig(fixture.configPath)[0].serverType, "llama-swap");
		// Zero probes to unloaded members.
		assert.deepEqual([...new Set(mock.requests)].sort(), [
			"/running",
			"/upstream/basalt-qwen4/props",
			"/upstream/basalt-qwen4/v1/models",
			"/v1/models",
		]);
		const q4Cols = listedColumns(listed.stdout, "desktop", "qwen4-35b");
		assert.ok(q4Cols, `missing qwen4-35b in:\n${listed.stdout}`);
		assert.equal(q4Cols[2], "1M");
		assert.deepEqual(q4Cols.slice(4, 6), ["yes", "yes"]);

		// Basalt model sends repetition_penalty + preserve_reasoning.
		await runInference(fixture.home, "desktop", "qwen4-35b@tuned", "max");
		assert.equal(mock.lastChat().model, "qwen4-35b");
		assert.deepEqual(controlled(mock.lastChat()), {
			repetition_penalty: 1.07,
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_reasoning: true },
		});

		// llama.cpp model on the SAME source sends repeat_penalty + preserve_thinking.
		await runInference(fixture.home, "desktop", "qwen3.8-27b@tuned", "max");
		assert.equal(mock.lastChat().model, "qwen3.8-27b");
		assert.deepEqual(controlled(mock.lastChat()), {
			repeat_penalty: 1.07,
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true },
		});
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("Basalt standalone --lazy and starting/503: registers 1M+vision idle and preserves cache during boot 503", { concurrency: false }, async () => {
	let booting = false;
	const lazyModels = engineFixture("basalt-lazy-v1-models.json");
	const startingModels = engineFixture("basalt-starting-v1-models.json");
	const lazyProps = engineFixture("basalt-lazy-props.json");
	const mock = await startFakeServer({
		models: lazyModels.data as Body[],
		headers: { server: "BaseHTTP/0.6 Python/3.12.13" },
		routes: {
			"/v1/models": () => (booting ? startingModels : lazyModels),
			"/props": () => (booting ? 503 : lazyProps),
		},
	});
	const fixture = makeHome([{ name: "basalt-lazy", baseUrl: mock.baseUrl }]);
	try {
		// 1. Idle --lazy: 1M context, vision, thinking, preserve_reasoning.
		const idle = await runPi(fixture.home, "basalt-lazy");
		const cols = listedColumns(idle.stdout, "basalt-lazy", "qwen4-35b");
		assert.ok(cols, `missing qwen4-35b in:\n${idle.stdout}`);
		assert.equal(cols[2], "1M");
		assert.deepEqual(cols.slice(4, 6), ["yes", "yes"]);

		// 2. Booting (--gpu-plan): status=starting and /props=503 must NOT break scan or drop preserve_reasoning.
		booting = true;
		const duringBoot = await runPi(fixture.home, "basalt-lazy");
		const bootCols = listedColumns(duringBoot.stdout, "basalt-lazy", "qwen4-35b");
		assert.ok(bootCols);
		assert.equal(bootCols[2], "1M");
		assert.deepEqual(bootCols.slice(4, 6), ["yes", "yes"]);

		await runInference(fixture.home, "basalt-lazy", "qwen4-35b", "medium");
		assert.deepEqual(controlled(mock.lastChat()), {
			temperature: 1,
			top_p: 0.95,
			top_k: 20,
			min_p: 0,
			presence_penalty: 0,
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_reasoning: true },
		});
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("Basalt multi-model (--config): enriches each model via /props?model=<id>", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("basalt-multi-v1-models.json").data as Body[],
		headers: { server: "BaseHTTP/0.6 Python/3.12.13" },
		routes: {
			"/props": engineFixture("basalt-props.json"),
			"/props?model=qwen4-35b": engineFixture("basalt-props.json"),
			"/props?model=gemma4-26b": engineFixture("basalt-multi-props-gemma4.json"),
		},
	});
	const fixture = makeHome([{ name: "basalt-multi", baseUrl: mock.baseUrl }]);
	try {
		const listed = await runPi(fixture.home, "basalt-multi");
		const q4 = listedColumns(listed.stdout, "basalt-multi", "qwen4-35b");
		const g4 = listedColumns(listed.stdout, "basalt-multi", "gemma4-26b");
		assert.ok(q4 && g4, `missing models in:\n${listed.stdout}`);
		assert.equal(q4[2], "1M");
		assert.equal(g4[2], "262.1K");
		assert.deepEqual([...new Set(mock.requests)].sort(), [
			"/props?model=gemma4-26b",
			"/props?model=qwen4-35b",
			"/v1/models",
		]);

		await runInference(fixture.home, "basalt-multi", "qwen4-35b", "medium");
		assert.deepEqual(controlled(mock.lastChat()).chat_template_kwargs, {
			enable_thinking: true,
			reasoning_effort: "high",
			preserve_reasoning: true,
		});

		await runInference(fixture.home, "basalt-multi", "gemma4-26b", "max");
		assert.deepEqual(controlled(mock.lastChat()).chat_template_kwargs, {
			enable_thinking: true,
		});
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("llama-swap cold metadata (issue #264): registers 1M+vision+Basalt wire keys on cold start with zero upstream probes", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("llamaswap-v1-models-metadata-cold.json").data as Body[],
		routes: {
			"/running": { running: [] },
			"/upstream/basalt-qwen4/v1/models": 500,
			"/upstream/basalt-qwen4/props": 500,
			"/upstream/custom-text-member/v1/models": 500,
		},
	});
	const tuned = {
		slug: "tuned",
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high" },
		sampling: { repetitionPenalty: 1.06 },
		exposeAsModel: true,
	};
	const fixture = makeHome([
		{
			name: "swap-cold",
			baseUrl: mock.baseUrl,
			defaultContextWindow: 128000,
			modelProfiles: {
				"qwen4-35b": [tuned],
				"my-plain-chat": [{ slug: "plain", sampling: { repetitionPenalty: 1.06 }, exposeAsModel: true }],
			},
		},
	]);
	try {
		const listed = await runPi(fixture.home, "swap-cold");
		assert.deepEqual([...new Set(mock.requests)].sort(), ["/running", "/v1/models"]);
		const q4 = listedColumns(listed.stdout, "swap-cold", "qwen4-35b");
		const plain = listedColumns(listed.stdout, "swap-cold", "my-plain-chat");
		assert.ok(q4 && plain, `missing models in:\n${listed.stdout}`);
		assert.equal(q4[2], "1M");
		assert.deepEqual(q4.slice(4, 6), ["yes", "yes"]);
		assert.equal(plain[2], "65.5K");
		assert.deepEqual(plain.slice(4, 6), ["no", "no"]);

		// Cold Basalt alias sends repetition_penalty (never repeat_penalty).
		await runInference(fixture.home, "swap-cold", "qwen4-35b@tuned", "max");
		assert.deepEqual(controlled(mock.lastChat()), {
			repetition_penalty: 1.06,
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" },
		});

		// Cold llama.cpp alias (inherited from parent type="model") sends repeat_penalty.
		await runInference(fixture.home, "swap-cold", "my-plain-chat@plain", "off");
		assert.deepEqual(controlled(mock.lastChat()), {
			repeat_penalty: 1.06,
		});
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("v2 -> v3 startup migration: cleans redundant @adaptive + orphans, updates settings.json with backups, keeps base adaptive", { concurrency: false }, async () => {
	const rawModel = { id: "qwen4-35b-a3b", owned_by: "omlx", context_window: 262144, max_tokens: 32768 };
	const mock = await startFakeServer({ models: [rawModel] });
	const registry = loadBundledFamilies();
	const resolved = resolveModel({}, extractModelConfig(rawModel), registry, "oMLX");
	assert.ok(resolved.defaults, "expected bundled defaults for qwen4-35b-a3b");

	const fixture = makeHome([
		{
			name: "v2-omlx",
			baseUrl: mock.baseUrl,
			serverType: "oMLX",
			cachedModels: [rawModel],
			modelProfiles: {
				"qwen4-35b-a3b": structuredClone(resolved.defaults.presets),
				"Ghost-Model": [{ slug: "old", exposeAsModel: false, sampling: { temperature: 0.7 } }],
			},
			modelProfileRouting: {
				"qwen4-35b-a3b": structuredClone(resolved.defaults.routing),
				"Ghost-Model": {
					enabled: true,
					aliasSlug: "adaptive",
					levels: { off: "old", minimal: "old", low: "old", medium: "old", high: "old", xhigh: "old", max: "old" },
				},
			},
			modelProfileFamily: {
				"qwen4-35b-a3b": "qwen4",
				"Ghost-Model": "qwen3.5",
			},
		},
	]);
	const agentDir = join(fixture.home, ".pi", "agent");
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify(
			{
				defaultProvider: "v2-omlx",
				defaultModel: "qwen4-35b-a3b@adaptive",
				enabledModels: ["v2-omlx/qwen4-35b-a3b@adaptive"],
			},
			null,
			2,
		) + "\n",
	);
	try {
		const listed = await runPi(fixture.home, "v2-omlx");
		assert.match(listed.stderr, /v3 migration/);
		assert.ok(listedColumns(listed.stdout, "v2-omlx", "qwen4-35b-a3b"), `expected base model in:\n${listed.stdout}`);
		assert.equal(listedColumns(listed.stdout, "v2-omlx", "qwen4-35b-a3b@adaptive"), undefined);

		const files = readdirSync(agentDir);
		assert.ok(files.some((f) => f.startsWith("model-discovery.json.bak-")), `expected config backup in ${files.join(", ")}`);
		assert.ok(files.some((f) => f.startsWith("settings.json.bak-")), `expected settings backup in ${files.join(", ")}`);

		const savedProviders = JSON.parse(readFileSync(fixture.configPath, "utf8")) as Array<Record<string, unknown>>;
		assert.equal(savedProviders[0].profileSchemaVersion, 3);
		assert.equal(savedProviders[0].modelProfiles, undefined);
		assert.equal(savedProviders[0].modelProfileRouting, undefined);
		assert.equal(savedProviders[0].modelProfileFamily, undefined);

		const savedSettings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		assert.equal(savedSettings.defaultModel, "qwen4-35b-a3b");
		assert.deepEqual(savedSettings.enabledModels, ["v2-omlx/qwen4-35b-a3b"]);

		// Base model still sends full adaptive Qwen 4 defaults without needing @adaptive.
		await runInference(fixture.home, "v2-omlx", "qwen4-35b-a3b", "medium");
		assert.deepEqual(controlled(mock.lastChat()).chat_template_kwargs, {
			enable_thinking: true,
			reasoning_effort: "high",
			preserve_thinking: true,
		});
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("v0.17.0 compat (PI_CACHE_RETENTION=long): omits store/prompt_cache_key/prompt_cache_retention on all local engines and sends x-session-id ONLY to Basalt", { concurrency: false }, async () => {
	const omlx = await startFakeServer({
		models: [{ id: "Qwen3.8-27B", owned_by: "omlx", context_window: 262144, max_tokens: 32768 }],
		headers: { "x-powered-by": "oMLX" },
	});
	const basalt = await startFakeServer({
		models: engineFixture("basalt-v1-models.json").data as Body[],
		headers: { server: "BaseHTTP/0.6 Python/3.12.13" },
		props: engineFixture("basalt-props.json"),
	});
	const llamacpp = await startFakeServer({
		models: [{ id: "qwen3.8-27b", owned_by: "llamacpp", context_length: 131072 }],
		headers: { server: "llama.cpp" },
	});
	const lmstudio = await startFakeServer({
		models: [{ id: "qwen3.8-27b", object: "model", owned_by: "organization_owner" }],
	});
	const fixture = makeHome([
		{ name: "e2e-omlx", baseUrl: omlx.baseUrl, profileSchemaVersion: 3 },
		{ name: "e2e-basalt", baseUrl: basalt.baseUrl, profileSchemaVersion: 3 },
		{ name: "e2e-llama", baseUrl: llamacpp.baseUrl, profileSchemaVersion: 3 },
		{ name: "e2e-lms", baseUrl: lmstudio.baseUrl, profileSchemaVersion: 3 },
	]);
	const env = { PI_CACHE_RETENTION: "long" };
	try {
		const checks: Array<{ provider: string; modelId: string; server: FakeServer; expectSessionId: boolean }> = [
			{ provider: "e2e-omlx", modelId: "Qwen3.8-27B", server: omlx, expectSessionId: false },
			{ provider: "e2e-basalt", modelId: "qwen4-35b", server: basalt, expectSessionId: true },
			{ provider: "e2e-llama", modelId: "qwen3.8-27b", server: llamacpp, expectSessionId: false },
			{ provider: "e2e-lms", modelId: "qwen3.8-27b", server: lmstudio, expectSessionId: false },
		];
		for (const check of checks) {
			await runInference(fixture.home, check.provider, check.modelId, "off", env);
			const body = check.server.lastChat();
			const headers = check.server.lastChatHeaders();
			assert.equal("store" in body, false, `${check.provider} must not send store`);
			assert.equal("prompt_cache_key" in body, false, `${check.provider} must not send prompt_cache_key`);
			assert.equal("prompt_cache_retention" in body, false, `${check.provider} must not send prompt_cache_retention`);
			assert.equal(headers["session_id"], undefined, `${check.provider} must not send OpenAI session_id`);
			assert.equal(headers["x-session-affinity"], undefined, `${check.provider} must not send x-session-affinity`);
			if (check.expectSessionId) {
				assert.equal(typeof headers["x-session-id"], "string", `${check.provider} must send x-session-id`);
				assert.ok((headers["x-session-id"] as string).length > 0, `${check.provider} x-session-id must be non-empty`);
			} else {
				assert.equal(headers["x-session-id"], undefined, `${check.provider} must NOT send x-session-id`);
			}
		}
	} finally {
		await Promise.all([omlx.close(), basalt.close(), llamacpp.close(), lmstudio.close()]);
		fixture.cleanup();
	}
});

test("mixed llama-swap (PI_CACHE_RETENTION=long): sends x-session-id ONLY to Basalt model (and its alias), NOT to llama.cpp model on the same source", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("llamaswap-v1-models-basalt-loaded.json").data as Body[],
		routes: {
			"/running": engineFixture("llamaswap-running-basalt.json"),
			"/upstream/basalt-qwen4/v1/models": engineFixture("basalt-v1-models.json"),
			"/upstream/basalt-qwen4/props": engineFixture("basalt-props.json"),
			"/upstream/llamacpp/v1/models": 500,
			"/upstream/llamacpp/props": 500,
		},
	});
	const tuned = {
		slug: "tuned",
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high" },
		sampling: { temperature: 0.6 },
		exposeAsModel: true,
	};
	const fixture = makeHome([
		{
			name: "mixed-swap",
			baseUrl: mock.baseUrl,
			defaultContextWindow: 128000,
			profileSchemaVersion: 3,
			modelProfiles: {
				"qwen4-35b": [tuned],
				"qwen3.8-27b": [{ slug: "tuned", sampling: { temperature: 0.6 }, exposeAsModel: true }],
			},
		},
	]);
	const env = { PI_CACHE_RETENTION: "long" };
	try {
		// Basalt base model and fixed alias on mixed llama-swap both receive x-session-id and zero cloud cache fields.
		for (const basaltId of ["qwen4-35b", "qwen4-35b@tuned"]) {
			await runInference(fixture.home, "mixed-swap", basaltId, "medium", env);
			const body = mock.lastChat();
			const headers = mock.lastChatHeaders();
			assert.equal(body.model, "qwen4-35b");
			assert.equal("store" in body, false);
			assert.equal("prompt_cache_key" in body, false);
			assert.equal("prompt_cache_retention" in body, false);
			assert.equal(typeof headers["x-session-id"], "string", `${basaltId} must receive x-session-id`);
			assert.ok((headers["x-session-id"] as string).length > 0);
		}

		// llama.cpp base model and fixed alias on the SAME source must NOT receive x-session-id.
		for (const llamaId of ["qwen3.8-27b", "qwen3.8-27b@tuned"]) {
			await runInference(fixture.home, "mixed-swap", llamaId, "off", env);
			const body = mock.lastChat();
			const headers = mock.lastChatHeaders();
			assert.equal(body.model, "qwen3.8-27b");
			assert.equal("store" in body, false);
			assert.equal("prompt_cache_key" in body, false);
			assert.equal("prompt_cache_retention" in body, false);
			assert.equal(headers["x-session-id"], undefined, `${llamaId} must NOT receive x-session-id`);
		}
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("response_format.json_schema.schema with nested $defs/$ref and maxLength=2000 is repaired deterministically through real pi", { concurrency: false }, async () => {
	const mock = await startFakeServer({
		models: engineFixture("basalt-v1-models.json").data as Body[],
		headers: { server: "BaseHTTP/0.6 Python/3.12.13" },
		props: engineFixture("basalt-props.json"),
	});
	const fixture = makeHome([{ name: "local-basalt", baseUrl: mock.baseUrl, profileSchemaVersion: 3 }]);
	// Helper extension loaded BEFORE model-discovery so its before_provider_request injects a
	// nested-$defs/$ref + maxLength:2000 response_format.json_schema.schema for model-discovery to repair.
	const injectorPath = join(fixture.home, "inject-response-format.ts");
	writeFileSync(
		injectorPath,
		`export default function (pi) {
	pi.on("before_provider_request", (event) => {
		const payload = event.payload && typeof event.payload === "object" ? { ...event.payload } : event.payload;
		if (!payload || typeof payload !== "object") return undefined;
		payload.response_format = {
			type: "json_schema",
			json_schema: {
				name: "structured_reply",
				strict: true,
				schema: {
					type: "object",
					properties: {
						tags: {
							type: "array",
							items: {
								$ref: "#/$defs/Tag",
								$defs: {
									Tag: { type: "string", maxLength: 2000 },
								},
							},
						},
					},
					required: ["tags"],
					additionalProperties: false,
				},
			},
		};
		return payload;
	});
}
`,
	);
	try {
		const runOnce = () =>
			new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
				const child = execFile(
					"pi",
					[
						"--no-approve",
						"--no-extensions",
						"-e",
						injectorPath,
						"-e",
						extensionPath,
						"--no-skills",
						"--no-prompt-templates",
						"--no-themes",
						"--no-context-files",
						"--no-tools",
						"--no-session",
						"--provider",
						"local-basalt",
						"--model",
						"qwen4-35b",
						"--thinking",
						"off",
						"--print",
						"Reply briefly.",
					],
					{ env: piEnvironment(fixture.home), encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
					(error, stdout, stderr) => {
						if (error) reject(new Error(`pi failed: ${error.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
						else resolve({ stdout, stderr });
					},
				);
				child.stdin?.end();
			});

		await runOnce();
		const first = mock.lastChat().response_format as {
			type?: string;
			json_schema?: { name?: string; schema?: { properties?: { tags?: { items?: Record<string, unknown> } } } };
		};
		assert.equal(first?.type, "json_schema");
		assert.equal(first?.json_schema?.name, "structured_reply");
		const tagItem = first?.json_schema?.schema?.properties?.tags?.items;
		assert.deepEqual(tagItem, { type: "string", maxLength: 2001 });
		assert.equal(JSON.stringify(first).includes("$defs"), false, "no $defs left after repair");
		assert.equal(JSON.stringify(first).includes("$ref"), false, "no $ref left after repair");

		// Determinism check: second identical run produces byte-identical repaired response_format.
		await runOnce();
		const second = mock.lastChat().response_format;
		assert.equal(JSON.stringify(second), JSON.stringify(first), "repair must be byte-deterministic across turns");
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("oMLX issue #1: qwen4-35b-a3b with only reasoning_levels registers thinking: yes and sends Qwen 4 controls and sampling", { concurrency: false }, async () => {
	const mock = await omlxServer([
		{
			id: "qwen4-35b-a3b",
			modelType: "vlm",
			status: {
				thinking_default: null,
				preserve_thinking_default: null,
				reasoning_efforts: null,
				reasoning_levels: ["off", "low", "high", "xhigh"],
			},
		},
	]);
	const fixture = makeHome([{ name: "omlx-qwen4", baseUrl: mock.baseUrl }]);
	try {
		const listed = await runPi(fixture.home, "omlx-qwen4");
		const header = listed.stdout.split("\n").find((line) => /\bthinking\b/.test(line) && /\bimages\b/.test(line));
		const line = listed.stdout.split("\n").find((entry) => entry.includes("qwen4-35b-a3b"));
		assert.ok(header && line, `missing qwen4-35b-a3b row in:\n${listed.stdout}`);
		const thinkingCol = line.slice(header.indexOf("thinking")).trim().split(/\s+/)[0];
		const imagesCol = line.slice(header.indexOf("images")).trim().split(/\s+/)[0];
		assert.equal(thinkingCol, "yes", `expected thinking: yes in:\n${listed.stdout}`);
		assert.equal(imagesCol, "yes", `expected images: yes in:\n${listed.stdout}`);

		const expectedByLevel: Record<Level, Body> = {
			off: {
				chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
				...QWEN38_OFF,
			},
			low: {
				chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low", preserve_thinking: true },
				...QWEN38_ON,
			},
			medium: {
				chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
				...QWEN38_ON,
			},
			max: {
				chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true },
				...QWEN38_ON,
			},
		};
		for (const level of LEVELS) {
			await runInference(fixture.home, "omlx-qwen4", "qwen4-35b-a3b", level);
			assert.equal(mock.lastChat().model, "qwen4-35b-a3b");
			assert.deepEqual(controlled(mock.lastChat()), expectedByLevel[level], `qwen4-35b-a3b at ${level}`);
		}
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("Splash standalone: detects Splash despite GGUF colon ID, registers thinking/image/1M ctx, sends chat_template_kwargs + repetition_penalty, and handles NO_REASONING", { concurrency: false }, async () => {
	const qwen4Id = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL";
	const flintId = "flint-chat";
	const mock = await startFakeServer({
		headers: { server: "Splash" },
		models: [
			{
				id: qwen4Id,
				object: "model",
				created: 0,
				owned_by: "splash",
				max_model_len: 1048576,
				context_length: 1048576,
				vision: true,
				input_modalities: ["text", "image", "pdf"],
				reasoning: { thinks: true, efforts: ["low", "high", "xhigh"], default: "high" },
			},
			{
				id: flintId,
				object: "model",
				created: 0,
				owned_by: "splash",
				max_model_len: 262144,
				context_length: 262144,
				vision: false,
				input_modalities: ["text"],
				reasoning: { thinks: null, efforts: [], default: null },
			},
		],
		routes: {
			"/status": {
				ready: true,
				capabilities: { max_context_tokens: 1048576 },
				vision: true,
				reasoning_switch: true,
				chat_template: { later_system: "patched", later_tools: "in_place" },
				weights: { released: false, restoring: false },
				frontend: { preparation_capacity: 4 },
				gpu_share: { percent: 100 },
				disk: { used_bytes: 2 * 1024 ** 3, capacity_bytes: 32 * 1024 ** 3, writes_gated: "no" },
				cache: { token_hit_rate: 0.9, reused_tokens: 9000, prompt_tokens: 10000, reused_disk_tokens: 1000 },
				metrics: { prefill_tokens_per_second: 500, decode_tokens_per_second: 75, draft_acceptance_rate: 0.72 },
				memory_pressure: "normal",
				thermal_state: "nominal",
			},
		},
	});
	const fixture = makeHome([
		{
			name: "splash-e2e",
			baseUrl: mock.baseUrl,
			profileSchemaVersion: 3,
			modelProfiles: {
				[qwen4Id]: [
					{
						slug: "rep-check",
						chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
						sampling: { temperature: 1, repetitionPenalty: 1.05 },
						exposeAsModel: true,
					},
				],
			},
		},
	]);
	const env = { PI_CACHE_RETENTION: "long" };
	try {
		const listed = await runPi(fixture.home, "splash-e2e");
		const saved = readConfig(fixture.configPath)[0];
		assert.equal(saved.serverType, "Splash", "GGUF colon ID must be detected as Splash, not Ollama");

		const header = listed.stdout.split("\n").find((line) => /\bthinking\b/.test(line) && /\bimages\b/.test(line));
		assert.ok(header, `missing header in:\n${listed.stdout}`);
		const col = (id: string, name: string) => {
			const row = listed.stdout.split("\n").find((entry) => entry.includes(` ${id} `) || entry.includes(`\t${id}\t`));
			assert.ok(row, `missing row for ${id} in:\n${listed.stdout}`);
			return row.slice(header.indexOf(name)).trim().split(/\s+/)[0];
		};

		// Qwen4: thinking yes, images yes (pdf stripped), 1M context
		assert.equal(col(qwen4Id, "thinking"), "yes");
		assert.equal(col(qwen4Id, "images"), "yes");
		assert.match(col(qwen4Id, "context"), /^1(?:\.0)?M$/);

		// Flint NO_REASONING: thinking no, images no
		assert.equal(col(flintId, "thinking"), "no");
		assert.equal(col(flintId, "images"), "no");

		// Qwen4 inference at off/low/medium/max sends exact chat_template_kwargs + zero cloud cache fields / zero x-session-id
		const expectedByLevel: Record<Level, Body> = {
			off: { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true }, ...QWEN38_OFF },
			low: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low", preserve_thinking: true }, ...QWEN38_ON },
			medium: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true }, ...QWEN38_ON },
			max: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true }, ...QWEN38_ON },
		};
		for (const level of LEVELS) {
			await runInference(fixture.home, "splash-e2e", qwen4Id, level, env);
			const body = mock.lastChat();
			const headers = mock.lastChatHeaders();
			assert.equal(body.model, qwen4Id);
			assert.deepEqual(controlled(body), expectedByLevel[level], `Splash Qwen4 at ${level}`);
			assert.equal("store" in body, false);
			assert.equal("prompt_cache_key" in body, false);
			assert.equal("prompt_cache_retention" in body, false);
			assert.equal(headers["x-session-id"], undefined);
		}

		// Fixed alias with repetitionPenalty sends repetition_penalty (not repeat_penalty)
		await runInference(fixture.home, "splash-e2e", `${qwen4Id}@rep-check`, "off", env);
		const repBody = mock.lastChat();
		assert.equal(repBody.model, qwen4Id);
		assert.equal(repBody.repetition_penalty, 1.05);
		assert.equal(repBody.repeat_penalty, undefined);
		assert.deepEqual(repBody.chat_template_kwargs, {
			enable_thinking: true,
			reasoning_effort: "high",
			preserve_thinking: true,
		});

		// NO_REASONING model sends zero thinking fields on inference
		await runInference(fixture.home, "splash-e2e", flintId, "off", env);
		const flintBody = mock.lastChat();
		assert.equal(flintBody.model, flintId);
		assert.equal(flintBody.chat_template_kwargs, undefined);
		assert.equal(flintBody.reasoning_effort, undefined);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("vLLM: detects /version, registers models, sends repetition_penalty and zero cloud cache keys on real pi inference", { concurrency: false }, async () => {
	const modelId = "Qwen/Qwen3.8-27B";
	const mock = await startFakeServer({
		models: [{ id: modelId, owned_by: "vllm", root: modelId, max_model_len: 131072 }],
		routes: {
			"/version": { version: "0.11.0" },
		},
	});
	const fixture = makeHome([
		{
			name: "vllm-e2e",
			baseUrl: mock.baseUrl,
			profileSchemaVersion: 3,
			modelProfiles: {
				[modelId]: [
					{
						slug: "rep-check",
						chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "medium", preserve_thinking: true },
						sampling: { temperature: 0.8, repetitionPenalty: 1.07 },
						exposeAsModel: true,
					},
				],
			},
		},
	]);
	const env = { PI_CACHE_RETENTION: "long" };
	try {
		const listed = await runPi(fixture.home, "vllm-e2e");
		assert.match(listed.stdout, /Qwen\/Qwen3\.8-27B/);
		const saved = readConfig(fixture.configPath)[0];
		assert.equal(saved.serverType, "vLLM");

		await runInference(fixture.home, "vllm-e2e", `${modelId}@rep-check`, "off", env);
		const body = mock.lastChat();
		assert.equal(body.model, modelId);
		assert.equal(body.repetition_penalty, 1.07);
		assert.equal(body.repeat_penalty, undefined);
		assert.deepEqual(body.chat_template_kwargs, {
			enable_thinking: true,
			reasoning_effort: "medium",
			preserve_thinking: true,
		});
		assert.equal("store" in body, false);
		assert.equal("prompt_cache_key" in body, false);
		assert.equal("prompt_cache_retention" in body, false);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("SGLang: detects /get_server_info, registers context length, and runs real pi inference with zero cloud cache keys", { concurrency: false }, async () => {
	const modelId = "Qwen/Qwen3-32B";
	const mock = await startFakeServer({
		models: [{ id: modelId, owned_by: "sglang", root: modelId }],
		routes: {
			"/get_server_info": {
				version: "0.4.6",
				context_length: 65536,
				disable_radix_cache: false,
				max_total_num_tokens: 262144,
			},
		},
	});
	const fixture = makeHome([
		{
			name: "sglang-e2e",
			baseUrl: mock.baseUrl,
			profileSchemaVersion: 3,
			modelProfiles: {
				[modelId]: [
					{
						slug: "strict-json",
						chatTemplateKwargs: { enable_thinking: false },
						sampling: { temperature: 0.2, topP: 0.9, repetitionPenalty: 1.03 },
						exposeAsModel: true,
					},
				],
			},
		},
	]);
	const env = { PI_CACHE_RETENTION: "long" };
	try {
		const listed = await runPi(fixture.home, "sglang-e2e");
		assert.match(listed.stdout, /Qwen\/Qwen3-32B/);
		assert.match(listed.stdout, /65\.5K/);
		const saved = readConfig(fixture.configPath)[0];
		assert.equal(saved.serverType, "SGLang");

		await runInference(fixture.home, "sglang-e2e", `${modelId}@strict-json`, "off", env);
		const body = mock.lastChat();
		assert.equal(body.model, modelId);
		assert.equal(body.repetition_penalty, 1.03);
		assert.equal(body.repeat_penalty, undefined);
		assert.equal(body.temperature, 0.2);
		assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
		assert.equal("store" in body, false);
		assert.equal("prompt_cache_key" in body, false);
		assert.equal("prompt_cache_retention" in body, false);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("/discover model <id> test runs headless agent readiness probe via real pi against a fake server", { concurrency: false }, async () => {
	const modelId = "Qwen3.8-27B";
	const mock = await startServer(async (request, response) => {
		const url = request.url ?? "";
		if (url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: [{ id: modelId, owned_by: "vllm", root: modelId, max_model_len: 131072 }] }));
			return;
		}
		if (url === "/version") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ version: "0.11.0" }));
			return;
		}
		if (url === "/v1/chat/completions") {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
			const tools = Array.isArray(body.tools) ? body.tools : [];
			const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role: string }>) : [];
			const kwargs = (body.chat_template_kwargs ?? {}) as Body;
			response.writeHead(200, { "content-type": "application/json" });
			if (tools.length > 0) {
				response.end(
					JSON.stringify({
						choices: [
							{
								message: {
									role: "assistant",
									content: null,
									tool_calls: [{ id: "call_1", type: "function", function: { name: "get_status", arguments: '{"target":{"service":"api"}}' } }],
								},
							},
						],
					}),
				);
				return;
			}
			if (messages.length >= 4) {
				response.end(
					JSON.stringify({
						choices: [{ message: { role: "assistant", content: "2" } }],
						usage: { prompt_tokens: 200, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 160 } },
					}),
				);
				return;
			}
			response.end(
				JSON.stringify({
					choices: [
						{
							message: {
								role: "assistant",
								content: "OK",
								...(kwargs.enable_thinking === true ? { reasoning_content: "step 1" } : {}),
							},
						},
					],
				}),
			);
			return;
		}
		response.writeHead(404);
		response.end();
	});
	const fixture = makeHome([
		{
			name: "probe-e2e",
			baseUrl: mock.baseUrl,
			serverType: "vLLM",
			cachedModels: [{ id: modelId, owned_by: "vllm", root: modelId, max_model_len: 131072 }],
			lastScanned: 1,
			profileSchemaVersion: 3,
		},
	]);
	try {
		const out = await runDiscover(fixture.home, `model ${modelId} test --source probe-e2e`);
		assert.match(out, /Agent Readiness: probe-e2e\/Qwen3\.8-27B \(vLLM\) — READY/);
		assert.match(out, /\[PASS\] tool-calling:/);
		assert.match(out, /\[PASS\] thinking-control:/);
		assert.match(out, /\[PASS\] kv-cache: Cache hit 80% \(160\/200 tok\)/);
	} finally {
		await mock.close();
		fixture.cleanup();
	}
});

test("/discover scan-local runs headlessly via real pi", { concurrency: false }, async () => {
	const fixture = makeHome([]);
	try {
		const out = await runDiscover(fixture.home, "scan-local");
		assert.match(out, /(?:Found \d+ local server|No local inference servers found on standard localhost ports)/);
	} finally {
		fixture.cleanup();
	}
});
