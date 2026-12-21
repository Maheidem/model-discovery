import assert from "node:assert/strict";
import test from "node:test";
import {
	buildDiagnosticsLines,
	buildHomeItems,
	buildHomeSummary,
	formatDiscoveryStatus,
	isToken0EffortFamily,
	sourceAvailability,
	summarizeSources,
} from "../extensions/ui-model.ts";
import type { DiscoveredProvider } from "../extensions/storage.ts";
import { describeFamilyRegistry, loadBundledFamilies } from "../extensions/family-store.ts";
import { agentContextWarning, resolveModel } from "../extensions/model-plan.ts";
import { extractModelConfig, ENRICH_KEY } from "../extensions/providers.ts";
import { frameHeight } from "@maheidem/pi-panel-kit";
import {
	buildEndpointSnapshot,
	buildModelSnapshot,
	buildPresetRecipesSnapshot,
	buildPresetSnapshot,
	buildPresetsSnapshot,
	buildRoutingSnapshot,
	buildSourceSettingsSnapshot,
	describeThinkingProfile,
	ENDPOINT_PANEL_ROWS,
	MODEL_PANEL_ROWS,
	modelTestConfirmMessage,
	PRESET_FIELD_ORDER,
	PRESET_PANEL_ROWS,
	PRESET_RECIPES_PANEL_ROWS,
	PRESETS_PANEL_ROWS,
	ROUTING_PANEL_ROWS,
	SOURCE_SETTINGS_PANEL_ROWS,
	rescanConfirmMessage,
	rescanNeedsConfirm,
	type ModelPanelModel,
} from "../extensions/ui/endpoint-panel.ts";

const providers: DiscoveredProvider[] = [
	{
		name: "ready",
		baseUrl: "http://localhost:8080",
		serverType: "oMLX",
		apiKey: "never-render-this-secret",
		cachedModels: [{ id: "qwen" }],
		lastScanned: 1,
	},
	{
		name: "cached",
		baseUrl: "http://localhost:8081",
		serverType: "llama.cpp",
		apiKey: "never-render-this-secret",
		cachedModels: [{ id: "one" }, { id: "two" }],
		lastScanError: "connection refused for never-render-this-secret",
	},
	{
		name: "down",
		baseUrl: "http://localhost:8082",
		lastScanError: "unreachable",
	},
];

test("home model progressively discloses health and actions", () => {
	assert.deepEqual(sourceAvailability(providers[0]), "ready");
	assert.deepEqual(sourceAvailability(providers[1]), "degraded");
	assert.deepEqual(sourceAvailability(providers[2]), "unavailable");
	assert.deepEqual(summarizeSources(providers), {
		sourceCount: 3,
		modelCount: 3,
		readyCount: 1,
		degradedCount: 1,
		unavailableCount: 1,
		unscannedCount: 0,
		standbyCount: 0,
		unknownCount: 0,
	});
	assert.match(buildHomeSummary(providers).join("\n"), /1 ready · 1 cached · 1 unavailable/);
	const items = buildHomeItems(providers);
	assert.deepEqual(items.slice(-4).map((item) => item.value), ["add", "rescan-all", "diagnostics", "quit"]);
	assert.equal(buildHomeItems([])[0]?.value, "add");
});

test("status and diagnostics are useful but secret-safe", () => {
	const status = formatDiscoveryStatus(providers, { storagePath: "/tmp/home/.pi/agent/model-discovery.json", home: "/tmp/home" });
	assert.match(status, /^Model Discovery/m);
	assert.match(status, /Storage: ~\/\.pi\/agent\/model-discovery\.json/);
	assert.match(status, /cached\/degraded/);
	assert.doesNotMatch(status, /never-render-this-secret/);
	const diagnostics = buildDiagnosticsLines(providers).join("\n");
	assert.match(diagnostics, /authentication: API key configured/);
	assert.match(diagnostics, /latest error: connection refused/);
	assert.doesNotMatch(diagnostics, /never-render-this-secret/);
});

test("empty home makes the primary action obvious", () => {
	assert.deepEqual(buildHomeSummary([]), [
		"No sources configured",
		"Add a source to discover models from a local OpenAI-compatible endpoint.",
	]);
	assert.match(formatDiscoveryStatus([], { storagePath: "/tmp/config", home: "/tmp/home" }), /No sources configured/);
});

// ---------------------------------------------------------------------------
// Model families on the screens
// ---------------------------------------------------------------------------

const registry = loadBundledFamilies();

/** The model panel input that the host makes from `resolveModel()`. */
function panelModel(raw: Record<string, unknown>, serverType: string, override: Record<string, unknown> = {}): ModelPanelModel {
	const config = extractModelConfig(raw);
	const resolved = resolveModel({ modelOverrides: { [config.id]: override } }, config, registry, serverType);
	return {
		id: config.id,
		flags: "",
		serverContextWindow: config.contextWindow,
		serverMaxTokens: config.maxTokens,
		contextWindow: resolved.contextWindow,
		contextWindowSource: resolved.contextWindowSource,
		maxTokens: resolved.maxTokens,
		maxTokensSource: resolved.maxTokensSource,
		reasoning: resolved.reasoning,
		reasoningSource: resolved.reasoningSource,
		reasoningSetting: override.reasoning === undefined ? "auto" : override.reasoning ? "on" : "off",
		vision: resolved.vision,
		visionSource: resolved.visionSource,
		visionSetting: override.input === undefined ? "auto" : (override.input as string[]).includes("image") ? "on" : "off",
		familyLabel: resolved.family?.label,
		familySource: resolved.familySource,
		familySetting: (override.family as string | undefined) ?? "auto",
		familyChoices: registry.families.map((family) => family.id),
		thinking: resolved.thinking,
		audio: resolved.audio,
		tools: resolved.tools,
		defaultsOn: resolved.defaultsOn,
		hasDefaults: resolved.defaults !== undefined,
		hidden: resolved.hidden,
		kind: resolved.kind,
		reportSource: config.source,
		contextWarning: resolved.contextWarning,
		presetCount: 0,
		routingSummary: "not configured",
		overridden: Object.keys(override).length > 0,
	};
}

function modelPanelText(model: ModelPanelModel) {
	const built = buildModelSnapshot({ version: "0.0.0", sourceName: "local", model });
	const rows = Object.fromEntries(built.snapshot.sections.flatMap((section) => section.rows).map((row) => [row.key, row]));
	return { built, rows, lines: [...(built.snapshot.summaryLines ?? []), ...(built.snapshot.detailLines ?? [])].join("\n") };
}

