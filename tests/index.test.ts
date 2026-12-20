import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, initTheme } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.ts";
import { saveProviders, STORAGE_PATH, type DiscoveredProvider } from "../extensions/storage.ts";
import { CONFIG_PATH } from "../extensions/config.ts";
import { HOME_PANEL_ROWS } from "../extensions/ui/home.ts";
import { REPORT_PANEL_ROWS } from "@maheidem/pi-panel-kit";
import { modelDiscoveryVersion } from "../extensions/version.ts";

// The extension looks for new family data at each start. A test must not call the network.
process.env.PI_MODEL_DISCOVERY_NO_FAMILY_UPDATE = "1";

type CommandRegistration = {
	description?: string;
	getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
	handler(args: string, ctx: ExtensionCommandContext): Promise<void> | void;
};

type ToolRegistration = {
	name: string;
	parameters?: unknown;
	execute(toolCallId: string, params: { url: string; providerName?: string; apiKey?: string }): Promise<{
		content: Array<{ type: string; text: string }>;
		details: { providerName?: string; serverType?: string; modelCount?: number; profileCount?: number };
		isError?: boolean;
	}>;
};

function harness() {
	const commands = new Map<string, CommandRegistration>();
	const tools: ToolRegistration[] = [];
	const events: Array<string> = [];
	const eventHandlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const providers: Array<string> = [];
	const unregistered: string[] = [];
	/** The last model list that the extension gave to pi for each provider. */
	const registered = new Map<string, Array<Record<string, unknown>>>();
	const api = {
		registerCommand: (name: string, command: CommandRegistration) => commands.set(name, command),
		registerTool: (tool: ToolRegistration) => tools.push(tool),
		on: (event: string, handler?: (event: unknown, ctx: unknown) => unknown) => {
			events.push(event);
			if (handler) {
				const list = eventHandlers.get(event) ?? [];
				list.push(handler);
				eventHandlers.set(event, list);
			}
		},
		registerProvider: (name: string, config?: { models?: Array<Record<string, unknown>> }) => {
			providers.push(name);
			registered.set(name, config?.models ?? []);
		},
		unregisterProvider: (name: string) => { unregistered.push(name); },
		setModel: async () => {},
	} as unknown as ExtensionAPI;
	return { api, commands, tools, events, eventHandlers, providers, unregistered, registered };
}

function context(
	mode: "tui" | "print" | "rpc",
	customCalls: unknown[] = [],
	notifications: string[] = [],
	factories: unknown[] = [],
): ExtensionCommandContext {
	return {
		mode,
		hasUI: mode !== "print",
		ui: {
			notify: (message: string) => { notifications.push(message); },
			setStatus: () => {},
			custom: async (factory: unknown, options: unknown) => { customCalls.push(options); factories.push(factory); return null; },
			confirm: async () => false,
			input: async () => undefined,
		},
		modelRegistry: { find: () => undefined },
	} as unknown as ExtensionCommandContext;
}

async function captureConsole(work: () => Promise<void>): Promise<string> {
	const lines: string[] = [];
	const original = console.log;
	console.log = (...values: unknown[]) => { lines.push(values.join(" ")); };
	try {
		await work();
	} finally {
		console.log = original;
	}
	return lines.join("\n");
}

test("adapter registers one discover command and preserves the discover_models tool", async () => {
	const h = harness();
	await extension(h.api);
	assert.deepEqual([...h.commands.keys()], ["discover"]);
	assert.deepEqual(h.tools.map((tool) => (tool as unknown as { name: string }).name), ["discover_models"]);
	assert.ok(h.events.includes("session_start"));
	assert.ok(h.events.includes("before_provider_request"));
});

test("discover_models renders neutral per-state cards (slice 2)", async () => {
	const h = harness();
	await extension(h.api);
	const tool = h.tools[0] as unknown as {
		renderCall?: (args: unknown, theme: unknown) => { render(width: number): string[] };
		renderResult?: (result: unknown, options: unknown, theme: unknown) => { render(width: number): string[] };
	};
	const theme = { fg: (_c: string, s: string) => s };
	assert.equal(typeof tool.renderCall, "function");
	assert.equal(typeof tool.renderResult, "function");

	const call = tool.renderCall!({ url: "http://127.0.0.1:8123/v1", providerName: "omx" }, theme).render(80).join("\n");
	assert.match(call, /discover · http:\/\/127\.0\.0\.1:8123\/v1 as "omx"/);

	const ok = tool.renderResult!(
		{ content: [{ text: "ok" }], details: { providerName: "omx", serverType: "oMLX", modelCount: 4, profileCount: 2 } },
		{},
		theme,
	).render(120).join("\n");
	assert.match(ok, /discover ✓ registered · "omx" · oMLX · 4 model\(s\) · \+2 preset\(s\)/);
	assert.match(ok, /next: select a model via \/model/);

	const failed = tool.renderResult!(
		{ content: [{ text: "Endpoint unavailable or registration failed: connection refused" }], details: {}, isError: true },
		{},
		theme,
	).render(120).join("\n");
	assert.match(failed, /discover ✗ failed/);
	assert.match(failed, /next: check the URL/);

	const noModels = tool.renderResult!(
		{ content: [{ text: "Endpoint online but reports no models." }], details: {}, isError: true },
		{},
		theme,
	).render(120).join("\n");
	assert.match(noModels, /discover ⊘ online · no models/);
	assert.doesNotMatch(noModels, /✗/);

	// Success that merely MENTIONS error must never render the failure card (OPERATIONAL §2.9).
	const mentions = tool.renderResult!(
		{ content: [{ text: "registered; if you see error, rerun" }], details: { providerName: "x", modelCount: 1 } },
		{},
		theme,
	).render(120).join("\n");
	assert.match(mentions, /discover ✓ registered/);
	assert.doesNotMatch(mentions, /✗/);
});

test("bare TUI command opens the canonical fixed-height home panel (slice 1a)", async () => {
	const h = harness();
	await extension(h.api);
	const calls: unknown[] = [];
	const factories: unknown[] = [];
	await h.commands.get("discover")?.handler("", context("tui", calls, [], factories));
	assert.equal(calls.length, 1);
	// Home is the vendored SettingsPanel rendered INLINE (delegate pattern) — no wizard overlay.
	assert.equal(calls[0], undefined);
	const factory = factories[0] as (
		tui: unknown,
		theme: unknown,
		keybindings: unknown,
		done: (r: unknown) => void,
	) => {
		render(width: number): string[];
		handleInput?(data: string): void;
	};
	assert.equal(typeof factory, "function");
	const theme = {
		fg: (_c: string, s: string) => s,
		bold: (s: string) => s,
	};
	const keybindings = { matches: () => false, getKeys: () => [] };
	const panel = factory({ requestRender: () => {} }, theme, keybindings, () => {});
	for (const width of [80, 62, 40, 20]) {
		assert.equal(panel.render(width).length, HOME_PANEL_ROWS, `home panel height at width ${width}`);
	}
	const home = panel.render(80).join("\n");
	assert.match(home, /Model Discovery/);
	assert.match(home, new RegExp(`v${modelDiscoveryVersion()}`));
	assert.match(home, /Actions/);
	assert.match(home, /Re-scan all sources/);
	assert.match(home, /Maintenance & Help/);
});

test("bare and status commands emit useful text outside TUI", async () => {
	const h = harness();
	await extension(h.api);
	const command = h.commands.get("discover");
	assert.ok(command);
	const bare = await captureConsole(async () => { await command.handler("", context("print")); });
	assert.match(bare, /^Model Discovery/m);
	assert.match(bare, /No sources configured/);
	const status = await captureConsole(async () => { await command.handler("status", context("print")); });
	assert.match(status, /Cached models:/);
	assert.doesNotMatch(status, /requires interactive mode/);
	const rpcNotifications: string[] = [];
	const rpc = await captureConsole(async () => { await command.handler("status", context("rpc", [], rpcNotifications)); });
	assert.equal(rpc, "", "RPC output stays on the extension UI protocol");
	assert.match(rpcNotifications.join("\n"), /Health:/);
});

test("unknown input returns usage and completion teaches nested grammar", async () => {
	const h = harness();
	await extension(h.api);
	const command = h.commands.get("discover");
	assert.ok(command);
	const output = await captureConsole(async () => { await command.handler("nonsense", context("print")); });
	assert.match(output, /Unknown \/discover input: nonsense/);
	assert.match(output, /\/discover source add <url>/);
	const completions = command.getArgumentCompletions?.("source ") ?? [];
	assert.ok(completions.some((item) => item.value === "source list"));
	assert.ok(completions.some((item) => item.value === "source add "));
});

test("paths and help are protocol-safe outside TUI", async () => {
	const h = harness();
	await extension(h.api);
	const command = h.commands.get("discover");
	assert.ok(command);
	const paths = await captureConsole(async () => { await command.handler("paths", context("print")); });
	assert.match(paths, /\.pi\/agent\/model-discovery\.json/);
	assert.ok(paths.includes(CONFIG_PATH), "paths prints CONFIG_PATH");
	assert.equal(CONFIG_PATH, STORAGE_PATH);
	const help = await captureConsole(async () => { await command.handler("help", context("print")); });
	assert.match(help, /\/discover doctor/);
});

test("nested source actions share real registration and persistence", { concurrency: false }, async () => {
	const server = createServer((request, response) => {
		if (request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: [{ id: "fixture-model", owned_by: "fixture", context_window: 4096, max_tokens: 512 }] }));
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const url = `http://127.0.0.1:${address.port}`;
		const h = harness();
		await extension(h.api);
		const command = h.commands.get("discover");
		assert.ok(command);
		const added = await captureConsole(async () => {
			await command.handler(`source add ${url} --name command-source`, context("print"));
		});
		assert.match(added, /Registered source "command-source"/);
		assert.ok(h.providers.includes("command-source"));
		assert.equal(statSync(STORAGE_PATH).mode & 0o777, 0o600);
		const saved = JSON.parse(readFileSync(STORAGE_PATH, "utf8")) as DiscoveredProvider[];
		assert.equal(saved[0]?.cachedModels?.[0]?.id, "fixture-model");

		const refused = await captureConsole(async () => {
			await command.handler("source remove command-source", context("print"));
		});
		assert.match(refused, /without --yes/);
		assert.equal((JSON.parse(readFileSync(STORAGE_PATH, "utf8")) as DiscoveredProvider[]).length, 1);

		const removed = await captureConsole(async () => {
			await command.handler("source remove command-source --yes", context("print"));
		});
		assert.match(removed, /Removed source "command-source"/);
		assert.ok(h.unregistered.includes("command-source"));
		assert.deepEqual(JSON.parse(readFileSync(STORAGE_PATH, "utf8")), []);

		const tool = h.tools[0];
		assert.ok(tool);
		const toolResult = await tool.execute("tool-call", { url, providerName: "tool-source" });
		assert.equal(toolResult.isError, undefined);
		assert.equal(toolResult.details.providerName, "tool-source");
		assert.equal(toolResult.details.modelCount, 1);
		assert.match(toolResult.content[0]?.text ?? "", /Models are now selectable via \/model/);
		assert.equal((JSON.parse(readFileSync(STORAGE_PATH, "utf8")) as DiscoveredProvider[])[0]?.name, "tool-source");
		await captureConsole(async () => {
			await command.handler("source remove tool-source --yes", context("print"));
		});
		assert.deepEqual(JSON.parse(readFileSync(STORAGE_PATH, "utf8")), []);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	}
});