test("the model panel shows the family, the thinking profile and the source of each value", () => {
	const qwen = panelModel(
		{
			id: "Qwen3.8-27B",
			owned_by: "omlx",
			[ENRICH_KEY]: { modelType: "vlm", vision: true, hasThinkingReport: true, thinkingDefault: true, preserveThinkingDefault: true, reasoningEfforts: ["low", "medium", "xhigh"] },
		},
		"oMLX",
	);
	const { built, rows, lines } = modelPanelText(qwen);
	assert.equal(frameHeight(built.snapshot), MODEL_PANEL_ROWS);
	assert.match(lines, /family: Qwen 3\.8 \(name\) \[tools\]/);
	assert.match(lines, /thinking: switch \+ efforts low, medium, xhigh · preserve · from server/);
	assert.equal(rows["model:Qwen3.8-27B:vision"].value, "yes (server)");
	assert.equal(rows["model:Qwen3.8-27B:reasoning"].value, "on (server)");
	assert.equal(rows["model:Qwen3.8-27B:family"].value, "Qwen 3.8 (name)");
	assert.equal(rows["model:Qwen3.8-27B:defaults"].value, "on · Qwen 3.8 (off, low, medium, xhigh)");
	assert.equal(rows["model:Qwen3.8-27B:hidden"].value, "yes · chat");
	assert.equal(rows["model:Qwen3.8-27B:hidden"].rawValue, "true");
	// The reasoning row and the vision row cycle on, off, auto. The stored setting is the raw value.
	for (const key of ["model:Qwen3.8-27B:vision", "model:Qwen3.8-27B:reasoning"]) {
		assert.equal(rows[key].kind, "cycle");
		assert.deepEqual(rows[key].choices, ["on", "off", "auto"]);
		assert.equal(rows[key].rawValue, "auto");
	}
	assert.deepEqual(rows["model:Qwen3.8-27B:family"].choices?.slice(0, 2), ["auto", "qwen4"]);
	assert.equal(rows["model:Qwen3.8-27B:family"].choices?.at(-1), "none");
});

test("the model panel shows a server fact that wins over the family, and a user setting that wins over the server", () => {
	// llama.cpp `/props` says that the loaded Gemma 4 has no vision part.
	const raw = { id: "gemma-4-e4b-it", [ENRICH_KEY]: { vision: false } };
	const server = modelPanelText(panelModel(raw, "llama.cpp"));
	assert.equal(server.rows["model:gemma-4-e4b-it:vision"].value, "no (server)");
	assert.match(server.lines, /family: Gemma 4 \(name\) \[audio\] \[tools\]/);
	assert.match(server.lines, /thinking: switch only · from family/);
	assert.equal(frameHeight(server.built.snapshot), MODEL_PANEL_ROWS);

	const forced = modelPanelText(panelModel(raw, "llama.cpp", { input: ["text", "image"], reasoning: false, family: "gemma4" }));
	assert.equal(forced.rows["model:gemma-4-e4b-it:vision"].value, "yes (your setting)");
	assert.equal(forced.rows["model:gemma-4-e4b-it:vision"].rawValue, "on");
	assert.equal(forced.rows["model:gemma-4-e4b-it:reasoning"].value, "off (your setting)");
	assert.equal(forced.rows["model:gemma-4-e4b-it:reasoning"].rawValue, "off");
	assert.equal(forced.rows["model:gemma-4-e4b-it:family"].value, "Gemma 4 (your setting)");

	const family = modelPanelText(panelModel({ id: "gemma-4-31b" }, "OpenAI-compatible"));
	assert.equal(family.rows["model:gemma-4-31b:vision"].value, "yes (family)");
});

test("the model panel shows a model with no family and a hidden model", () => {
	const plain = modelPanelText(panelModel({ id: "plain-model" }, "OpenAI-compatible", { family: "none" }));
	assert.match(plain.lines, /family: none \(your setting\)/);
	assert.match(plain.lines, /thinking: none/);
	assert.equal(plain.rows["model:plain-model:defaults"].disabled, true);
	assert.equal(frameHeight(plain.built.snapshot), MODEL_PANEL_ROWS);

	const hidden = modelPanelText(panelModel({ id: "embeddinggemma-2", model_type: "embedding" }, "oMLX"));
	assert.equal(hidden.rows["model:embeddinggemma-2:hidden"].value, "no · hidden (embedding)");
	assert.equal(hidden.rows["model:embeddinggemma-2:hidden"].rawValue, "false");
	assert.equal(hidden.rows["model:embeddinggemma-2:family"].value, "none");

	assert.equal(
		describeThinkingProfile({ toggle: false, efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], preserveThinking: false, source: "server" }),
		"efforts none…max · from server",
	);
});

test("the model panel of a model with no thinking control on the engine", () => {
	const report = { hasThinkingReport: true, thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null, vision: true };
	const id = "ggml-org/inkling-2-mini";
	const { rows, lines } = modelPanelText(panelModel({ id, [ENRICH_KEY]: report }, "LM Studio"));
	assert.match(lines, /thinking: none · from server/);
	assert.equal(rows[`model:${id}:reasoning`].value, "off (server)");
	assert.equal(rows[`model:${id}:defaults`].value, "on · Inkling 2 Mini");
	const off = modelPanelText(panelModel({ id, [ENRICH_KEY]: report }, "LM Studio", { familyDefaults: false }));
	assert.equal(off.rows[`model:${id}:defaults`].value, "off · base model sends no sampling");
	// No family: no sampling, thus no recommended defaults.
	const plain = modelPanelText(panelModel({ id: "plain-chat:latest", [ENRICH_KEY]: report }, "Ollama"));
	assert.equal(plain.rows["model:plain-chat:latest:defaults"].value, "not available · no thinking control and no family sampling");
	// The same report on oMLX gives no profile: the text stays "none".
	assert.match(modelPanelText(panelModel({ id, [ENRICH_KEY]: report }, "oMLX")).lines, /thinking: none(\n|$)/);
	assert.equal(describeThinkingProfile({ toggle: false, efforts: [], preserveThinking: false, source: "server" }), "none · from server");
});

test("the source panel lists hidden models after the other models, with the kind", () => {
	const built = buildEndpointSnapshot({
		version: "0.0.0",
		source: { name: "local", baseUrl: "http://localhost:8080", serverType: "oMLX", online: true, modelCount: 3, cachedCount: 3, hasApiKey: false },
		models: [
			{ id: "Qwen3-ASR", flags: "", summary: "s", presetCount: 0, hiddenKind: "speech-to-text" },
			{ id: "embeddinggemma-2", flags: "", summary: "s", presetCount: 0, hiddenKind: "embedding" },
			{ id: "Qwen3.8-27B", flags: " [vision]", summary: "s", presetCount: 0 },
		],
	});
	assert.deepEqual(
		built.snapshot.sections[0].rows.map((row) => row.label),
		["Qwen3.8-27B [vision]", "Qwen3-ASR · hidden (speech-to-text)", "embeddinggemma-2 · hidden (embedding)"],
	);
});

test("the presets panel has the row for the recommended presets, and arms it when it replaces a preset", () => {
	const base = { version: "0.0.0", sourceName: "local", modelId: "m", presets: [], routingSummary: "not configured" };
	const key = "preset:m:defaults";
	const rowOf = (input: Parameters<typeof buildPresetsSnapshot>[0]) => {
		const built = buildPresetsSnapshot(input);
		assert.equal(frameHeight(built.snapshot), PRESETS_PANEL_ROWS);
		return { row: built.snapshot.sections[1].rows.find((row) => row.key === key), detail: built.snapshot.detailLines?.[0] };
	};
	const none = rowOf(base);
	assert.equal(none.row?.disabled, true);
	assert.match(none.row?.value ?? "", /no thinking control/);

	const defaults = { label: "Qwen 3.8", presetCount: 4, aliasSlug: "adaptive", replaces: [] as string[] };
	const free = rowOf({ ...base, defaults });
	assert.equal(free.row?.label, "Copy family defaults to edit");
	assert.equal(free.row?.value, "copy 4 preset(s) of Qwen 3.8 ›");
	assert.equal(
		free.detail,
		"Copy 4 preset(s) of Qwen 3.8 to customize and enable @adaptive.",
	);

	const replaces = { ...defaults, replaces: ["instruct"] };
	assert.match(rowOf({ ...base, defaults: replaces }).row?.value ?? "", /^arm… · replace "instruct"/);
	assert.match(rowOf({ ...base, defaults: replaces, armed: [key] }).row?.value ?? "", /press again · replace "instruct"/);
});

test("the preset editor offers only the thinking values that the model accepts", () => {
	const fields = Object.fromEntries(PRESET_FIELD_ORDER.map((field) => [field, ""])) as Record<(typeof PRESET_FIELD_ORDER)[number], string>;
	const base = { version: "0.0.0", sourceName: "local", modelId: "m", handle: "p", fields, aliasId: "m@p", exposeAsModel: true, issues: [], isNew: true };
	const rowsOf = (input: Parameters<typeof buildPresetSnapshot>[0]) =>
		Object.fromEntries([0, 1].flatMap((page) => buildPresetSnapshot({ ...input, page }).snapshot.sections[0].rows).map((row) => [row.key, row]));

	const unknown = rowsOf(base);
	assert.deepEqual(unknown["cfg:preset:m:p:reasoning_effort"].choices, ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);

	const qwen = rowsOf({ ...base, effortChoices: ["low", "medium", "xhigh"], hasToggle: true });
	assert.deepEqual(qwen["cfg:preset:m:p:reasoning_effort"].choices, ["", "low", "medium", "xhigh"]);
	assert.deepEqual(qwen["cfg:preset:m:p:enable_thinking"].choices, ["", "true", "false"]);

	// Inkling: efforts and no switch. Gemma 4: a switch and no effort.
	assert.equal(rowsOf({ ...base, effortChoices: ["none", "max"], hasToggle: false })["cfg:preset:m:p:enable_thinking"].disabled, true);
	assert.equal(rowsOf({ ...base, effortChoices: [], hasToggle: true })["cfg:preset:m:p:reasoning_effort"].disabled, true);

	// A stored value that the model does not accept stays visible. The user can remove it.
	const stale = rowsOf({ ...base, fields: { ...fields, reasoning_effort: "xhigh" }, effortChoices: ["low"], hasToggle: true });
	assert.deepEqual(stale["cfg:preset:m:p:reasoning_effort"].choices, ["", "low", "xhigh"]);
});

test("the routing panel names the preset kinds of the model", () => {
	const levels = { off: "", minimal: "", low: "", medium: "", high: "", xhigh: "", max: "" };
	const base = { version: "0.0.0", sourceName: "local", modelId: "m", aliasSlug: "adaptive", aliasId: "m@adaptive", enabled: true, levels, choices: [], issues: [] };
	const valueOf = (input: Parameters<typeof buildRoutingSnapshot>[0]) =>
		buildRoutingSnapshot(input).snapshot.sections[1].rows.find((row) => row.key === "routing:m:conventional")?.value;
	assert.equal(valueOf(base), "off/low/medium/xhigh → 7 levels");
	assert.equal(valueOf({ ...base, conventionalKinds: ["off", "on"] }), "off/on → 7 levels");
});

test("the doctor report has the family data lines", () => {
	const lines = buildDiagnosticsLines([], describeFamilyRegistry(registry));
	const text = lines.join("\n");
	assert.match(text, /Model family data\n  Family data layer: bundled\n  Revision: \d+\n  Updated: \d{4}-\d{2}-\d{2}/);
	assert.match(text, /Families: 40/);
	assert.match(buildDiagnosticsLines([], ["Rejected qwen3.8.json: bad"]).join("\n"), /Rejected qwen3\.8\.json: bad/);
});

// ---------------------------------------------------------------------------
// Engine state and context limit (Ollama, LM Studio, llama-swap)
// ---------------------------------------------------------------------------

/** A llama-swap member whose engine does not run. The start of pi did not scan it. */
const standbySource: DiscoveredProvider = {
	name: "desk-ollama",
	baseUrl: "http://192.0.2.10/upstream/ollama",
	serverType: "Ollama",
	lastScanned: 1,
	lastScanSkipped: "engine-not-running",
	cachedModels: [
		{ id: "qwen3.8-27b:latest", [ENRICH_KEY]: { contextWindow: 32768, contextWindowFrom: "last-seen", maxContextWindow: 262144 } },
		{ id: "gemma4-e4b:latest", [ENRICH_KEY]: { contextWindow: 32768, contextWindowFrom: "other-model", maxContextWindow: 131072 } },
		{ id: "full:latest", [ENRICH_KEY]: { contextWindow: 8192, contextWindowFrom: "loaded", maxContextWindow: 8192 } },
	],
};