// ---------------------------------------------------------------------------
// Model settings and presets on a source with a cached catalogue
// ---------------------------------------------------------------------------

const QWEN = "Qwen3.8-27B";

/** A saved source that is offline. The extension registers it from the cached catalogue. */
function offlineSource(patch: Partial<DiscoveredProvider> = {}): DiscoveredProvider {
	return {
		name: "cached-source",
		baseUrl: "http://127.0.0.1:1",
		serverType: "oMLX",
		cachedModels: [
			{ id: QWEN, owned_by: "omlx", context_window: 262144, max_tokens: 32768 },
			{ id: "embeddinggemma-2", owned_by: "omlx", model_type: "embedding" },
		],
		lastScanned: 1,
		profileSchemaVersion: 2,
		...patch,
	};
}

async function withSource(provider: DiscoveredProvider, work: (h: ReturnType<typeof harness>, run: (args: string) => Promise<string>) => Promise<void>) {
	saveProviders([provider]);
	const originalError = console.error;
	console.error = () => {};
	try {
		const h = harness();
		await extension(h.api);
		const command = h.commands.get("discover");
		assert.ok(command);
		// The result is the console text and the notifications of one command.
		await work(h, async (args) => {
			const notifications: string[] = [];
			const text = await captureConsole(async () => { await command.handler(args, context("print", [], notifications)); });
			return [text, ...notifications].filter(Boolean).join("\n");
		});
	} finally {
		console.error = originalError;
		saveProviders([]);
	}
}

const stored = () => (JSON.parse(readFileSync(STORAGE_PATH, "utf8")) as DiscoveredProvider[])[0];

test("preset set refuses an effort that the model does not accept", { concurrency: false }, async () => {
	await withSource(offlineSource(), async (_h, run) => {
		const refused = await run(`preset set cached-source ${QWEN} deep reasoning_effort high`);
		assert.match(refused, /Preset not saved: reasoning_effort must be one of: low, medium, xhigh\./);
		assert.equal(stored().modelProfiles, undefined);
		const saved = await run(`preset set cached-source ${QWEN} deep reasoning_effort xhigh`);
		assert.match(saved, /Created preset "deep"/);
		assert.deepEqual(stored().modelProfiles?.[QWEN], [
			{ slug: "deep", chatTemplateKwargs: { reasoning_effort: "xhigh" }, exposeAsModel: false },
		]);
	});
});

test("preset set keeps exposeAsModel of a stored preset", { concurrency: false }, async () => {
	const provider = offlineSource({
		modelProfiles: {
			[QWEN]: [
				{ slug: "routed", sampling: { temperature: 0.7 }, exposeAsModel: false },
				{ slug: "fixed", sampling: { temperature: 0.7 }, exposeAsModel: true },
			],
		},
	});
	await withSource(provider, async (h, run) => {
		assert.match(await run(`preset set cached-source ${QWEN} routed temperature 0.5`), /Updated preset "routed"/);
		assert.match(await run(`preset set cached-source ${QWEN} fixed temperature 0.4`), /Updated preset "fixed"/);
		assert.deepEqual(stored().modelProfiles?.[QWEN], [
			{ slug: "routed", sampling: { temperature: 0.5 }, exposeAsModel: false },
			{ slug: "fixed", sampling: { temperature: 0.4 }, exposeAsModel: true },
		]);
		// The hidden preset stays hidden and the visible preset stays visible in the model list of pi.
		const ids = h.registered.get("cached-source")?.map((model) => model.id);
		assert.deepEqual(ids, [QWEN, `${QWEN}@fixed`]);
	});
});

test("model reasoning auto and vision auto delete only that stored value", { concurrency: false }, async () => {
	const provider = offlineSource({
		modelOverrides: { [QWEN]: { reasoning: false, input: ["text"], contextWindow: 4096, family: "qwen3.8" } },
	});
	await withSource(provider, async (h, run) => {
		const base = () => h.registered.get("cached-source")?.find((model) => model.id === QWEN);
		assert.equal(base()?.reasoning, false);
		assert.deepEqual(base()?.input, ["text"]);

		assert.match(await run(`model ${QWEN} reasoning auto`), /Reasoning uses the automatic value for "Qwen3\.8-27B"/);
		assert.deepEqual(stored().modelOverrides?.[QWEN], { input: ["text"], contextWindow: 4096, family: "qwen3.8" });
		// The family value applies again: Qwen 3.8 has a thinking control.
		assert.equal(base()?.reasoning, true);

		await run(`model ${QWEN} vision auto`);
		assert.deepEqual(stored().modelOverrides?.[QWEN], { contextWindow: 4096, family: "qwen3.8" });
		assert.deepEqual(base()?.input, ["text", "image"]);
		assert.equal(base()?.contextWindow, 4096);

		await run(`model ${QWEN} vision off`);
		assert.deepEqual(stored().modelOverrides?.[QWEN], { contextWindow: 4096, family: "qwen3.8", input: ["text"] });
		await run(`model ${QWEN} vision auto`);
		await run(`model ${QWEN} family auto`);
		assert.deepEqual(stored().modelOverrides?.[QWEN], { contextWindow: 4096 });
	});

	// The last stored value goes away: no empty object stays in the file.
	await withSource(offlineSource({ modelOverrides: { [QWEN]: { reasoning: true } } }), async (_h, run) => {
		await run(`model ${QWEN} reasoning auto`);
		assert.equal(stored().modelOverrides, undefined);
	});
});

test("model settings: defaults, family and hidden change the registered models", { concurrency: false }, async () => {
	await withSource(offlineSource(), async (h, run) => {
		const models = () => h.registered.get("cached-source") ?? [];
		const base = () => models().find((model) => model.id === QWEN) as
			| { samplingParamsByThinkingLevel?: Record<string, Record<string, unknown>> }
			| undefined;
		// The embedding model is hidden by default.
		assert.deepEqual(models().map((model) => model.id), [QWEN]);
		assert.equal(base()?.samplingParamsByThinkingLevel?.off.temperature, 0.7);

		await run(`model ${QWEN} defaults off`);
		assert.deepEqual(stored().modelOverrides?.[QWEN], { familyDefaults: false });
		assert.deepEqual(base()?.samplingParamsByThinkingLevel?.off, { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } });
		await run(`model ${QWEN} defaults on`);
		assert.equal(stored().modelOverrides, undefined);

		assert.match(await run(`model ${QWEN} family nope`), /Unknown family "nope"/);
		await run(`model ${QWEN} family none`);
		assert.deepEqual(stored().modelOverrides?.[QWEN], { family: "none" });
		assert.equal(base()?.samplingParamsByThinkingLevel, undefined);
		await run(`model ${QWEN} family auto`);

		await run("model embeddinggemma-2 hidden off");
		assert.deepEqual(stored().modelOverrides, { "embeddinggemma-2": { hidden: false } });
		assert.deepEqual(models().map((model) => model.id), [QWEN, "embeddinggemma-2"]);
		await run("model embeddinggemma-2 hidden on");
		assert.equal(stored().modelOverrides, undefined);
		await run(`model ${QWEN} hidden on`);
		assert.deepEqual(stored().modelOverrides, { [QWEN]: { hidden: true } });
		// Each model is hidden now: the provider is removed from pi.
		assert.ok(h.unregistered.includes("cached-source"));
	});
});

test("preset defaults copies the recommended presets and needs --yes to replace a preset", { concurrency: false }, async () => {
	await withSource(offlineSource(), async (h, run) => {
		assert.match(await run(`preset defaults cached-source ${QWEN}`), /Copied 4 recommended preset\(s\) of Qwen 3\.8/);
		assert.deepEqual(stored().modelProfiles?.[QWEN].map((preset) => preset.slug), ["instruct", "thinking-low", "thinking-medium", "thinking-xhigh"]);
		assert.equal(stored().modelProfileRouting?.[QWEN].aliasSlug, "adaptive");
		assert.deepEqual(h.registered.get("cached-source")?.map((model) => model.id), [QWEN, `${QWEN}@adaptive`]);

		await run(`preset set cached-source ${QWEN} instruct temperature 0.1`);
		assert.match(await run(`preset defaults cached-source ${QWEN}`), /Refusing to replace the stored preset\(s\) "instruct", "thinking-low", "thinking-medium", "thinking-xhigh".*without --yes/);
		assert.equal(stored().modelProfiles?.[QWEN][0].sampling?.temperature, 0.1);
		await run(`preset defaults cached-source ${QWEN} --yes`);
		assert.equal(stored().modelProfiles?.[QWEN][0].sampling?.temperature, 0.7);

		assert.match(await run("preset defaults cached-source embeddinggemma-2"), /has no recommended presets/);
	});
});

test("no thinking control (Ollama Inkling): preset defaults copies 1 preset, and no alias sends a thinking value", { concurrency: false }, async () => {
	const INKLING = "inkling-2-mini:latest";
	const report = { hasThinkingReport: true, thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null, vision: true };
	const provider = offlineSource({
		serverType: "Ollama",
		cachedModels: [
			{ id: INKLING, owned_by: "library", __md: report },
			{ id: "plain-chat:latest", owned_by: "library", __md: report },
		],
	});
	await withSource(provider, async (h, run) => {
		type Registered = { id: string; reasoning: boolean; thinkingLevelMap?: unknown; compat?: Record<string, unknown>; samplingParamsByThinkingLevel?: Record<string, Record<string, unknown>> };
		const model = (id: string) => (h.registered.get("cached-source") as Registered[] | undefined)?.find((entry) => entry.id === id);
		assert.equal(model(INKLING)?.reasoning, false);
		assert.equal(model(INKLING)?.thinkingLevelMap, undefined);
		assert.equal(model(INKLING)?.compat?.supportsReasoningEffort, false);
		assert.deepEqual(model(INKLING)?.samplingParamsByThinkingLevel?.high, { temperature: 1 });

		assert.match(await run(`preset defaults cached-source ${INKLING}`), /Copied 1 recommended preset\(s\) of Inkling 2 Mini to "inkling-2-mini:latest"\. The alias "inkling-2-mini:latest@adaptive" is on\./);
		assert.deepEqual(stored().modelProfiles?.[INKLING], [{ slug: "default", sampling: { temperature: 1 }, exposeAsModel: false }]);
		assert.deepEqual(Object.values(stored().modelProfileRouting?.[INKLING].levels ?? {}), Array(7).fill("default"));
		const adaptive = model(`${INKLING}@adaptive`);
		assert.equal(adaptive?.reasoning, false);
		assert.equal(adaptive?.thinkingLevelMap, undefined);
		for (const params of Object.values(adaptive?.samplingParamsByThinkingLevel ?? {})) assert.deepEqual(params, { temperature: 1 });

		// The editor refuses each thinking value for this model.
		assert.match(await run(`preset set cached-source ${INKLING} default reasoning_effort high`), /does not read reasoning_effort/);
		assert.match(await run(`preset set cached-source ${INKLING} default enable_thinking true`), /no enable_thinking switch/);
		// No family: no preset to copy.
		assert.match(await run("preset defaults cached-source plain-chat:latest"), /has no recommended presets \(no thinking control on this engine and no family sampling\)/);
	});
});