test("a source whose engine does not run is a state, not an error", () => {
	assert.equal(sourceAvailability(standbySource), "standby");
	assert.equal(summarizeSources([standbySource]).standbyCount, 1);
	assert.equal(summarizeSources([standbySource]).degradedCount, 0);
	assert.match(buildHomeSummary([standbySource]).join("\n"), /1 engine not running/);
	const status = formatDiscoveryStatus([standbySource], { storagePath: "/tmp/config", home: "/tmp/home" });
	assert.match(status, /desk-ollama: engine not running · Ollama · 3 models/);
	assert.match(status, /0 not scanned, 1 engine not running/);
	assert.equal(buildHomeItems([standbySource])[0].description?.startsWith("engine not running"), true);
	// A scan result removes the state.
	assert.equal(sourceAvailability({ ...standbySource, lastScanSkipped: undefined }), "ready");

	// llama-swap did not say which engine runs: a different state with its own words.
	const unknownSource: DiscoveredProvider = { ...standbySource, lastScanSkipped: "engine-state-unknown" };
	assert.equal(sourceAvailability(unknownSource), "unknown");
	assert.equal(summarizeSources([unknownSource]).unknownCount, 1);
	assert.match(buildHomeSummary([unknownSource]).join("\n"), /1 engine state unknown/);
	const unknownStatus = formatDiscoveryStatus([unknownSource], { storagePath: "/tmp/config", home: "/tmp/home" });
	assert.match(unknownStatus, /desk-ollama: engine state unknown · Ollama/);
	assert.match(unknownStatus, /0 not scanned, 1 engine state unknown/);
	assert.match(buildDiagnosticsLines([unknownSource]).join("\n"), /engine state unknown: llama-swap did not answer \/running, so no scan was made/);
	const panel = buildEndpointSnapshot({
		version: "0.0.0",
		source: { name: "desk-ollama", baseUrl: unknownSource.baseUrl, serverType: "Ollama", online: false, modelCount: 3, cachedCount: 3, hasApiKey: false, engineStateUnknown: true },
		models: [],
	});
	const panelText = [...(panel.snapshot.summaryLines ?? []), ...(panel.snapshot.detailLines ?? [])].join("\n");
	assert.match(panelText, /engine state unknown/);
	assert.match(panelText, /llama-swap did not answer \/running · Re-scan source starts the engine/);
	assert.doesNotMatch(panelText, /OFFLINE/);
});

test("the doctor report has one context line for each measured model, and the engine state", () => {
	const text = buildDiagnosticsLines([standbySource]).join("\n");
	assert.match(text, /engine not running: the cached catalogue is in use · `\/discover source rescan desk-ollama` starts the engine/);
	assert.match(
		text,
		/  qwen3\.8-27b:latest: engine context 32,768 \(last load\) of 262,144 maximum · raise it: OLLAMA_CONTEXT_LENGTH or Modelfile PARAMETER num_ctx/,
	);
	// The value of another model is an estimate, and a model at its maximum needs no engine-limit line.
	assert.doesNotMatch(text, /gemma4-e4b:latest:/);
	assert.doesNotMatch(text, /full:latest: engine context/);
	// full:latest has 8,192 effective context, which surfaces the coding-agent context warning.
	assert.match(text, /full:latest: Context 8,192 is tight for coding agents with tools \(recommended >= 32,768\)\./);
	assert.doesNotMatch(text, /latest error/);
});

test("the model panel shows the context line in the fixed frame", () => {
	const limited = panelModel(standbySource.cachedModels![0], "Ollama");
	const { built, lines, rows } = modelPanelText(limited);
	assert.equal(frameHeight(built.snapshot), MODEL_PANEL_ROWS);
	assert.match(lines, /⚠ engine context 32,768 \(last load\) of 262,144 maximum · raise it: OLLAMA_CONTEXT_LENGTH/);
	assert.equal(rows["model:qwen3.8-27b:latest:contextWindow"].value, "32,768 (server) · server 32,768");
	// A model with no limit keeps the usual line.
	const full = modelPanelText(panelModel(standbySource.cachedModels![2], "Ollama"));
	assert.equal(frameHeight(full.built.snapshot), MODEL_PANEL_ROWS);
	assert.doesNotMatch(full.lines, /engine context/);
});

test("the source panel says that a re-scan starts the engine of a llama-swap member", () => {
	const source = {
		name: "desk-ollama",
		baseUrl: standbySource.baseUrl,
		serverType: "Ollama",
		online: false,
		modelCount: 3,
		cachedCount: 3,
		hasApiKey: false,
		engineNotRunning: true,
	};
	const built = buildEndpointSnapshot({ version: "0.0.0", source, models: [] });
	const text = [...(built.snapshot.summaryLines ?? []), ...(built.snapshot.detailLines ?? [])].join("\n");
	assert.match(text, /engine not running/);
	assert.match(text, /engine not running: using cached catalogue · Re-scan source starts it/);
	assert.doesNotMatch(text, /OFFLINE|⚠/);
	const rescanOf = (snapshot: typeof built.snapshot) => snapshot.sections.flatMap((section) => section.rows).find((row) => row.key === "source:desk-ollama:rescan");
	// The engine does not run: the row needs two presses, like a destructive row.
	assert.equal(rescanNeedsConfirm(source), true);
	assert.equal(rescanOf(built.snapshot)?.value, 'arm… · start "ollama" · stops active engine');
	assert.equal(rescanOf(built.snapshot)?.valueStyle, "warning");
	const armedBuilt = buildEndpointSnapshot({ version: "0.0.0", source, models: [], armed: ["source:desk-ollama:rescan"] });
	assert.equal(rescanOf(armedBuilt.snapshot)?.value, '⚠ press again · start "ollama" · stops active engine');
	assert.equal(rescanOf(armedBuilt.snapshot)?.valueStyle, "error");
	assert.equal(frameHeight(armedBuilt.snapshot), ENDPOINT_PANEL_ROWS);
	assert.equal(rescanConfirmMessage(source), 'Press enter again to start the engine "ollama" of "desk-ollama" — the engine that runs now stops.');
	// The engine state is not known: also two presses.
	assert.equal(rescanNeedsConfirm({ ...source, engineNotRunning: false, engineStateUnknown: true }), true);
	// The engine runs: one press, and the text says what the scan does.
	const running = { ...source, online: true, engineNotRunning: false };
	assert.equal(rescanNeedsConfirm(running), false);
	assert.equal(rescanOf(buildEndpointSnapshot({ version: "0.0.0", source: running, models: [] }).snapshot)?.value, '↻ starts "ollama" · stops active engine');
	// A usual source never needs two presses, also when it is offline.
	assert.equal(rescanNeedsConfirm({ ...source, baseUrl: "http://host:8080" }), false);
	assert.equal(frameHeight(built.snapshot), frameHeight(buildEndpointSnapshot({ version: "0.0.0", source: { ...source, baseUrl: "http://host:8080", engineNotRunning: false }, models: [] }).snapshot));
	// A usual source keeps the usual text.
	const usual = buildEndpointSnapshot({ version: "0.0.0", source: { ...source, baseUrl: "http://host:8080", engineNotRunning: false }, models: [] });
	const usualRescan = usual.snapshot.sections.flatMap((section) => section.rows).find((row) => row.key === "source:desk-ollama:rescan");
	assert.equal(usualRescan?.value, "↻ refetch + re-register");
});

test("every panel strictly fits its 23-row fixed frame, including routing, source settings, and 10-model source pages", () => {
	const models = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, flags: "", summary: "ctx 128,000", presetCount: 0 }));
	const source = { name: "desk", baseUrl: "http://192.0.2.10", serverType: "Basalt", online: false, modelCount: 12, cachedCount: 12, hasApiKey: true };

	// Source panel: 10 rows per page (9 models + page:next on page 0).
	const ep = buildEndpointSnapshot({ version: "0.0.0", source, models, page: 0 });
	assert.equal(frameHeight(ep.snapshot), ENDPOINT_PANEL_ROWS);
	assert.equal(ep.snapshot.sections[0].rows.length, 10);
	assert.equal(ep.pages, 2);

	// Source settings subpanel: exact 23 rows + Clear API key turns "error" when armed (Bug #13).
	const settingsIdle = buildSourceSettingsSnapshot({ version: "0.0.0", source });
	assert.equal(frameHeight(settingsIdle.snapshot), SOURCE_SETTINGS_PANEL_ROWS);
	const clearIdle = settingsIdle.snapshot.sections[0].rows.find((r) => r.key === "cfg:source:desk:apiKey:clear");
	assert.equal(clearIdle?.valueStyle, "warning");
	const settingsArmed = buildSourceSettingsSnapshot({ version: "0.0.0", source, armed: ["cfg:source:desk:apiKey:clear"] });
	const clearArmed = settingsArmed.snapshot.sections[0].rows.find((r) => r.key === "cfg:source:desk:apiKey:clear");
	assert.equal(clearArmed?.valueStyle, "error");

	// Routing editor: all 7 Pi levels fit in exact 23 rows (Bug #2).
	const levels = { off: "a", minimal: "a", low: "a", medium: "a", high: "a", xhigh: "a", max: "a" };
	const routing = buildRoutingSnapshot({
		version: "0.0.0",
		sourceName: "desk",
		modelId: "qwen4-35b",
		aliasSlug: "adaptive",
		aliasId: "qwen4-35b@adaptive",
		enabled: true,
		levels,
		choices: ["a"],
		issues: [],
	});
	assert.equal(frameHeight(routing.snapshot), ROUTING_PANEL_ROWS);

	// Preset editor: exact 23 rows, stable handle on rename (Bug #4), engine-aware labels (Bug #7).
	const fields = Object.fromEntries(PRESET_FIELD_ORDER.map((f) => [f, ""])) as Record<(typeof PRESET_FIELD_ORDER)[number], string>;
	const basaltPreset = buildPresetSnapshot({
		version: "0.0.0",
		sourceName: "desk",
		modelId: "qwen4-35b",
		handle: "orig",
		slug: "renamed",
		fields,
		aliasId: "qwen4-35b@renamed",
		exposeAsModel: true,
		issues: [],
		isNew: false,
		serverType: "Basalt",
		page: 0,
	});
	assert.equal(frameHeight(basaltPreset.snapshot), PRESET_PANEL_ROWS);
	assert.equal(basaltPreset.pages, 2);
	const basaltRows = [0, 1].flatMap((page) =>
		buildPresetSnapshot({
			version: "0.0.0",
			sourceName: "desk",
			modelId: "qwen4-35b",
			handle: "orig",
			slug: "renamed",
			fields,
			aliasId: "qwen4-35b@renamed",
			exposeAsModel: true,
			issues: [],
			isNew: false,
			serverType: "Basalt",
			page,
		}).snapshot.sections[0].rows,
	);
	assert.equal(basaltRows.find((r) => r.key === "cfg:preset:qwen4-35b:orig:preserve_thinking")?.label, "preserve_reasoning");
	assert.equal(basaltRows.find((r) => r.key === "cfg:preset:qwen4-35b:orig:repetition_penalty")?.label, "repetition_penalty");

	// llama.cpp shows repeat_penalty; Ollama disables unsupported OpenAI-layer sampling fields.
	const llamaRows = [0, 1].flatMap((page) =>
		buildPresetSnapshot({
			version: "0.0.0",
			sourceName: "desk",
			modelId: "m",
			handle: "p",
			fields,
			aliasId: "m@p",
			exposeAsModel: true,
			issues: [],
			isNew: false,
			serverType: "llama.cpp",
			supportsPreserve: false,
			page,
		}).snapshot.sections[0].rows,
	);
	assert.equal(llamaRows.find((r) => r.key === "cfg:preset:m:p:repetition_penalty")?.label, "repeat_penalty");
	assert.equal(llamaRows.find((r) => r.key === "cfg:preset:m:p:preserve_thinking")?.disabled, true);

	const ollamaRows = [0, 1].flatMap((page) =>
		buildPresetSnapshot({
			version: "0.0.0",
			sourceName: "desk",
			modelId: "qwen3.8-27b:latest",
			handle: "p",
			fields,
			aliasId: "qwen3.8-27b:latest@p",
			exposeAsModel: true,
			issues: [],
			isNew: false,
			serverType: "Ollama",
			page,
		}).snapshot.sections[0].rows,
	);
	assert.equal(ollamaRows.find((r) => r.key === "cfg:preset:qwen3.8-27b:latest:p:top_k")?.disabled, true);
	assert.match(ollamaRows.find((r) => r.key === "cfg:preset:qwen3.8-27b:latest:p:min_p")?.value ?? "", /not sent on Ollama/);
});

// ---------------------------------------------------------------------------
// Cache health, live telemetry & adapter diagnostics in /discover doctor
// ---------------------------------------------------------------------------