test("routing conventional uses the preset kinds of the model", { concurrency: false }, async () => {
	// Gemma 4 has a switch and no effort: the kinds are "off" and "on".
	const provider = offlineSource({
		cachedModels: [{ id: "gemma-4-e4b", owned_by: "omlx" }],
		modelProfiles: {
			"gemma-4-e4b": [
				{ slug: "fast", chatTemplateKwargs: { enable_thinking: false }, exposeAsModel: false },
				{ slug: "think", chatTemplateKwargs: { enable_thinking: true }, exposeAsModel: false },
			],
		},
	});
	await withSource(provider, async (_h, run) => {
		assert.match(await run("routing conventional cached-source gemma-4-e4b"), /Presets mapped by kind on "gemma-4-e4b": off=fast, minimal=think/);
		assert.deepEqual(stored().modelProfileRouting?.["gemma-4-e4b"].levels, {
			off: "fast", minimal: "think", low: "think", medium: "think", high: "think", xhigh: "think", max: "think",
		});
	});
	// Qwen 3.8 needs off, low, medium and xhigh. One preset is not enough.
	await withSource(offlineSource({ modelProfiles: { [QWEN]: [{ slug: "fast", chatTemplateKwargs: { enable_thinking: false } }] } }), async (_h, run) => {
		assert.match(await run(`routing conventional cached-source ${QWEN}`), /needs one preset for each kind: off, low, medium, xhigh \(missing low; missing medium; missing xhigh\)/);
	});
});

test("doctor shows the family data in use", async () => {
	const h = harness();
	await extension(h.api);
	const command = h.commands.get("discover");
	assert.ok(command);
	const doctor = await captureConsole(async () => { await command.handler("doctor", context("print")); });
	assert.match(doctor, /Model family data\n\s+Family data layer: bundled\n\s+Revision: \d+/);
});

// ---------------------------------------------------------------------------
// A llama-swap member: no engine start at the start of pi
// ---------------------------------------------------------------------------

/**
 * A fake llama-swap server. `/running` names the member that runs (`null` = HTTP 404,
 * as a server that is not llama-swap; `500` = HTTP 500, the state is not known). Each member
 * is an Ollama-style server at `/upstream/<member>`. `requests` has each request path.
 */