test("doctor diagnostics renders adapter policy notes, live telemetry, passive cache health warnings, and token-0 note without leaking secrets", () => {
	const testProviders: DiscoveredProvider[] = [
		{
			name: "mac-m3",
			baseUrl: "http://192.0.2.152:8123",
			serverType: "oMLX",
			apiKey: "super-secret-omlx-key",
			lastScanned: 1,
			cachedModels: [
				{
					id: "Qwen4-35B-A3B",
					[ENRICH_KEY]: { cache: { externalEngine: "splash", pinned: true } },
				},
				{
					id: "Qwen3.8-27B",
					[ENRICH_KEY]: { cache: { externalEngine: null, pinned: false } },
				},
			],
		},
		{
			name: "desk-basalt",
			baseUrl: "http://192.0.2.222:8084",
			serverType: "Basalt",
			lastScanned: 1,
			cachedModels: [
				{
					id: "qwen4-35b",
					[ENRICH_KEY]: {
						cache: { kvFormat: "int8", totalSlots: 1, engineVersion: "0.8.0" },
					},
				},
			],
		},
		{
			name: "desk-llama",
			baseUrl: "http://192.0.2.222:8081",
			serverType: "llama.cpp",
			lastScanned: 1,
			cachedModels: [
				{
					id: "gemma4-26b",
					[ENRICH_KEY]: {
						cache: {
							routerMode: true,
							parallel: 1,
							cacheRam: 0,
							sleepIdleSeconds: 300,
						},
					},
				},
			],
		},
		{
			name: "desk-ollama",
			baseUrl: "http://192.0.2.222/upstream/ollama",
			serverType: "Ollama",
			lastScanned: 1,
			cachedModels: [
				{
					id: "llama3.2:8b",
					[ENRICH_KEY]: {
						cache: {
							sizeBytes: 10 * 1024 ** 3,
							sizeVramBytes: 6 * 1024 ** 3,
							expiresAt: "2026-12-18T18:00:00Z",
						},
					},
				},
			],
		},
		{
			name: "desk-lmstudio",
			baseUrl: "http://192.0.2.222/upstream/lmstudio",
			serverType: "LM Studio",
			lastScanned: 1,
			cachedModels: [
				{
					id: "plain-chat",
					[ENRICH_KEY]: {
						cache: {
							kvOffloadToGpu: false,
							flashAttention: false,
							parallel: 1,
							remainingTtlSeconds: 3600,
							loadedEngine: "llama.cpp",
						},
					},
				},
			],
		},
	];

	const text = buildDiagnosticsLines(testProviders, [], {
		adapterNotesByProvider: {
			"mac-m3": "mid-convo system preserved (key=super-secret-omlx-key)",
			"desk-basalt": "session affinity via x-session-id (openrouter format)",
		},
		telemetryByProvider: {
			"mac-m3": {
				engine: "oMLX",
				cacheEfficiency: 96.7,
				cachedTokens: 118_100_000,
				promptTokens: 122_100_000,
				avgPrefillTps: 764.9,
			},
			"desk-basalt": {
				engine: "Basalt",
				elasticKvCeiling: 1_000_000,
				serving: 1,
				preemptions: 2,
				lastCacheN: 12_400,
			},
			"desk-llama": {
				engine: "llama.cpp",
				slotCount: 2,
				busySlots: 0,
				cachedTokens: 18_432,
			},
		},
	}).join("\n");

	// Secret redaction
	assert.doesNotMatch(text, /super-secret-omlx-key/);
	assert.match(text, /adapter: mid-convo system preserved \(key=\[redacted\]\)/);
	assert.match(text, /adapter: session affinity via x-session-id/);

	// Live telemetry formatting
	assert.match(text, /live cache: cache efficiency 96\.7% · 118\.1M\/122\.1M cached tok · avg prefill 765 t\/s/);
	assert.match(text, /live cache: elastic KV ceiling 1,000,000 · serving 1 · preemptions 2 · last cache_n 12,400/);
	assert.match(text, /live cache: slots 0\/2 busy · cached 18,432 tok/);

	// oMLX Splash vs native MLX
	assert.match(text, /Qwen4-35B-A3B: cache · Splash disk cache \(ignores X-oMLX-Cache\) · pinned/);
	assert.match(text, /Qwen3\.8-27B: cache · native MLX cache/);

	// Basalt warnings (totalSlots=1 and < 0.9.0)
	assert.match(text, /qwen4-35b: cache warning · total_slots=1 \(parallel subagents thrash KV\) · Basalt 0\.8\.0 < 0\.9\.0 \(respell >131K \/ post-tool-call fix in 0\.9\.0\) · KV int8/);

	// llama.cpp warnings (parallel=1, cacheRam=0, sleepIdleSeconds>0, routerMode without cacheDisk)
	assert.match(text, /gemma4-26b: cache warning · parallel=1 .* · cache-ram=0 .* · sleep-idle-seconds=300 .* · router mode without --cache-disk/);

	// Ollama CPU spill + expiresAt + KV quant tip
	assert.match(text, /llama3\.2:8b: cache warning · CPU spill \(60% VRAM, 6\.0 GiB\/10\.0 GiB\) · expires 2026-12-18T18:00:00Z · tip: OLLAMA_FLASH_ATTENTION=1 \+ OLLAMA_KV_CACHE_TYPE=q8_0/);

	// LM Studio warnings + remainingTtlSeconds
	assert.match(text, /plain-chat: cache warning · offload_kv_cache_to_gpu=false .* · flash_attention=false · parallel=1 .* · TTL 60m \(3600s\) · engine llama\.cpp/);

	// Token-0 effort-injecting family general note (emitted once)
	assert.match(text, /Cache note: switching thinking level mid-session invalidates prefix KV on Qwen 4, Qwen 3\.8, Gemma 4 .* sampling-only changes keep 100% cache hit/);
	assert.equal((text.match(/Cache note:/g) ?? []).length, 1);
});

test("doctor diagnostics suppresses false warnings for healthy cache configs and omits token-0 note when no adaptive token-0 model is visible", () => {
	const healthyProviders: DiscoveredProvider[] = [
		{
			name: "basalt-v9",
			baseUrl: "http://192.0.2.222:8084",
			serverType: "Basalt",
			lastScanned: 1,
			cachedModels: [
				{
					id: "plain-chat",
					[ENRICH_KEY]: {
						cache: { kvFormat: "int8", totalSlots: 2, engineVersion: "0.10.0" },
					},
				},
			],
		},
		{
			name: "llama-healthy",
			baseUrl: "http://192.0.2.222:8081",
			serverType: "llama.cpp",
			lastScanned: 1,
			cachedModels: [
				{
					id: "llama3-70b",
					[ENRICH_KEY]: {
						cache: {
							routerMode: true,
							parallel: 3,
							cacheRam: 32768,
							cacheDisk: "/nvme/cache",
							sleepIdleSeconds: -1,
						},
					},
				},
			],
		},
		{
			name: "ollama-full-vram",
			baseUrl: "http://192.0.2.222/upstream/ollama",
			serverType: "Ollama",
			lastScanned: 1,
			cachedModels: [
				{
					id: "inkling-2-mini:latest",
					[ENRICH_KEY]: {
						// Ollama reports no thinking capability -> not adaptive, so no token-0 note!
						hasThinkingReport: true,
						thinkingDefault: null,
						preserveThinkingDefault: null,
						reasoningEfforts: null,
						cache: {
							sizeBytes: 10 * 1024 ** 3,
							sizeVramBytes: 10 * 1024 ** 3,
							expiresAt: "2026-12-18T19:00:00Z",
						},
					},
				},
			],
		},
		{
			name: "lms-healthy",
			baseUrl: "http://192.0.2.222/upstream/lmstudio",
			serverType: "LM Studio",
			lastScanned: 1,
			cachedModels: [
				{
					id: "plain-lms",
					[ENRICH_KEY]: {
						cache: {
							kvOffloadToGpu: true,
							flashAttention: true,
							parallel: 4,
							contextCheckpoints: 32,
							remainingTtlSeconds: 1800,
						},
					},
				},
			],
		},
	];

	const text = buildDiagnosticsLines(healthyProviders).join("\n");
	assert.doesNotMatch(text, /cache warning/);
	assert.doesNotMatch(text, /CPU spill/);
	assert.doesNotMatch(text, /Cache note:/);
	assert.match(text, /plain-chat: cache · KV int8 · 2 slots · Basalt 0\.10\.0/);
	assert.match(text, /llama3-70b: cache · parallel 3 · cache-ram 32768 MiB · cache-disk \/nvme\/cache/);
	assert.match(text, /inkling-2-mini:latest: cache · expires 2026-12-18T19:00:00Z · tip: OLLAMA_FLASH_ATTENTION=1 \+ OLLAMA_KV_CACHE_TYPE=q8_0/);
	assert.match(text, /plain-lms: cache · parallel 4 · TTL 30m \(1800s\) · 32 checkpoints/);
});

test("doctor diagnostics emits token-0 cache note for Muse Glimmer 1.5 and Mistral 5 (NemoChonk), but not Nemotron-Labs Cascade 3", () => {
	const token0Providers: DiscoveredProvider[] = [
		{
			name: "desk-llama",
			baseUrl: "http://192.0.2.222:8081",
			serverType: "llama.cpp",
			lastScanned: 1,
			cachedModels: [
				{ id: "Muse-Glimmer-1.5-30B" },
				{ id: "NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp" },
				{ id: "nvidia/Nemotron-Labs-Cascade-3-30B-A3B" },
			],
		},
	];
	const text = buildDiagnosticsLines(token0Providers).join("\n");
	assert.match(
		text,
		/Cache note: switching thinking level mid-session invalidates prefix KV on Muse Glimmer 1\.5, Mistral 5 \(NemoChonk\) \(effort injected at token 0\); sampling-only changes keep 100% cache hit\./,
	);
	assert.doesNotMatch(text, /invalidates prefix KV on.*Nemotron-Labs Cascade 3/);

	const cascadeOnly: DiscoveredProvider[] = [
		{
			name: "desk-cascade",
			baseUrl: "http://192.0.2.222:8081",
			serverType: "llama.cpp",
			lastScanned: 1,
			cachedModels: [{ id: "nvidia/Nemotron-Labs-Cascade-3-30B-A3B" }],
		},
	];
	assert.doesNotMatch(buildDiagnosticsLines(cascadeOnly).join("\n"), /Cache note:/);
});

test("doctor diagnostics renders Splash live telemetry, warnings, and passive model cache metadata", () => {
	const splashProviders: DiscoveredProvider[] = [
		{
			name: "splash-healthy",
			baseUrl: "http://127.0.0.1:8000",
			serverType: "Splash",
			lastScanned: 1,
			cachedModels: [
				{
					id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
					[ENRICH_KEY]: {
						cache: {
							splashLaterSystem: "patched",
							splashLaterTools: "in_place",
							splashWeightsReleased: true,
							splashPrepCapacity: 4,
							splashGpuSharePercent: 80,
							splashDiskUsedBytes: 4.5 * 1024 ** 3,
							splashDiskCapacityBytes: 32 * 1024 ** 3,
						},
					},
				},
			],
		},
		{
			name: "splash-warn",
			baseUrl: "http://127.0.0.1:8001",
			serverType: "Splash",
			lastScanned: 1,
			cachedModels: [
				{
					id: "custom-model",
					[ENRICH_KEY]: {
						cache: {
							splashLaterSystem: "unsupported",
							splashPrepCapacity: 2,
							splashGpuSharePercent: 100,
						},
					},
				},
			],
		},
	];

	const text = buildDiagnosticsLines(splashProviders, [], {
		adapterNotesByProvider: {
			"splash-healthy": "mid-convo system preserved · cloud cache keys off",
			"splash-warn": "cloud cache keys off",
		},
		telemetryByProvider: {
			"splash-healthy": {
				engine: "Splash",
				cacheEfficiency: 88.5,
				cachedTokens: 14_200,
				promptTokens: 16_000,
				diskCachedTokens: 3_100,
				avgPrefillTps: 720.4,
				avgDecodeTps: 84.2,
				draftAcceptanceRate: 0.764,
				diskUsedBytes: 4.5 * 1024 ** 3,
				diskCapacityBytes: 32 * 1024 ** 3,
				diskWritesGated: "no",
				memoryPressure: "normal",
				thermalState: "nominal",
			},
			"splash-warn": {
				engine: "Splash",
				cacheEfficiency: 50,
				diskWritesGated: "daily_cap",
				memoryPressure: "warn",
				thermalState: "serious",
			},
		},
	}).join("\n");

	assert.match(text, /adapter: mid-convo system preserved · cloud cache keys off/);
	assert.match(
		text,
		/live cache: hit rate 88\.5% · 14\.2K\/16\.0K reused tok \(3\.1K disk\) · prefill 720 t\/s · decode 84 t\/s · draft accept 76\.4% · SSD 4\.5 GiB\/32\.0 GiB/,
	);
	assert.doesNotMatch(text, /warning: disk writes gated \(no\)/);
	assert.match(
		text,
		/unsloth\/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL: cache · later_system patched · later_tools in_place · weights released \(idle\) · prep slots 4 · GPU share 80% · SSD 4\.5 GiB\/32\.0 GiB/,
	);

	// Warnings on splash-warn
	assert.match(
		text,
		/live cache: hit rate 50% · warning: disk writes gated \(daily_cap\) · warning: memory pressure warn · warning: thermal serious/,
	);
	assert.match(
		text,
		/custom-model: cache warning · later_system unsupported \(mid-convo system messages rejected\) · prep slots 2/,
	);
	assert.doesNotMatch(text, /GPU share 100%/);
});