async function fakeLlamaSwap(running: string[] | null | 500) {
	const requests: string[] = [];
	const json = (response: import("node:http").ServerResponse, value: unknown) => {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify(value));
	};
	const server = createServer((request, response) => {
		const path = request.url ?? "";
		requests.push(path);
		if (path === "/running" && running === 500) {
			response.writeHead(500);
			response.end("error");
			return;
		}
		if (path === "/running" && Array.isArray(running)) return json(response, { running: running.map((model) => ({ model, state: "ready" })) });
		// `/plain/...` is a usual server (not a llama-swap member) on the same port.
		const member = path.match(/^\/(?:upstream\/[^/]+|plain)(\/.*)$/)?.[1];
		if (member === "/v1/models") return json(response, { data: [{ id: "live:latest", owned_by: "library" }] });
		if (member === "/api/tags") return json(response, { models: [{ name: "live:latest", capabilities: ["completion"], details: { context_length: 8192 } }] });
		if (member === "/api/ps") return json(response, { models: [{ name: "live:latest", context_length: 4096 }] });
		response.writeHead(404);
		response.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/** Start the extension with one saved source, and give a function that runs one command in print mode. */
async function startWith(provider: DiscoveredProvider) {
	saveProviders([provider]);
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (...values: unknown[]) => { errors.push(values.join(" ")); };
	const h = harness();
	try {
		await extension(h.api);
	} finally {
		console.error = originalError;
	}
	const command = h.commands.get("discover");
	assert.ok(command);
	// The result is the console text and the notifications of one command.
	const run = async (args: string) => {
		const notifications: string[] = [];
		const text = await captureConsole(async () => { await command.handler(args, context("print", [], notifications)); });
		return [text, ...notifications].filter(Boolean).join("\n");
	};
	return { h, run, errors };
}

test("a llama-swap member that does not run is not scanned at the start or by rescan-all", { concurrency: false }, async () => {
	const swap = await fakeLlamaSwap(["llamacpp"]);
	try {
		const { h, run, errors } = await startWith({
			name: "desk-ollama",
			baseUrl: `${swap.url}/upstream/ollama`,
			serverType: "Ollama",
			cachedModels: [{ id: "cached:latest", owned_by: "library" }],
			lastScanned: 1,
			profileSchemaVersion: 2,
		});
		// The start asked llama-swap which member runs. It sent no request to the member.
		assert.deepEqual(swap.requests, ["/running"]);
		// The source is registered from its cached catalogue, with no error text.
		assert.deepEqual(h.registered.get("desk-ollama")?.map((model) => model.id), ["cached:latest"]);
		assert.deepEqual(errors, []);
		assert.equal(stored().lastScanSkipped, "engine-not-running");
		assert.equal(stored().lastScanError, undefined);
		assert.equal(stored().lastScanned, 1);
		assert.match(await run("status"), /desk-ollama: engine not running · Ollama · 1 model/);
		assert.match(await run("doctor"), /engine not running: the cached catalogue is in use/);

		// rescan-all does not start the engine.
		const all = await run("rescan-all");
		assert.match(all, /Re-scan complete: 0 live, 1 not scanned \(engine not running; \/discover source rescan <name> starts it\)/);
		assert.deepEqual(swap.requests, ["/running", "/running"]);
		assert.equal(stored().cachedModels?.[0]?.id, "cached:latest");

		// A rescan of this one source is an explicit action: it scans, and the text says that the engine starts.
		const one = await run("source rescan desk-ollama");
		assert.match(one, /This scan starts the llama-swap engine "ollama" and stops the engine that runs now\./);
		assert.match(one, /Re-scanned "desk-ollama" \(Ollama\): 1 model\(s\) live\./);
		assert.deepEqual(swap.requests.slice(2).sort(), ["/upstream/ollama/api/ps", "/upstream/ollama/api/tags", "/upstream/ollama/v1/models"]);
		assert.equal(stored().lastScanSkipped, undefined);
		assert.equal(stored().cachedModels?.[0]?.id, "live:latest");
		assert.deepEqual(h.registered.get("desk-ollama")?.map((model) => [model.id, model.contextWindow]), [["live:latest", 4096]]);
	} finally {
		await swap.close();
		saveProviders([]);
	}
});

test("a llama-swap member that runs is scanned as before", { concurrency: false }, async () => {
	for (const running of [["ollama"]]) {
		const swap = await fakeLlamaSwap(running);
		try {
			const { h } = await startWith({ name: "desk-ollama", baseUrl: `${swap.url}/upstream/ollama`, profileSchemaVersion: 2 });
			assert.equal(swap.requests[0], "/running");
			assert.ok(swap.requests.includes("/upstream/ollama/v1/models"), `scan with running=${JSON.stringify(running)}`);
			assert.deepEqual(h.registered.get("desk-ollama")?.map((model) => model.id), ["live:latest"]);
			assert.equal(stored().lastScanSkipped, undefined);
			assert.equal(stored().serverType, "Ollama");
		} finally {
			await swap.close();
			saveProviders([]);
		}
	}
});

test("source add in print mode says that it starts the engine, and removes a /v1 suffix", { concurrency: false }, async () => {
	const swap = await fakeLlamaSwap(["llamacpp"]);
	try {
		saveProviders([]);
		const h = harness();
		await extension(h.api);
		const command = h.commands.get("discover");
		assert.ok(command);
		const added = await captureConsole(async () => {
			await command.handler(`source add ${swap.url}/upstream/ollama/v1 --name desk-ollama`, context("print"));
		});
		assert.match(added, /This scan starts the llama-swap engine "ollama"/);
		assert.match(added, /Registered source "desk-ollama" \(Ollama\): 1 base model\(s\)/);
		assert.equal(stored().baseUrl, `${swap.url}/upstream/ollama`);
		// The add is an explicit action. It does not ask /running first.
		assert.deepEqual(swap.requests.sort(), ["/upstream/ollama/api/ps", "/upstream/ollama/api/tags", "/upstream/ollama/v1/models"]);
	} finally {
		await swap.close();
		saveProviders([]);
	}
});

test("llama-swap does not say which member runs: no scan at the start or by rescan-all, and the state is unknown", { concurrency: false }, async () => {
	const swap = await fakeLlamaSwap(500);
	try {
		const { h, run, errors } = await startWith({
			name: "desk-ollama",
			baseUrl: `${swap.url}/upstream/ollama`,
			serverType: "Ollama",
			cachedModels: [{ id: "cached:latest", owned_by: "library" }],
			lastScanned: 1,
			profileSchemaVersion: 2,
		});
		// HTTP 500 from /running is not a reason to scan. The member gets no request.
		assert.deepEqual(swap.requests, ["/running"]);
		assert.deepEqual(h.registered.get("desk-ollama")?.map((model) => model.id), ["cached:latest"]);
		assert.deepEqual(errors, []);
		assert.equal(stored().lastScanSkipped, "engine-state-unknown");
		assert.equal(stored().lastScanError, undefined);
		assert.match(await run("status"), /desk-ollama: engine state unknown · Ollama · 1 model/);
		assert.match(await run("doctor"), /engine state unknown: llama-swap did not answer \/running, so no scan was made/);
		assert.match(await run("rescan-all"), /Re-scan complete: 0 live, 1 not scanned \(engine state unknown: llama-swap did not answer \/running\)/);
		assert.deepEqual([...new Set(swap.requests)], ["/running"]);

		// The explicit rescan of the one source still scans.
		assert.match(await run("source rescan desk-ollama"), /Re-scanned "desk-ollama" \(Ollama\): 1 model\(s\) live\./);
		assert.ok(swap.requests.includes("/upstream/ollama/v1/models"));
		assert.equal(stored().lastScanSkipped, undefined);
	} finally {
		await swap.close();
		saveProviders([]);
	}
});

test("a member URL whose /running is not a llama-swap answer is not scanned at the start (fail closed)", { concurrency: false }, async () => {
	// For example a proxy that forwards only /upstream/* to llama-swap: /running gives HTTP 404.
	const swap = await fakeLlamaSwap(null);
	try {
		const { h } = await startWith({
			name: "desk-ollama",
			baseUrl: `${swap.url}/upstream/ollama`,
			serverType: "Ollama",
			cachedModels: [{ id: "cached:latest", owned_by: "library" }],
			lastScanned: 1,
			profileSchemaVersion: 2,
		});
		assert.deepEqual(swap.requests, ["/running"]);
		assert.deepEqual(h.registered.get("desk-ollama")?.map((model) => model.id), ["cached:latest"]);
		assert.equal(stored().lastScanSkipped, "engine-state-unknown");
	} finally {
		await swap.close();
		saveProviders([]);
	}
});

test("source add with no name: two members of one llama-swap get two sources, and a used name gets a number", { concurrency: false }, async () => {
	const swap = await fakeLlamaSwap(["llamacpp"]);
	try {
		const port = new URL(swap.url).port;
		const hostName = `local-127-0-0-1-${port}`;
		// A source of a different URL has the generated name of the plain URL. It has a preset.
		const other: DiscoveredProvider = {
			name: hostName,
			baseUrl: "http://127.0.0.1:1",
			serverType: "oMLX",
			cachedModels: [{ id: QWEN, owned_by: "omlx", context_window: 262144, max_tokens: 32768 }],
			modelProfiles: { [QWEN]: [{ slug: "deep", sampling: { temperature: 0.6 } }] },
			lastScanned: 1,
			profileSchemaVersion: 2,
		};
		const { run } = await startWith(other);
		assert.match(await run(`source add ${swap.url}/upstream/ollama`), new RegExp(`Registered source "${hostName}-ollama"`));
		assert.match(await run(`source add ${swap.url}/upstream/lmstudio`), new RegExp(`Registered source "${hostName}-lmstudio"`));
		assert.match(await run(`source add ${swap.url}/plain`), new RegExp(`Registered source "${hostName}-2"`));
		// The same URL again rescans its own source. It makes no third source.
		assert.match(await run(`source add ${swap.url}/plain`), new RegExp(`Registered source "${hostName}-2"`));
		const all = JSON.parse(readFileSync(STORAGE_PATH, "utf8")) as DiscoveredProvider[];
		assert.deepEqual(
			all.map((source) => [source.name, source.baseUrl]).sort(),
			[
				[hostName, "http://127.0.0.1:1"],
				[`${hostName}-2`, `${swap.url}/plain`],
				[`${hostName}-lmstudio`, `${swap.url}/upstream/lmstudio`],
				[`${hostName}-ollama`, `${swap.url}/upstream/ollama`],
			].sort(),
		);
		// The source of the other URL did not change.
		assert.deepEqual(all.find((source) => source.name === hostName)?.modelProfiles, other.modelProfiles);
	} finally {
		await swap.close();
		saveProviders([]);
	}
});

test("discover_models never starts a llama-swap engine: a member that does not run gets no request", { concurrency: false }, async () => {
	for (const running of [["llamacpp"], 500] as const) {
		const swap = await fakeLlamaSwap(running === 500 ? 500 : [...running]);
		try {
			saveProviders([]);
			const h = harness();
			await extension(h.api);
			const result = await h.tools[0]!.execute("tool-call", { url: `${swap.url}/upstream/ollama/v1` });
			assert.match(result.content[0]?.text ?? "", /No scan was made: .*A scan starts that engine and stops the engine that runs now\./);
			assert.match(result.content[0]?.text ?? "", new RegExp(`/discover source add ${swap.url}/upstream/ollama`));
			assert.equal(result.isError, undefined);
			assert.deepEqual(swap.requests, ["/running"], `running=${JSON.stringify(running)}`);
			assert.deepEqual(JSON.parse(readFileSync(STORAGE_PATH, "utf8")), []);
		} finally {
			await swap.close();
			saveProviders([]);
		}
	}
	// A member that runs is scanned and registered.
	const swap = await fakeLlamaSwap(["ollama"]);
	try {
		saveProviders([]);
		const h = harness();
		await extension(h.api);
		const result = await h.tools[0]!.execute("tool-call", { url: `${swap.url}/upstream/ollama`, providerName: "desk-ollama" });
		assert.equal(result.details.providerName, "desk-ollama");
		assert.equal(result.details.serverType, "Ollama");
		assert.equal(swap.requests[0], "/running");
		assert.ok(swap.requests.includes("/upstream/ollama/v1/models"));
	} finally {
		await swap.close();
		saveProviders([]);
	}
});

test("a member source with no cached catalogue: a rename or a defaults change sends no request to the member", { concurrency: false }, async () => {
	for (const running of [["llamacpp"], 500] as const) {
		const swap = await fakeLlamaSwap(running === 500 ? 500 : [...running]);
		try {
			const { h, run, errors } = await startWith({ name: "desk-ollama", baseUrl: `${swap.url}/upstream/ollama`, profileSchemaVersion: 2 });
			// With no cache the source is not registered, and one line says why.
			assert.equal(h.registered.has("desk-ollama"), false);
			assert.match(errors.join("\n"), /desk-ollama: No scan was made: .* There is no cached catalogue\./);

			const defaults = await run("source defaults desk-ollama ctx 4096");
			assert.match(defaults, /Fallback defaults saved\. No scan was made/);
			assert.equal(stored().defaultContextWindow, 4096);

			const renamed = await run("source rename desk-ollama desk-renamed");
			assert.match(renamed, /Renamed "desk-ollama" to "desk-renamed"\./);
			assert.equal(stored().name, "desk-renamed");

			// A model setting registers the source again. There is no catalogue, so this is refused before any scan.
			await run("model some-model ctx 1000 --source desk-renamed");

			assert.deepEqual([...new Set(swap.requests)], ["/running"], `running=${JSON.stringify(running)}`);
			assert.equal(h.registered.size, 0);
		} finally {
			await swap.close();
			saveProviders([]);
		}
	}
});

/**
 * A TUI context that drives each source panel with one function of `panelSteps`.
 * A loader (a scan) runs to its end. The function gets the panel, a key press and the rendered text.
 */
function scriptedTui(
	panelSteps: Array<(press: (key: string) => string) => void>,
	notifications: string[],
): ExtensionCommandContext & { stepsLeft(): number } {
	// The loader of pi reads the global theme.
	initTheme("dark");
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, bg: (_color: string, text: string) => text };
	const keybindings = { matches: () => false, getKeys: () => [] };
	const base = context("tui", [], notifications);
	base.ui.custom = (async (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown) => {
		let finish!: (result: unknown) => void;
		const result = new Promise<unknown>((resolve) => { finish = resolve; });
		const component = factory({ requestRender: () => {} }, theme, keybindings, finish) as {
			handleInput(data: string): void;
			render(width: number): string[];
		};
		if (component instanceof BorderedLoader) {
			const value = await result;
			component.dispose();
			return value;
		}
		const step = panelSteps.shift();
		assert.ok(step, "no step for this panel");
		step((key) => {
			component.handleInput(key);
			return component.render(200).join("\n");
		});
		return await result;
	}) as ExtensionCommandContext["ui"]["custom"];
	return Object.assign(base, { stepsLeft: () => panelSteps.length });
}

test("TUI: Re-scan source of a member whose engine does not run needs a second press", { concurrency: false }, async () => {
	for (const running of [["llamacpp"], 500] as const) {
		const swap = await fakeLlamaSwap(running === 500 ? 500 : [...running]);
		try {
			const { h } = await startWith({
				name: "desk-ollama",
				baseUrl: `${swap.url}/upstream/ollama`,
				serverType: "Ollama",
				cachedModels: [{ id: "cached:latest", owned_by: "library" }],
				lastScanned: 1,
				profileSchemaVersion: 2,
			});
			const notifications: string[] = [];
			const memberRequests = () => swap.requests.filter((path) => path !== "/running");
			const ctx = scriptedTui([
				(press) => {
					// Instant open from cache: zero network calls to the member on open.
					assert.deepEqual(memberRequests(), []);
					const first = press("r");
					assert.match(first, /Press enter again to start the engine "ollama" of "desk-ollama" — the engine that runs now stops\./);
					assert.match(first, /⚠ press again · start "ollama" · stops active engine/);
					// The first press sends no request.
					assert.deepEqual(memberRequests(), [], `running=${JSON.stringify(running)}`);
					assert.equal(stored().cachedModels?.[0]?.id, "cached:latest");
					// The second press closes the panel and scans.
					press("r");
				},
				(press) => {
					// The panel opens again with the live catalogue. The engine runs now, so one press scans.
					assert.doesNotMatch(press("j"), /arm… · start "ollama"/);
					press("q");
				},
			], notifications);
			await h.commands.get("discover")?.handler("source open desk-ollama", ctx);
			assert.equal(ctx.stepsLeft(), 0, "each panel step ran");
			assert.deepEqual(memberRequests().sort(), ["/upstream/ollama/api/ps", "/upstream/ollama/api/tags", "/upstream/ollama/v1/models"]);
			assert.match(notifications.join("\n"), /Re-scan complete: Ollama · 1 model\(s\) registered\./);
			assert.equal(stored().cachedModels?.[0]?.id, "live:latest");
			assert.equal(stored().lastScanSkipped, undefined);
			// Bug #1 fix: Re-scan source MUST re-register Pi's live models immediately.
			assert.deepEqual(h.registered.get("desk-ollama")?.map((model) => model.id), ["live:latest"]);
		} finally {
			await swap.close();
			saveProviders([]);
		}
	}
});

test("TUI: Re-scan source of a usual source, and of a member whose engine runs, scans on the first press", { concurrency: false }, async () => {
	for (const [path, running] of [["/plain", ["llamacpp"]], ["/upstream/ollama", ["ollama"]]] as const) {
		const swap = await fakeLlamaSwap([...running]);
		try {
			const { h } = await startWith({ name: "src", baseUrl: `${swap.url}${path}`, profileSchemaVersion: 2 });
			const notifications: string[] = [];
			let scansBefore = 0;
			const ctx = scriptedTui([
				(press) => {
					scansBefore = swap.requests.filter((request) => request.endsWith("/v1/models")).length;
					const text = press("r");
					// The first press closed the panel: no confirmation text.
					assert.doesNotMatch(text, /Press enter again/);
				},
				(press) => { press("q"); },
			], notifications);
			await h.commands.get("discover")?.handler("source open src", ctx);
			assert.equal(ctx.stepsLeft(), 0, "each panel step ran");
			const scansAfter = swap.requests.filter((request) => request.endsWith("/v1/models")).length;
			assert.equal(scansAfter, scansBefore + 1, `one rescan for ${path}`);
			assert.match(notifications.join("\n"), /Re-scan complete: .* · 1 model\(s\) registered\./);
		} finally {
			await swap.close();
			saveProviders([]);
		}
	}
});

// ---------------------------------------------------------------------------
// A scan with no visible model does not replace a cache with a visible model
// ---------------------------------------------------------------------------

const LMS_CHAT = { id: "qwen3.8-27b", object: "model", owned_by: "organization_owner" };
const LMS_GEMMA = { id: "gemma-4-e4b", object: "model", owned_by: "organization_owner" };
const LMS_EMBEDDING = { id: "text-embedding-nomic-embed-text-v1.5", object: "model", owned_by: "organization_owner" };
const KEPT = /lms: the engine listed 1 id\(s\) and no visible chat model\. It can still be loading\. The cached models stay registered\. Rescan in a few seconds\./;

/**
 * A fake LM Studio. While `loading` is true, `/v1/models` lists only the bundled
 * embedding model, as LM Studio behind llama-swap does for about 2 s after it is ready
 * (seen 2026-11-28). Then it lists the full catalogue.
 */
async function fakeLmStudio(loading: boolean) {
	const state = { loading };
	const server = createServer((request, response) => {
		if (request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: state.loading ? [LMS_EMBEDDING] : [LMS_CHAT, LMS_GEMMA, LMS_EMBEDDING] }));
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}`,
		state,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function lmsSource(url: string, patch: Partial<DiscoveredProvider> = {}): DiscoveredProvider {
	return {
		name: "lms",
		baseUrl: url,
		serverType: "LM Studio",
		cachedModels: [LMS_CHAT, LMS_EMBEDDING],
		lastScanned: 1,
		profileSchemaVersion: 2,
		...patch,
	};
}

const cachedIds = () => stored().cachedModels?.map((model) => model.id);

test("a scan that lists only an embedding model keeps the cache, on each headless scan path", { concurrency: false }, async () => {
	const lms = await fakeLmStudio(true);
	try {
		// 1. The start of pi.
		const { h, run, errors } = await startWith(lmsSource(lms.url));
		const registeredIds = () => h.registered.get("lms")?.map((model) => model.id);
		const unchanged = (where: string) => {
			assert.deepEqual(cachedIds(), [LMS_CHAT.id, LMS_EMBEDDING.id], `cache after ${where}`);
			assert.equal(stored().lastScanned, 1, `last successful scan after ${where}`);
			assert.match(stored().lastScanError ?? "", KEPT, `state after ${where}`);
			assert.deepEqual(registeredIds(), [LMS_CHAT.id], `registered models after ${where}`);
		};
		assert.match(errors.join("\n"), KEPT);
		unchanged("the start");
		assert.ok(!h.unregistered.includes("lms"));

		// The state is visible in status and doctor.
		assert.match(await run("status"), /lms: degraded · LM Studio · 2 models/);
		assert.match(await run("doctor"), new RegExp(`latest error: ${KEPT.source}`));

		// 2. rescan-all.
		const all = await run("rescan-all");
		assert.match(all, KEPT);
		assert.match(all, /Re-scan complete: 0 live, 1 kept on cached catalogues\./);
		unchanged("rescan-all");

		// 3. The rescan of one source.
		const one = await run("source rescan lms");
		assert.match(one, KEPT);
		assert.match(one, /re-registered from its cached catalogue/);
		unchanged("source rescan");

		// 4. An add with the name of the source.
		const added = await run(`source add ${lms.url} --name lms`);
		assert.match(added, KEPT);
		assert.doesNotMatch(added, /Registered source/);
		unchanged("source add");

		// 5. The API-key check.
		process.env.LMS_TEST_KEY = "lms-test-key";
		try {
			const auth = await run("source auth lms --key-from-env LMS_TEST_KEY");
			assert.match(auth, new RegExp(`Authentication saved\\. ${KEPT.source}`));
		} finally {
			delete process.env.LMS_TEST_KEY;
		}
		unchanged("source auth");

		// 6. The discover_models tool.
		const tool = await h.tools[0].execute("tool-call", { url: lms.url, providerName: "lms" });
		assert.equal(tool.isError, undefined);
		assert.match(tool.content[0]?.text ?? "", KEPT);
		unchanged("discover_models");

		// The engine has loaded its index: a scan replaces the cache as before.
		lms.state.loading = false;
		const live = await run("source rescan lms");
		assert.match(live, /Re-scanned "lms" \(LM Studio\): 3 model\(s\) live\./);
		assert.deepEqual(cachedIds(), [LMS_CHAT.id, LMS_GEMMA.id, LMS_EMBEDDING.id]);
		assert.equal(stored().lastScanError, undefined);
		assert.ok((stored().lastScanned ?? 0) > 1);
		assert.deepEqual(registeredIds(), [LMS_CHAT.id, LMS_GEMMA.id]);
	} finally {
		await lms.close();
		saveProviders([]);
	}
});

test("TUI: opening a source panel is instant from cache and Re-scan source keeps the cache when only an embedding model is listed", { concurrency: false }, async () => {
	const lms = await fakeLmStudio(false);
	try {
		// The start sees the full list. Then the engine "restarts" and lists the embedding model only.
		const { h } = await startWith(lmsSource(lms.url));
		assert.deepEqual(cachedIds(), [LMS_CHAT.id, LMS_GEMMA.id, LMS_EMBEDDING.id]);
		lms.state.loading = true;
		const notifications: string[] = [];
		const ctx = scriptedTui([
			(press) => {
				// Instant open from cache: no scan on open, zero warnings yet.
				assert.equal(notifications.length, 0);
				assert.deepEqual(cachedIds(), [LMS_CHAT.id, LMS_GEMMA.id, LMS_EMBEDDING.id]);
				press("r");
			},
			(press) => {
				// Re-scan refused the embedding-only catalogue and kept the cached models.
				assert.match(notifications.join("\n"), KEPT);
				assert.doesNotMatch(notifications.join("\n"), /Re-scan complete/);
				press("q");
			},
		], notifications);
		await h.commands.get("discover")?.handler("source open lms", ctx);
		assert.equal(ctx.stepsLeft(), 0, "each panel step ran");
		assert.deepEqual(cachedIds(), [LMS_CHAT.id, LMS_GEMMA.id, LMS_EMBEDDING.id]);
		assert.match(stored().lastScanError ?? "", /lms: the engine listed 1 id\(s\)/);
		assert.deepEqual(h.registered.get("lms")?.map((model) => model.id), [LMS_CHAT.id, LMS_GEMMA.id]);
	} finally {
		await lms.close();
		saveProviders([]);
	}
});

test("a first add that lists only an embedding model tells the user and saves the source with no registered model", { concurrency: false }, async () => {
	const lms = await fakeLmStudio(true);
	try {
		const { h, run } = await startWith({ name: "other", baseUrl: "http://127.0.0.1:1", profileSchemaVersion: 2 });
		const added = await run(`source add ${lms.url} --name lms`);
		assert.match(added, /Registered source "lms" \(LM Studio\): 0 base model\(s\)\./);
		assert.match(added, /lms: the engine listed 1 id\(s\) and no visible chat model\. It can still be loading\. No model is registered\. Rescan in a few seconds\./);
		const saved = () => (JSON.parse(readFileSync(STORAGE_PATH, "utf8")) as DiscoveredProvider[]).find((p) => p.name === "lms");
		assert.deepEqual(saved()?.cachedModels?.map((model) => model.id), [LMS_EMBEDDING.id]);
		assert.equal(h.registered.has("lms"), false);

		// The tool gives the same line and no error.
		const tool = await h.tools[0].execute("tool-call", { url: lms.url, providerName: "lms-tool" });
		assert.equal(tool.isError, undefined);
		assert.match(tool.content[0]?.text ?? "", /lms-tool: the engine listed 1 id\(s\) and no visible chat model\..*No model is registered/);

		// There was no visible model in the cache, so the next scan is a usual scan.
		lms.state.loading = false;
		assert.match(await run("source rescan lms"), /Re-scanned "lms" \(LM Studio\): 3 model\(s\) live\./);
		assert.deepEqual(saved()?.cachedModels?.map((model) => model.id), [LMS_CHAT.id, LMS_GEMMA.id, LMS_EMBEDDING.id]);
		assert.deepEqual(h.registered.get("lms")?.map((model) => model.id), [LMS_CHAT.id, LMS_GEMMA.id]);
	} finally {
		await lms.close();
		saveProviders([]);
	}
});

test("a source that truly lost its chat models gets out of the kept cache when the user hides the cached models", { concurrency: false }, async () => {
	const lms = await fakeLmStudio(true);
	try {
		const { h, run } = await startWith(lmsSource(lms.url));
		assert.match(await run("source rescan lms"), KEPT);
		assert.deepEqual(cachedIds(), [LMS_CHAT.id, LMS_EMBEDDING.id]);

		// The documented way out: hide the cached chat model, then rescan.
		await run(`model ${LMS_CHAT.id} hidden on`);
		const rescanned = await run("source rescan lms");
		assert.match(rescanned, /Re-scanned "lms" \(LM Studio\): 1 model\(s\) live\./);
		assert.doesNotMatch(rescanned, KEPT);
		assert.deepEqual(cachedIds(), [LMS_EMBEDDING.id]);
		assert.equal(stored().lastScanError, undefined);
		assert.ok((stored().lastScanned ?? 0) > 1);
		// Each model is hidden now, so pi has no provider "lms".
		assert.ok(h.unregistered.includes("lms"));
	} finally {
		await lms.close();
		saveProviders([]);
	}
});

test("a source whose models are all hidden by the user is scanned as usual", { concurrency: false }, async () => {
	const lms = await fakeLmStudio(false);
	try {
		const { h, run, errors } = await startWith(lmsSource(lms.url, {
			cachedModels: [LMS_CHAT, LMS_GEMMA, LMS_EMBEDDING],
			modelOverrides: { [LMS_CHAT.id]: { hidden: true }, [LMS_GEMMA.id]: { hidden: true } },
		}));
		// The start recorded a usual scan. The source has no model in pi, as the user wants.
		assert.doesNotMatch(errors.join("\n"), /no visible chat model/);
		assert.equal(stored().lastScanError, undefined);
		assert.ok((stored().lastScanned ?? 0) > 1);
		assert.equal(h.registered.has("lms"), false);
		const rescanned = await run("source rescan lms");
		assert.match(rescanned, /Re-scanned "lms" \(LM Studio\): 3 model\(s\) live\./);
		assert.doesNotMatch(rescanned, /no visible chat model/);
		assert.deepEqual(cachedIds(), [LMS_CHAT.id, LMS_GEMMA.id, LMS_EMBEDDING.id]);
	} finally {
		await lms.close();
		saveProviders([]);
	}
});

/** Open `/discover help` in a scripted TUI and run `steps` on its report panel. DISCOVER_USAGE gives 4 pages. */
async function withHelpReport(steps: (press: (key: string) => string) => void): Promise<void> {
	const { h } = await startWith({ name: "other", baseUrl: "http://127.0.0.1:1", profileSchemaVersion: 2 });
	try {
		const ctx = scriptedTui([steps], []);
		await h.commands.get("discover")?.handler("help", ctx);
		assert.equal(ctx.stepsLeft(), 0, "the report panel step ran");
	} finally {
		saveProviders([]);
	}
}

/**
 * The message line of a report render, and a check of the frame height.
 * The kit 0.1.1 report frame has 24 rows, not REPORT_PANEL_ROWS (23): its chrome count has no navigation line.
 * This fix must not change that height, so the check uses the measured value.
 */
const REPORT_FRAME_ROWS_KIT_0_1_1 = REPORT_PANEL_ROWS + 1;
function reportMarker(screen: string): string {
	const lines = screen.split("\n");
	assert.equal(lines.length, REPORT_FRAME_ROWS_KIT_0_1_1, "the report frame keeps its fixed height");
	return lines.find((line) => /page \d+\/\d+ · nothing here is editable|updated/.test(line)) ?? "";
}

/** The shortcut line names the page keys and q. */
function assertReportShortcuts(screen: string): void {
	assert.match(screen, /│ p prev page · n next page · q back /);
}

test("report: n goes to the next page", { concurrency: false }, async () => {
	await withHelpReport((press) => {
		const first = press("j");
		assert.match(first, /page 1\/4 · nothing here is editable/);
		const screen = press("n");
		assert.match(reportMarker(screen), /page 2\/4 · nothing here is editable/);
		assertReportShortcuts(screen);
		press("q");
	});
});

test("report: p goes back to the previous page", { concurrency: false }, async () => {
	await withHelpReport((press) => {
		assert.match(reportMarker(press("n")), /page 2\/4/);
		const screen = press("p");
		assert.match(reportMarker(screen), /page 1\/4 · nothing here is editable/);
		assertReportShortcuts(screen);
		press("q");
	});
});

test("report: the page index stops at the first and the last page", { concurrency: false }, async () => {
	await withHelpReport((press) => {
		assert.match(reportMarker(press("p")), /page 1\/4/);
		let screen = "";
		for (let count = 0; count < 6; count++) screen = press("n");
		assert.match(reportMarker(screen), /page 4\/4/);
		// One p press goes back one page, also after more n presses than pages.
		screen = press("p");
		assert.match(reportMarker(screen), /page 3\/4/);
		assertReportShortcuts(screen);
		press("q");
	});
});

test("report: after enter on next page the message line shows the page marker", { concurrency: false }, async () => {
	await withHelpReport((press) => {
		// The cursor starts on "‹ previous page". Up goes round to "next page ›".
		const moved = press("k");
		assert.match(moved, /│ › next page ›/, "the cursor is on next page");
		assert.match(moved, /│ {3}‹ previous page/, "the cursor is not on previous page");
		const screen = press(" ");
		assert.match(reportMarker(screen), /page 2\/4 · nothing here is editable/);
		assert.doesNotMatch(screen, /next page › updated/);
		assertReportShortcuts(screen);
		press("q");
	});
});

test("TUI: preset editor edits fields on Ollama models with ':' in id and keeps stable row keys on rename", { concurrency: false }, async () => {
	const swap = await fakeLlamaSwap(["ollama"]);
	try {
		const { h } = await startWith({
			name: "desk-ollama",
			baseUrl: `${swap.url}/upstream/ollama`,
			serverType: "Ollama",
			cachedModels: [{ id: "qwen3.8-27b:latest", owned_by: "library" }],
			lastScanned: 1,
			profileSchemaVersion: 2,
		});
		const notifications: string[] = [];
		const ctx = scriptedTui([
			// 1. Source panel: cursor starts on the first model ("qwen3.8-27b:latest") -> Space opens Model panel.
			(press) => { press(" "); },
			// 2. Model panel: "p" opens Custom presets & aliases.
			(press) => { press("p"); },
			// 3. Presets panel: "n" creates a new preset with free slug "custom".
			(press) => { press("n"); },
			// 4. Preset editor: cursor starts directly on temperature (first enabled row), edit to 0.5, rename slug to "fast", save ("s").
			(press) => {
				// Start editing temperature immediately (cursor is already on the first enabled row).
				press(" ");
				for (const ch of "0.5") press(ch);
				let screen = press("\r");
				assert.doesNotMatch(screen, /Unknown setting/, "Bug #14: ':' in Ollama model id must not break preset apply");
				assert.match(screen, /› temperature\s+0\.5/);
				// Rename preset slug without cursor jumping (Bug #4).
				for (let i = 0; i < 12 && !/› Preset name/.test(screen); i++) screen = press("j");
				assert.match(screen, /› Preset name/, `expected Preset name row focused:\n${screen}`);
				press(" ");
				for (let i = 0; i < 10; i++) press("\x7f");
				for (const ch of "fast") press(ch);
				screen = press("\r");
				assert.match(screen, /› Preset name\s+fast/, "Bug #4: cursor must stay on Preset name after rename");
				// Save with shortcut "s".
				press("s");
			},
			// 5. Back on Presets -> "q" -> Model -> "q" -> Source -> "q".
			(press) => { press("q"); },
			(press) => { press("q"); },
			(press) => { press("q"); },
		], notifications);
		await h.commands.get("discover")?.handler("source open desk-ollama", ctx);
		assert.equal(ctx.stepsLeft(), 0, "all TUI steps ran");
		const savedProfiles = stored().modelProfiles?.["live:latest"] ?? [];
		assert.equal(savedProfiles.length, 1);
		assert.equal(savedProfiles[0]?.slug, "fast");
		assert.equal(savedProfiles[0]?.sampling?.temperature, 0.5);
	} finally {
		await swap.close();
		saveProviders([]);
	}
});

// ---------------------------------------------------------------------------
// Tier 1 & Tier 2 integration: per-engine compat, doctor telemetry, schema repair
// ---------------------------------------------------------------------------

test("registerProvider attaches engine-specific localModelCompat per model across all engines and mixed llama-swap", { concurrency: false }, async () => {
	const engineCases: Array<{
		name: string;
		serverType: string;
		model: Record<string, unknown>;
		expected: Record<string, unknown>;
	}> = [
		{
			name: "omlx-src",
			serverType: "oMLX",
			model: { id: "Qwen3.8-27B", owned_by: "omlx", context_window: 262144, max_tokens: 32768 },
			expected: {
				supportsStore: false,
				supportsLongCacheRetention: false,
				promptCacheKeyMode: "disabled",
				sendSessionAffinityHeaders: false,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolAdditions: false,
			},
		},
		{
			name: "basalt-src",
			serverType: "Basalt",
			model: { id: "qwen4-35b", owned_by: "basalt", context_length: 1_000_000 },
			expected: {
				supportsStore: false,
				supportsLongCacheRetention: false,
				promptCacheKeyMode: "disabled",
				sendSessionAffinityHeaders: true,
				sessionAffinityFormat: "openrouter",
				supportsMidConvoSystemMessages: false,
				supportsMidConvoToolAdditions: false,
			},
		},
		{
			name: "llama-src",
			serverType: "llama.cpp",
			model: { id: "qwen3.8-27b", owned_by: "llamacpp", context_length: 131072 },
			expected: {
				supportsStore: false,
				supportsLongCacheRetention: false,
				promptCacheKeyMode: "disabled",
				sendSessionAffinityHeaders: false,
				supportsMidConvoSystemMessages: false,
				supportsMidConvoToolAdditions: false,
			},
		},
		{
			name: "ollama-src",
			serverType: "Ollama",
			model: { id: "qwen3.8:27b", owned_by: "library" },
			expected: {
				supportsStore: false,
				supportsLongCacheRetention: false,
				promptCacheKeyMode: "disabled",
				sendSessionAffinityHeaders: false,
				supportsMidConvoSystemMessages: false,
				supportsMidConvoToolAdditions: false,
			},
		},
		{
			name: "lms-src",
			serverType: "LM Studio",
			model: { id: "qwen3.8-27b", owned_by: "organization_owner" },
			expected: {
				supportsStore: false,
				supportsLongCacheRetention: false,
				promptCacheKeyMode: "disabled",
				sendSessionAffinityHeaders: false,
				supportsMidConvoSystemMessages: false,
				supportsMidConvoToolAdditions: false,
			},
		},
	];

	for (const tc of engineCases) {
		await withSource(
			offlineSource({
				name: tc.name,
				serverType: tc.serverType,
				cachedModels: [tc.model],
				profileSchemaVersion: 3,
			}),
			async (h) => {
				const reg = h.registered.get(tc.name)?.find((m) => m.id === tc.model.id);
				assert.ok(reg, `expected registered model for ${tc.serverType}`);
				const compat = reg.compat as Record<string, unknown>;
				for (const [key, value] of Object.entries(tc.expected)) {
					assert.equal(compat[key], value, `${tc.serverType} compat.${key}`);
				}
				assert.equal(compat.thinkingFormat, "chat-template", `${tc.serverType} extension thinking compat preserved`);
				assert.equal(compat.supportsReasoningEffort, false);
			},
		);
	}

	// Mixed llama-swap: Basalt and llama.cpp side by side, plus fixed & adaptive aliases inheriting exact per-model compat.
	const basaltModel = {
		id: "qwen4-35b",
		owned_by: "llama-swap",
		__md: {
			serverType: "Basalt",
			contextWindow: 1_000_000,
			vision: true,
			hasThinkingReport: true,
			thinkingDefault: true,
			preserveThinkingDefault: true,
			reasoningEfforts: ["low", "high", "max"],
		},
	};
	const llamaModel = {
		id: "qwen3.8-27b",
		owned_by: "llama-swap",
		__md: {
			serverType: "llama.cpp",
			contextWindow: 131072,
		},
	};
	const tunedProfile = {
		slug: "tuned",
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "low" },
		sampling: { temperature: 0.6 },
		exposeAsModel: true,
	};
	const routing = {
		enabled: true,
		aliasSlug: "adaptive",
		levels: { off: "tuned", minimal: "tuned", low: "tuned", medium: "tuned", high: "tuned", xhigh: "tuned", max: "tuned" },
	};
	await withSource(
		offlineSource({
			name: "desktop-swap",
			serverType: "llama-swap",
			cachedModels: [basaltModel, llamaModel],
			modelProfiles: { "qwen4-35b": [tunedProfile], "qwen3.8-27b": [tunedProfile] },
			modelProfileRouting: { "qwen4-35b": routing, "qwen3.8-27b": routing },
			modelProfileFamily: { "qwen4-35b": "qwen4", "qwen3.8-27b": "qwen3.8" },
			profileSchemaVersion: 3,
		}),
		async (h) => {
			const models = h.registered.get("desktop-swap") ?? [];
			const byId = (id: string) => models.find((m) => m.id === id)?.compat as Record<string, unknown> | undefined;

			for (const id of ["qwen4-35b", "qwen4-35b@tuned", "qwen4-35b@adaptive"]) {
				const compat = byId(id);
				assert.ok(compat, `missing ${id}`);
				assert.equal(compat.sendSessionAffinityHeaders, true, `${id} enables session affinity`);
				assert.equal(compat.sessionAffinityFormat, "openrouter", `${id} uses openrouter x-session-id`);
				assert.equal(compat.supportsStore, false, `${id} disables store`);
				assert.equal(compat.promptCacheKeyMode, "disabled", `${id} disables cloud prompt_cache_key`);
				assert.equal(compat.supportsLongCacheRetention, false, `${id} disables long cache retention`);
			}

			for (const id of ["qwen3.8-27b", "qwen3.8-27b@tuned", "qwen3.8-27b@adaptive"]) {
				const compat = byId(id);
				assert.ok(compat, `missing ${id}`);
				assert.equal(compat.sendSessionAffinityHeaders, false, `${id} does NOT send session affinity`);
				assert.equal(compat.sessionAffinityFormat, undefined, `${id} has no sessionAffinityFormat`);
				assert.equal(compat.supportsStore, false, `${id} disables store`);
				assert.equal(compat.promptCacheKeyMode, "disabled", `${id} disables cloud prompt_cache_key`);
			}
		},
	);

	// Explicit user provider.compat overrides engine defaults.
	await withSource(
		offlineSource({
			name: "basalt-override",
			serverType: "Basalt",
			cachedModels: [{ id: "qwen4-35b", owned_by: "basalt", context_length: 1_000_000 }],
			compat: { sendSessionAffinityHeaders: false, supportsStore: true },
			profileSchemaVersion: 3,
		}),
		async (h) => {
			const compat = h.registered.get("basalt-override")?.find((m) => m.id === "qwen4-35b")?.compat as Record<string, unknown>;
			assert.equal(compat.sendSessionAffinityHeaders, false);
			assert.equal(compat.supportsStore, true);
		},
	);
});

test("doctor invokes fetchDoctorCacheTelemetry on oMLX (/api/status with Bearer auth, never /admin/api/stats) and shows adapter + cache lines", { concurrency: false }, async () => {
	const secret = "omlx-doctor-secret-99x";
	const requests: Array<{ path: string; auth: string | undefined }> = [];
	const server = createServer((req, res) => {
		const path = req.url ?? "";
		requests.push({ path, auth: req.headers.authorization });
		if (req.headers.authorization !== `Bearer ${secret}`) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: `invalid key ${secret}` }));
			return;
		}
		const json = (body: unknown) => {
			res.writeHead(200, { "content-type": "application/json", "x-powered-by": "oMLX" });
			res.end(JSON.stringify(body));
		};
		if (path === "/v1/models") {
			return json({ data: [{ id: QWEN, owned_by: "omlx", context_window: 262144, max_tokens: 32768 }] });
		}
		if (path === "/v1/models/status") {
			return json({
				models: [
					{
						id: QWEN,
						model_type: "vlm",
						loaded: true,
						external_engine: "splash",
						pinned: true,
						thinking_default: true,
						preserve_thinking_default: true,
						reasoning_efforts: ["low", "medium", "xhigh"],
					},
				],
			});
		}
		if (path === "/api/status") {
			return json({
				cache_efficiency: 87.5,
				total_cached_tokens: 14_000,
				total_prompt_tokens: 16_000,
				avg_prefill_tps: 420.4,
			});
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	try {
		const { h, run } = await startWith({
			name: "mac-omlx",
			baseUrl,
			apiKey: secret,
			serverType: "oMLX",
			profileSchemaVersion: 3,
		});
		requests.length = 0;

		const report = await run("doctor");
		assert.ok(
			requests.some((r) => r.path === "/api/status" && r.auth === `Bearer ${secret}`),
			`expected GET /api/status with Bearer auth, got: ${JSON.stringify(requests)}`,
		);
		assert.ok(
			requests.every((r) => !r.path.includes("/admin/")),
			`must NEVER call /admin/* endpoints, got: ${JSON.stringify(requests)}`,
		);
		assert.match(report, /adapter: mid-convo system preserved · cloud cache keys off/);
		assert.match(report, /live cache: cache efficiency 87\.5% · 14\.0K\/16\.0K cached tok · avg prefill 420 t\/s/);
		assert.match(report, /Splash disk cache \(ignores X-oMLX-Cache\) · pinned/);
		assert.doesNotMatch(report, new RegExp(secret));

		// Also verify TUI /discover doctor runs the loader and displays telemetry in the report panel.
		requests.length = 0;
		const tuiNotifications: string[] = [];
		let reportScreen = "";
		const ctx = scriptedTui([
			(press) => {
				reportScreen = press("j");
				press("q");
			},
		], tuiNotifications);
		await h.commands.get("discover")?.handler("doctor", ctx);
		assert.equal(ctx.stepsLeft(), 0);
		assert.ok(requests.some((r) => r.path === "/api/status" && r.auth === `Bearer ${secret}`));
		assert.match(reportScreen, /Model Discovery diagnostics/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		saveProviders([]);
	}
});

test("doctor on mixed llama-swap summarizes per-engine adapter notes and respects L019 fail-closed telemetry", { concurrency: false }, async () => {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		const path = req.url ?? "";
		requests.push(path);
		const json = (body: unknown) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (path === "/running") {
			return json({ running: [{ model: "basalt-qwen4", state: "ready" }] });
		}
		if (path === "/upstream/basalt-qwen4/v1/status") {
			return json({
				context: { elastic_kv_ceiling: 1_000_000 },
				concurrency: { serving: 1, preemptions: 0 },
				last_timings: { cache_n: 12345 },
			});
		}
		res.writeHead(500);
		res.end("must not wake idle member");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	try {
		const provider: DiscoveredProvider = {
			name: "desktop-swap",
			baseUrl,
			serverType: "llama-swap",
			lastScanned: 1,
			profileSchemaVersion: 3,
			cachedModels: [
				{
					id: "qwen4-35b",
					owned_by: "llama-swap",
					meta: { llamaswap: { member: "basalt-qwen4" } },
					__md: { serverType: "Basalt", contextWindow: 1_000_000, cache: { kvFormat: "int8", totalSlots: 2, engineVersion: "0.9.0" } },
				},
				{
					id: "qwen3.8-27b",
					owned_by: "llama-swap",
					meta: { llamaswap: { member: "llama-qwen38" } },
					__md: { serverType: "llama.cpp", contextWindow: 131072, cache: { endpointSlots: true, totalSlots: 2 } },
				},
			],
		};
		// Start with offline-like failure on /v1/models so cachedModels stays intact, then test doctor.
		const { run } = await startWith(provider);
		requests.length = 0;

		const report = await run("doctor");
		assert.match(
			report,
			/adapter: Basalt: x-session-id affinity · cloud cache keys off; llama\.cpp: cloud cache keys off/,
		);
		assert.match(report, /live cache \(basalt-qwen4\): elastic KV ceiling 1,000,000 · serving 1 · preemptions 0 · last cache_n 12,345/);
		assert.deepEqual(requests, ["/running", "/upstream/basalt-qwen4/v1/status"]);
		assert.ok(requests.every((p) => !p.includes("llama-qwen38")), "idle llama-swap member must never be probed");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		saveProviders([]);
	}
});

test("before_provider_request repairs response_format.json_schema.schema on local providers and ignores cloud providers", { concurrency: false }, async () => {
	await withSource(offlineSource({ name: "local-basalt", serverType: "Basalt", profileSchemaVersion: 3 }), async (h) => {
		const handlers = h.eventHandlers.get("before_provider_request") ?? [];
		assert.equal(handlers.length, 1);
		const hook = handlers[0]!;

		const dirtyPayload = {
			model: QWEN,
			messages: [{ role: "user", content: "hi" }],
			response_format: {
				type: "json_schema",
				json_schema: {
					name: "result",
					strict: true,
					schema: {
						type: "object",
						properties: {
							items: {
								type: "array",
								items: {
									$ref: "#/$defs/Entry",
									$defs: {
										Entry: { type: "string", maxLength: 2000 },
									},
								},
							},
						},
					},
				},
			},
		};

		// Cloud provider: untouched (returns undefined, never mutates).
		const cloudResult = hook({ payload: dirtyPayload }, { model: { provider: "anthropic", id: "claude-4" } });
		assert.equal(cloudResult, undefined);

		// Local provider: repairs response_format.json_schema.schema cleanly.
		const localResult = hook({ payload: dirtyPayload }, { model: { provider: "local-basalt", id: QWEN } }) as
			| { response_format?: { json_schema?: { schema?: Record<string, unknown> } } }
			| undefined;
		assert.ok(localResult, "expected repaired payload for local provider");
		const repairedSchema = localResult.response_format?.json_schema?.schema as {
			properties?: { items?: { items?: Record<string, unknown> } };
		};
		assert.equal(repairedSchema?.properties?.items?.items?.$ref, undefined);
		assert.equal(repairedSchema?.properties?.items?.items?.$defs, undefined);
		assert.equal(repairedSchema?.properties?.items?.items?.type, "string");
		assert.equal(repairedSchema?.properties?.items?.items?.maxLength, 2001);

		// Clean payload on local provider: preserves identity (returns undefined).
		const cleanPayload = { model: QWEN, messages: [{ role: "user", content: "hi" }] };
		assert.equal(hook({ payload: cleanPayload }, { model: { provider: "local-basalt", id: QWEN } }), undefined);
	});
});

test("Splash: registration gates supportsMidConvoSystemMessages by later_system, repairs schemas, and doctor probes GET /status with Bearer auth", { concurrency: false }, async () => {
	const secret = "splash-token-9988";
	let laterSystemValue: string = "patched";
	const seen: Array<{ path: string; auth?: string }> = [];
	const server = createServer((req, res) => {
		const path = req.url ?? "";
		seen.push({ path, auth: req.headers.authorization });
		const json = (body: unknown) => {
			res.writeHead(200, { "content-type": "application/json", server: "Splash" });
			res.end(JSON.stringify(body));
		};
		if (path === "/v1/models") {
			return json({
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
			});
		}
		if (path === "/status") {
			return json({
				ready: true,
				capabilities: { max_context_tokens: 1048576 },
				vision: true,
				reasoning_switch: true,
				chat_template: { later_system: laterSystemValue, later_tools: "in_place" },
				weights: { released: false, restoring: false },
				frontend: { preparation_capacity: 4 },
				gpu_share: { percent: 90 },
				disk: { used_bytes: 2 * 1024 ** 3, capacity_bytes: 32 * 1024 ** 3, writes_gated: "no" },
				cache: { token_hit_rate: 0.91, reused_tokens: 18_200, prompt_tokens: 20_000, reused_disk_tokens: 4_000 },
				metrics: { prefill_tokens_per_second: 650, decode_tokens_per_second: 78, draft_acceptance_rate: 0.8 },
				memory_pressure: "normal",
				thermal_state: "nominal",
			});
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	try {
		const { h, run } = await startWith({
			name: "splash-local",
			baseUrl,
			apiKey: secret,
			profileSchemaVersion: 3,
		});
		const registered = h.registered.get("splash-local");
		assert.ok(registered && registered.length === 1);
		assert.equal(registered[0]!.id, "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL");
		const registeredCompat = registered[0]!.compat as Record<string, unknown> | undefined;
		assert.equal(registeredCompat?.supportsMidConvoSystemMessages, true);
		assert.equal(registeredCompat?.supportsMidConvoToolAdditions, false);
		assert.equal(registeredCompat?.sendSessionAffinityHeaders, false);
		assert.equal(registeredCompat?.promptCacheKeyMode, "disabled");

		// Schema repair hook is active for Splash (llguidance strict tools / response_format).
		const hook = (h.eventHandlers.get("before_provider_request") ?? [])[0]!;
		const dirty = {
			model: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
			messages: [{ role: "user", content: "hi" }],
			tools: [
				{
					type: "function",
					function: {
						name: "t",
						strict: true,
						parameters: {
							type: "object",
							properties: {
								items: {
									type: "array",
									items: { $ref: "#/$defs/X", $defs: { X: { type: "string", maxLength: 2000 } } },
								},
							},
						},
					},
				},
			],
		};
		const repaired = hook({ payload: dirty }, { model: { provider: "splash-local", id: dirty.model } }) as
			| {
					tools?: Array<{
						function?: { parameters?: { properties?: { items?: { items?: Record<string, unknown> } } } };
					}>;
			  }
			| undefined;
		assert.ok(repaired, "Splash must repair nested $defs/$ref tool schemas");
		assert.deepEqual(repaired.tools?.[0]?.function?.parameters?.properties?.items?.items, {
			type: "string",
			maxLength: 2001,
		});

		// Doctor reports adapter policy, live telemetry, passive cache metadata, and never leaks the API key.
		seen.length = 0;
		const report = await run("doctor");
		assert.ok(seen.some((r) => r.path === "/status" && r.auth === `Bearer ${secret}`));
		assert.match(report, /adapter: mid-convo system preserved · cloud cache keys off/);
		assert.match(
			report,
			/live cache: hit rate 91% · 18\.2K\/20\.0K reused tok \(4\.0K disk\) · prefill 650 t\/s · decode 78 t\/s · draft accept 80% · SSD 2\.0 GiB\/32\.0 GiB/,
		);
		assert.match(report, /later_system patched · later_tools in_place · prep slots 4 · GPU share 90%/);
		assert.doesNotMatch(report, new RegExp(secret));

		// When /status reports later_system: "unsupported", rescan disables supportsMidConvoSystemMessages.
		laterSystemValue = "unsupported";
		await run("source rescan splash-local");
		const updated = h.registered.get("splash-local");
		const updatedCompat = updated?.[0]?.compat as Record<string, unknown> | undefined;
		assert.equal(updatedCompat?.supportsMidConvoSystemMessages, false);
		const reportUnsupported = await run("doctor");
		assert.match(reportUnsupported, /adapter: cloud cache keys off/);
		assert.match(reportUnsupported, /cache warning · later_system unsupported/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		saveProviders([]);
	}
});

test("model <id> test runs agent readiness probe headlessly and warns on llama-swap members", { concurrency: false }, async () => {
	const requests: Array<{ path: string; body?: Record<string, unknown> }> = [];
	const server = createServer(async (req, res) => {
		const path = req.url ?? "";
		if (path === "/v1/models" || path === "/upstream/vllm/v1/models") {
			requests.push({ path });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					data: [{ id: "Qwen3.8-27B", owned_by: "vllm", root: "Qwen/Qwen3.8-27B", max_model_len: 131072 }],
				}),
			);
			return;
		}
		if (path === "/version" || path === "/upstream/vllm/version") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ version: "0.11.0" }));
			return;
		}
		if (path === "/running") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ running: [{ model: "llamacpp", state: "ready" }] }));
			return;
		}
		if (path === "/v1/chat/completions" || path === "/upstream/vllm/v1/chat/completions") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
			requests.push({ path, body });
			const tools = Array.isArray(body.tools) ? body.tools : [];
			const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role: string }>) : [];
			const kwargs = (body.chat_template_kwargs ?? {}) as Record<string, unknown>;
			if (tools.length > 0) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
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
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						choices: [{ message: { role: "assistant", content: "2" } }],
						usage: { prompt_tokens: 220, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 180 } },
					}),
				);
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					choices: [
						{
							message: {
								role: "assistant",
								content: "OK",
								...(kwargs.enable_thinking === true ? { reasoning_content: "brief check" } : {}),
							},
						},
					],
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	try {
		const { run } = await startWith({
			name: "vllm-local",
			baseUrl,
			serverType: "vLLM",
			cachedModels: [{ id: "Qwen3.8-27B", owned_by: "vllm", root: "Qwen/Qwen3.8-27B", max_model_len: 131072 }],
			lastScanned: 1,
			profileSchemaVersion: 3,
		});
		const out = await run("model Qwen3.8-27B test --source vllm-local");
		assert.match(out, /Agent Readiness: vllm-local\/Qwen3\.8-27B \(vLLM\) — READY/);
		assert.match(out, /\[PASS\] tool-calling:/);
		assert.match(out, /\[PASS\] thinking-control:/);
		assert.match(out, /\[PASS\] kv-cache: Cache hit 82% \(180\/220 tok\)/);

		// Idle llama-swap member prints L019 engine-start notice before running the explicit test.
		const swapRun = await startWith({
			name: "swap-vllm",
			baseUrl: `${baseUrl}/upstream/vllm`,
			serverType: "vLLM",
			cachedModels: [{ id: "Qwen3.8-27B", owned_by: "vllm", root: "Qwen/Qwen3.8-27B", max_model_len: 131072 }],
			lastScanned: 1,
			profileSchemaVersion: 3,
		});
		const swapOut = await swapRun.run("model Qwen3.8-27B test");
		assert.match(swapOut, /This test starts the llama-swap engine "vllm" and stops the engine that runs now\./);
		assert.match(swapOut, /Agent Readiness: swap-vllm\/Qwen3\.8-27B \(vLLM\) — READY/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		saveProviders([]);
	}
});

test("scan-local runs headlessly and formats output cleanly", { concurrency: false }, async () => {
	saveProviders([]);
	const h = harness();
	await extension(h.api);
	const command = h.commands.get("discover");
	assert.ok(command);
	const out = await captureConsole(async () => {
		await command.handler("scan-local", context("print"));
	});
	assert.match(out, /(?:Found \d+ local server|No local inference servers found on standard localhost ports)/);
});

test("thinking_level_select emits a soft one-time-per-session KV prefix notice for token-0 families", { concurrency: false }, async () => {
	const provider: DiscoveredProvider = {
		name: "token0-test",
		baseUrl: "http://127.0.0.1:1",
		serverType: "oMLX",
		cachedModels: [
			{ id: "Qwen3.8-27B", owned_by: "omlx", context_window: 262144, max_tokens: 32768 },
			{ id: "DeepSeek-V4.1", owned_by: "omlx", context_window: 131072, max_tokens: 16384 },
			{ id: "K2-Horizon-100B", owned_by: "omlx", context_window: 131072, max_tokens: 16384 },
		],
		lastScanned: 1,
		profileSchemaVersion: 3,
	};
	await withSource(provider, async (h) => {
		const onSessionStart = (h.eventHandlers.get("session_start") ?? [])[0];
		const onSessionBeforeSwitch = (h.eventHandlers.get("session_before_switch") ?? [])[0];
		const onThinkingSelect = (h.eventHandlers.get("thinking_level_select") ?? [])[0];
		assert.ok(onSessionStart);
		assert.ok(onSessionBeforeSwitch);
		assert.ok(onThinkingSelect);

		const notices: Array<{ msg: string; level: string }> = [];
		const makeCtx = (
			modelId: string,
			thinkingLevel: string,
			mode: "tui" | "print" = "tui",
		) => ({
			mode,
			hasUI: mode === "tui",
			model: { provider: "token0-test", id: modelId },
			thinkingLevel,
			ui: {
				notify: (msg: string, level = "info") => notices.push({ msg, level }),
				setStatus: () => {},
			},
		});

		// Session start seeds initial level ("off"); no notice yet.
		onSessionStart({ type: "session_start", reason: "startup" }, makeCtx("Qwen3.8-27B", "off"));
		assert.equal(notices.length, 0);

		// Same level -> no notice.
		onThinkingSelect({ type: "thinking_level_select", level: "off", previousLevel: "off" }, makeCtx("Qwen3.8-27B", "off"));
		assert.equal(notices.length, 0);

		// First actual level change on Qwen3.8-27B -> emits notice once.
		onThinkingSelect({ type: "thinking_level_select", level: "high", previousLevel: "off" }, makeCtx("Qwen3.8-27B", "high"));
		assert.deepEqual(notices, [
			{ msg: "Note: changing thinking level re-prefills the KV prefix on Qwen 3.8.", level: "info" },
		]);

		// Second level change on same model in same session -> suppressed.
		onThinkingSelect({ type: "thinking_level_select", level: "low", previousLevel: "high" }, makeCtx("Qwen3.8-27B", "low"));
		assert.equal(notices.length, 1);

		// New token-0 family (DeepSeek-V4.1) in print mode (hasUI: false) -> suppressed.
		onThinkingSelect({ type: "thinking_level_select", level: "high", previousLevel: "low" }, makeCtx("DeepSeek-V4.1", "high", "print"));
		assert.equal(notices.length, 1);

		// DeepSeek-V4.1 in TUI mode -> notifies once.
		onThinkingSelect({ type: "thinking_level_select", level: "low", previousLevel: "high" }, makeCtx("DeepSeek-V4.1", "low", "tui"));
		assert.equal(notices.length, 2);
		assert.match(notices[1]!.msg, /Note: changing thinking level re-prefills the KV prefix on DeepSeek/);

		// Suffix-only family (K2-Horizon) -> never notifies.
		onThinkingSelect({ type: "thinking_level_select", level: "high", previousLevel: "off" }, makeCtx("K2-Horizon-100B", "high", "tui"));
		assert.equal(notices.length, 2);

		// session_before_switch clears the guard -> next change on Qwen3.8-27B notifies again.
		onSessionBeforeSwitch({ type: "session_before_switch" }, makeCtx("Qwen3.8-27B", "low", "tui"));
		onThinkingSelect({ type: "thinking_level_select", level: "xhigh", previousLevel: "low" }, makeCtx("Qwen3.8-27B", "xhigh", "tui"));
		assert.equal(notices.length, 3);
	});
});