test("doctor diagnostics renders vLLM/SGLang live telemetry, SGLang disable_radix_cache warning, and agentContextWarning", () => {
	const vllmSglangProviders: DiscoveredProvider[] = [
		{
			name: "gpu-vllm",
			baseUrl: "http://192.0.2.20:8000",
			serverType: "vLLM",
			lastScanned: 1,
			cachedModels: [
				{
					id: "small-coder",
					owned_by: "vllm",
					max_model_len: 8192,
					[ENRICH_KEY]: {
						serverType: "vLLM",
						cache: { engineVersion: "0.11.0" },
					},
				},
				{
					id: "embed-bge-large",
					owned_by: "vllm",
					max_model_len: 4096,
				},
			],
		},
		{
			name: "gpu-sglang",
			baseUrl: "http://192.0.2.21:30000",
			serverType: "SGLang",
			lastScanned: 1,
			cachedModels: [
				{
					id: "Qwen/Qwen3-32B",
					owned_by: "sglang",
					[ENRICH_KEY]: {
						serverType: "SGLang",
						contextWindow: 65536,
						cache: {
							engineVersion: "0.4.6",
							sglangRadixCacheDisabled: true,
							sglangMaxTotalTokens: 262144,
						},
					},
				},
			],
		},
		{
			name: "gpu-sglang-healthy",
			baseUrl: "http://192.0.2.22:30000",
			serverType: "SGLang",
			lastScanned: 1,
			cachedModels: [
				{
					id: "plain-sglang",
					owned_by: "sglang",
					[ENRICH_KEY]: {
						serverType: "SGLang",
						contextWindow: 32768,
						cache: {
							engineVersion: "0.4.6",
							sglangMaxTotalTokens: 131072,
						},
					},
				},
			],
		},
	];

	const text = buildDiagnosticsLines(vllmSglangProviders, [], {
		telemetryByProvider: {
			"gpu-vllm": {
				engine: "vLLM",
				cacheHitPct: 82.5,
				kvUsagePct: 41.2,
				runningRequests: 2,
			},
			"gpu-sglang": {
				engine: "SGLang",
				member: "sglang-main",
				cacheHitPct: 0,
				kvUsagePct: 28.4,
				runningRequests: 1,
			},
		},
	}).join("\n");

	assert.match(text, /live cache: prefix cache hit 82\.5% · KV cache usage 41\.2% · running 2/);
	assert.match(text, /small-coder: cache · vLLM 0\.11\.0/);
	assert.match(text, /small-coder: Context 8,192 is tight for coding agents with tools \(recommended >= 32,768\)\./);
	// Hidden embedding model with 4096 context does NOT trigger agentContextWarning
	assert.doesNotMatch(text, /embed-bge-large:/);

	assert.match(text, /live cache \(sglang-main\): prefix cache hit 0% · KV cache usage 28\.4% · running 1/);
	assert.match(
		text,
		/Qwen\/Qwen3-32B: cache warning · disable_radix_cache=true \(RadixAttention prefix caching disabled\) · SGLang 0\.4\.6 · KV pool 262,144 tok/,
	);
	assert.match(text, /plain-sglang: cache · SGLang 0\.4\.6 · KV pool 131,072 tok/);
	assert.doesNotMatch(text, /plain-sglang: Context/);
});

test("model panel includes Test for agents with idle llama-swap arming and agentContextWarning in 23 rows", () => {
	const smallRaw = { id: "small-coder", max_model_len: 8192 };
	const resolved = resolveModel({}, extractModelConfig(smallRaw), registry, "vLLM");
	const model: ModelPanelModel = {
		...panelModel(smallRaw, "vLLM"),
		agentContextWarning: agentContextWarning(resolved),
	};
	const idleSwapSource = {
		name: "desk-ollama",
		baseUrl: "http://192.0.2.10/upstream/ollama",
		serverType: "Ollama",
		online: false,
		modelCount: 1,
		cachedCount: 1,
		hasApiKey: false,
		engineNotRunning: true,
	};
	const built = buildModelSnapshot({ version: "0.0.0", sourceName: "desk-ollama", source: idleSwapSource, model });
	assert.equal(frameHeight(built.snapshot), MODEL_PANEL_ROWS);
	const testRow = built.snapshot.sections.flatMap((s) => s.rows).find((r) => r.key === "model:small-coder:test");
	assert.equal(testRow?.label, "Test for agents");
	assert.equal(testRow?.value, 'arm… · start "ollama" · stops active engine');
	assert.equal(testRow?.valueStyle, "warning");
	assert.match(built.snapshot.detailLines?.join("\n") ?? "", /⚠ Context 8,192 is tight for coding agents/);

	const armed = buildModelSnapshot({
		version: "0.0.0",
		sourceName: "desk-ollama",
		source: idleSwapSource,
		model,
		armed: ["model:small-coder:test"],
	});
	assert.equal(frameHeight(armed.snapshot), MODEL_PANEL_ROWS);
	const armedRow = armed.snapshot.sections.flatMap((s) => s.rows).find((r) => r.key === "model:small-coder:test");
	assert.equal(armedRow?.value, '⚠ press again · start "ollama" · stops active engine');
	assert.equal(armedRow?.valueStyle, "error");
	assert.match(modelTestConfirmMessage(idleSwapSource, "small-coder"), /starts the engine "ollama"/);
});

test("presets panel includes Create from recipe and buildPresetRecipesSnapshot fits exact 23 rows", () => {
	const presets = buildPresetsSnapshot({
		version: "0.0.0",
		sourceName: "local",
		modelId: "Qwen3.8-27B",
		presets: [],
		routingSummary: "not configured",
	});
	assert.equal(frameHeight(presets.snapshot), PRESETS_PANEL_ROWS);
	assert.ok(presets.snapshot.sections[1].rows.some((row) => row.key === "preset:Qwen3.8-27B:recipe"));

	const recipes = buildPresetRecipesSnapshot({
		version: "0.0.0",
		sourceName: "local",
		modelId: "Qwen3.8-27B",
	});
	assert.equal(frameHeight(recipes.snapshot), PRESET_RECIPES_PANEL_ROWS);
	const labels = recipes.snapshot.sections[0].rows.map((r) => r.label);
	assert.deepEqual(labels, ["Strict JSON / Deterministic", "Fast Subagent", "Deep Coding / Architect"]);
	assert.equal(recipes.snapshot.sections[1].rows[0]?.label, "Back to presets");
});

test("isToken0EffortFamily matches all verified token-0 families and excludes suffix-only/non-reasoning families", () => {
	const token0 = [
		"qwen3.8",
		"qwen4",
		"gemma4",
		"muse-glimmer-1.5",
		"mistral5-nemochonk",
		"inkling",
		"inkling2-small",
		"inkling2-mini",
		"deepseek-v4.1",
		"deepseek-v4",
		"glm-5.3",
		"glm-5.2",
		"gpt-oss",
		"minimax-m3.1",
		"minimax-m3",
		"kimi-k3",
		"mistral-small-4",
	];
	for (const id of token0) {
		assert.equal(isToken0EffortFamily(id), true, `expected token-0 family: ${id}`);
	}
	const notToken0 = [
		"k2-horizon",
		"nemotron-cascade-3",
		"deepseek-v3.2",
		"deepseek-v3.1",
		"deepseek-r1",
		"glm-5",
		"glm-4.7",
		"glm-4.6",
		"minimax-m2",
		"kimi-k2.7-code",
		"kimi-k2.6",
		"kimi-k2.5",
		"kimi-k2-thinking",
		"kimi-k2",
		"devstral",
	];
	for (const id of notToken0) {
		assert.equal(isToken0EffortFamily(id), false, `expected non-token-0 family: ${id}`);
	}
});
