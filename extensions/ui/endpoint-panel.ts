/**
 * ui/endpoint-panel.ts — panel-native snapshots for the clean 3-level drill-down:
 *
 *   Home → Source (models list, instant from cache)
 *            ├─ Source settings (rename, API key, fallbacks, remove)
 *            └─ Model (adaptive defaults + per-model settings)
 *                 └─ Custom presets & aliases (optional customization)
 *                      ├─ Preset editor (engine-aware fields, stable handle)
 *                      └─ Adaptive alias routing (7 Pi levels, exact 23 rows)
 *
 * Pure builders only: no storage reads, no network, no `index.ts` imports.
 * Every screen strictly satisfies `frameHeight(snapshot) === 23`.
 */

import { formatAge } from "./home.ts";
import { KNOWN_REASONING_EFFORTS, PRESET_RECIPES, type PresetRecipe, type PresetRecipeId } from "../profiles.ts";
import {
	BACK_KEY,
	pageRows,
	padToFrame,
	type PanelRow,
	type PanelShortcut,
	type PanelSnapshot,
	type PanelValueStyle,
	type RowPage,
} from "@maheidem/pi-panel-kit";
import { upstreamMember } from "../providers.ts";

/** Fixed frame height — source models screen. */
export const ENDPOINT_PANEL_ROWS = 23;
/** Fixed frame height — source settings subpanel. */
export const SOURCE_SETTINGS_PANEL_ROWS = 23;
/** Fixed frame height — model detail. */
export const MODEL_PANEL_ROWS = 23;
/** Fixed frame height — custom presets & aliases list. */
export const PRESETS_PANEL_ROWS = 23;
/** Fixed frame height — 1-click preset recipe picker. */
export const PRESET_RECIPES_PANEL_ROWS = 23;
/** Fixed frame height — preset editor. */
export const PRESET_PANEL_ROWS = 23;
/** Fixed frame height — adaptive alias routing editor. */
export const ROUTING_PANEL_ROWS = 23;

/** A rendered snapshot plus the window facts the host needs to page it. */
export interface BuiltPanel {
	snapshot: PanelSnapshot;
	/** 0-based page currently rendered. */
	page: number;
	/** Total pages (1 when the whole list fits). */
	pages: number;
}

/** `null` is "the server never said" — rendered `?`, never guessed. */
function num(value: number | null | undefined): string {
	if (value === null || value === undefined || !Number.isFinite(value)) return "?";
	return value.toLocaleString("en-US");
}

/** Arm-then-confirm wording: the second press must name the object it destroys. */
export function armCell(key: string, object: string, armed: readonly string[]): { value: string; valueStyle: PanelValueStyle } {
	return armed.includes(key)
		? { value: `⚠ press again · ${object}`, valueStyle: "error" }
		: { value: `arm… · ${object}`, valueStyle: "warning" };
}

/** Rows the host must arm before the second press is allowed to write. */
export const DESTRUCTIVE_SUFFIXES = [":remove", ":clear"] as const;

/** True when a key destroys stored state and therefore needs two presses. */
export function isDestructiveKey(key: string): boolean {
	return DESTRUCTIVE_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

// ---------------------------------------------------------------------------
// source panel (models-first, instant from cache) + source settings subpanel
// ---------------------------------------------------------------------------

/** Flattened source header. The host reads storage; this module derives rows. */
export interface EndpointPanelSource {
	name: string;
	baseUrl: string;
	serverType: string;
	online: boolean;
	/** Models offered right now (live when freshly scanned, cached otherwise). */
	modelCount: number;
	/** Models retained from the last known-good scan. */
	cachedCount: number;
	hasApiKey: boolean;
	lastScanned?: number;
	/** Already redacted by the host — this module never receives a credential. */
	lastScanError?: string;
	defaultContextWindow?: number | null;
	defaultMaxTokens?: number | null;
	/** The source is a llama-swap member that does not run. The scan did not run, and that is not an error. */
	engineNotRunning?: boolean;
	/** llama-swap did not say which member runs. The scan did not run. */
	engineStateUnknown?: boolean;
}

/** One catalogue entry as the source panel shows it. */
export interface EndpointPanelModel {
	id: string;
	flags: string;
	summary: string;
	presetCount: number;
	/** The model kind of a hidden model, for example "embedding". Not set = the model is registered. */
	hiddenKind?: string;
}

/** Registered models first, then hidden models. The order in each group does not change. */
export function orderHiddenLast<T extends { hiddenKind?: string }>(models: readonly T[]): T[] {
	return [...models.filter((model) => !model.hiddenKind), ...models.filter((model) => model.hiddenKind)];
}

/** The tag of a hidden model, for example ` · hidden (embedding)`. */
export function hiddenTag(model: { hiddenKind?: string }): string {
	return model.hiddenKind ? ` · hidden (${model.hiddenKind})` : "";
}

export interface EndpointPanelInput {
	version: string;
	source: EndpointPanelSource;
	models: readonly EndpointPanelModel[];
	page?: number;
	armed?: readonly string[];
}

/**
 * True when the row "Re-scan source" needs two presses in the TUI. That is a
 * llama-swap member whose engine does not run, or whose state is not known:
 * the scan starts that engine and stops the engine that runs.
 */
export function rescanNeedsConfirm(source: EndpointPanelSource): boolean {
	if (source.online || upstreamMember(source.baseUrl) === null) return false;
	return Boolean(source.engineNotRunning || source.engineStateUnknown);
}

/** The text of the first press on a "Re-scan source" row that needs two presses. */
export function rescanConfirmMessage(source: EndpointPanelSource): string {
	const member = upstreamMember(source.baseUrl)?.member ?? source.name;
	return `Press enter again to start the engine "${member}" of "${source.name}" — the engine that runs now stops.`;
}

/** The text of the first press on a "Test for agents" row when the llama-swap member is not running. */
export function modelTestConfirmMessage(source: EndpointPanelSource, modelId: string): string {
	const member = upstreamMember(source.baseUrl)?.member ?? source.name;
	return `Press enter again to test "${modelId}" — starts the engine "${member}" of "${source.name}" and stops the active engine.`;
}

function sourceStatusBadge(s: EndpointPanelSource): string {
	if (s.online) return "live";
	if (s.engineNotRunning) return "engine not running";
	if (s.engineStateUnknown) return "engine state unknown";
	if (s.lastScanError) return s.cachedCount ? "cached (last scan failed)" : "offline";
	if (s.lastScanned) return "cached";
	return "not scanned";
}

/** Source models screen: up to 10 models per page + 3 compact actions. */
export function buildEndpointSnapshot(input: EndpointPanelInput): BuiltPanel {
	const armed = input.armed ?? [];
	const s = input.source;
	const rescanKey = `source:${s.name}:rescan`;
	const settingsKey = `source:${s.name}:settings`;
	const upstream = upstreamMember(s.baseUrl);
	const rescanRow: PanelRow = !upstream
		? { key: rescanKey, label: "Re-scan source", value: "↻ refetch + re-register", kind: "action" }
		: rescanNeedsConfirm(s)
			? {
					key: rescanKey,
					label: "Re-scan source",
					...armCell(rescanKey, `start "${upstream.member}" · stops active engine`, armed),
					kind: "action",
				}
			: {
					key: rescanKey,
					label: "Re-scan source",
					value: `↻ starts "${upstream.member}" · stops active engine`,
					valueStyle: "warning",
					kind: "action",
				};

	const actions: PanelRow[] = [
		rescanRow,
		{
			key: settingsKey,
			label: "Source settings…",
			value: `rename, ${s.hasApiKey ? "key ••••" : "API key"}, fallbacks, remove ›`,
			kind: "action",
		},
		{ key: BACK_KEY, label: "Back to Model Discovery", value: "esc", kind: "action", valueStyle: "muted" },
	];

	const hiddenCount = input.models.filter((m) => Boolean(m.hiddenKind)).length;
	const visibleCount = input.models.length - hiddenCount;
	const countSummary = hiddenCount > 0 ? `${visibleCount} chat, ${hiddenCount} hidden` : `${input.models.length} model(s)`;
	const summaryLines = [
		`v${input.version} · ${s.serverType} · ${sourceStatusBadge(s)} · scanned ${formatAge(s.lastScanned)}`,
		`${s.baseUrl} · ${countSummary} · ${s.hasApiKey ? "key ••••" : "anonymous"}`,
	];

	const detailLine = s.engineNotRunning
		? "engine not running: using cached catalogue · Re-scan source starts it"
		: s.engineStateUnknown
			? "⚠ llama-swap did not answer /running · Re-scan source starts the engine"
			: s.lastScanError
				? `⚠ ${s.lastScanError}`
				: "opened from cache · press r to refresh from server · enter opens a model";

	const shortcuts: PanelShortcut[] = [
		{ key: "r", label: "rescan", action: rescanKey },
		{ key: "s", label: "settings", action: settingsKey },
		{ key: "q", label: "back", action: BACK_KEY },
	];

	// 1 top + 2 summary + 2 section headers + 3 actions + 1 detail + 1 msg + 1 shortcuts + 1 nav + 1 bottom = 13 → 10 model rows.
	const chrome = 1 + summaryLines.length + 2 + actions.length + 1 + 1 + (shortcuts.length ? 1 : 0) + 1 + 1;
	const modelRows = orderHiddenLast(input.models).map(
		(model): PanelRow => ({
			key: `model:${model.id}`,
			label: `${model.id}${model.flags}${hiddenTag(model)}`,
			value: `${model.summary}${model.presetCount ? ` · ${model.presetCount} custom` : ""} ›`,
			kind: "action",
			valueStyle: model.hiddenKind ? "muted" : "text",
		}),
	);
	const window: RowPage = pageRows(modelRows, Math.max(1, ENDPOINT_PANEL_ROWS - chrome), input.page ?? 0);
	const pageNote = window.pages > 1 ? `page ${window.page + 1}/${window.pages} · ` : "";
	return {
		snapshot: padToFrame(
			{
				title: `Source: ${s.name}`,
				summaryLines,
				sections: [
					{ title: `Models (${input.models.length})`, rows: window.rows },
					{ title: "Actions", rows: actions },
				],
				detailLines: [detailLine],
				idleMessage: `${pageNote}enter opens a model · r rescan · s settings`,
				shortcuts,
			},
			ENDPOINT_PANEL_ROWS,
		),
		page: window.page,
		pages: window.pages,
	};
}

export interface SourceSettingsPanelInput {
	version: string;
	source: EndpointPanelSource;
	armed?: readonly string[];
}

/** Source administrative settings subpanel: rename, API key, fallbacks, remove. */
export function endpointActionRows(source: EndpointPanelSource, armed: readonly string[] = []): PanelRow[] {
	const clearKey = `cfg:source:${source.name}:apiKey:clear`;
	const removeKey = `source:${source.name}:remove`;
	return [
		{
			key: `cfg:source:${source.name}:name`,
			label: "Rename source",
			value: source.name,
			rawValue: source.name,
			kind: "input",
			inputHint: `New name for source "${source.name}" · Enter saves · Esc cancels`,
		},
		{
			key: `cfg:source:${source.name}:apiKey`,
			label: "API key",
			value: source.hasApiKey ? "•••• configured (replace)" : "enter a key (masked)",
			valueStyle: source.hasApiKey ? "success" : "muted",
			kind: "action",
		},
		source.hasApiKey
			? {
					key: clearKey,
					label: "Clear API key",
					...armCell(clearKey, `clear key on "${source.name}"`, armed),
					kind: "action",
				}
			: {
					key: clearKey,
					label: "Clear API key",
					value: "anonymous · nothing to clear",
					valueStyle: "muted",
					kind: "info",
					disabled: true,
				},
		{
			key: `cfg:source:${source.name}:defaultContextWindow`,
			label: "Fallback context window",
			value: source.defaultContextWindow == null ? "auto (family or 128,000)" : num(source.defaultContextWindow),
			rawValue: source.defaultContextWindow == null ? "" : String(source.defaultContextWindow),
			kind: "input",
			valueStyle: source.defaultContextWindow == null ? "muted" : "text",
			inputHint: `Fallback when server reports nothing · leave blank to use family/default · Esc cancels`,
		},
		{
			key: `cfg:source:${source.name}:defaultMaxTokens`,
			label: "Fallback max output",
			value: source.defaultMaxTokens == null ? "auto (16,384)" : num(source.defaultMaxTokens),
			rawValue: source.defaultMaxTokens == null ? "" : String(source.defaultMaxTokens),
			kind: "input",
			valueStyle: source.defaultMaxTokens == null ? "muted" : "text",
			inputHint: `Fallback when server reports nothing · leave blank for 16,384 · Esc cancels`,
		},
		{
			key: removeKey,
			label: "Remove source",
			...armCell(removeKey, `remove "${source.name}"`, armed),
			kind: "action",
		},
		{ key: BACK_KEY, label: `Back to ${source.name}`, value: "esc", kind: "action", valueStyle: "muted" },
	];
}

export function buildSourceSettingsSnapshot(input: SourceSettingsPanelInput): BuiltPanel {
	const armed = input.armed ?? [];
	const s = input.source;
	const rows = endpointActionRows(s, armed);
	const configRows = rows.slice(0, 5);
	const dangerRows = rows.slice(5);
	const shortcuts: PanelShortcut[] = [
		{ key: "a", label: "API key", action: `cfg:source:${s.name}:apiKey` },
		{ key: "q", label: "back", action: BACK_KEY },
	];
	return {
		snapshot: padToFrame(
			{
				title: `Settings: ${s.name}`,
				summaryLines: [
					`v${input.version} · ${s.serverType} · ${s.baseUrl}`,
					`authentication: ${s.hasApiKey ? "API key configured (never shown)" : "anonymous"} · scanned ${formatAge(s.lastScanned)}`,
				],
				sections: [
					{ title: "Configuration", rows: configRows },
					{ title: "Danger zone", rows: dangerRows },
				],
				detailLines: [
					"leave Fallback context/max blank to use automatic family and built-in defaults",
					"destructive actions need two presses · secrets are never shown",
				],
				idleMessage: `edits save and re-register "${s.name}" immediately`,
				shortcuts,
			},
			SOURCE_SETTINGS_PANEL_ROWS,
		),
		page: 0,
		pages: 1,
	};
}

// ---------------------------------------------------------------------------
// model panel
// ---------------------------------------------------------------------------

/** The thinking controls of a model, as the model panel shows them. */
export interface ModelPanelThinking {
	toggle: boolean;
	efforts: readonly string[];
	preserveThinking: boolean;
	source: string;
}

/**
 * One line for the thinking controls of a model. Examples:
 * `switch + efforts low, medium, xhigh · preserve · from server`,
 * `switch only · from family`, `efforts none…max · from server`, `none`.
 */
export function describeThinkingProfile(thinking: ModelPanelThinking | undefined): string {
	if (!thinking) return "none";
	if (!thinking.toggle && thinking.efforts.length === 0) return `none · from ${thinking.source}`;
	const efforts =
		thinking.efforts.length > 4
			? `efforts ${thinking.efforts[0]}…${thinking.efforts[thinking.efforts.length - 1]}`
			: `efforts ${thinking.efforts.join(", ")}`;
	const controls = thinking.efforts.length === 0 ? "switch only" : thinking.toggle ? `switch + ${efforts}` : efforts;
	return `${controls}${thinking.preserveThinking ? " · preserve" : ""} · from ${thinking.source}`;
}

export type ModelTriState = "on" | "off" | "auto";
export const MODEL_TRI_STATE_CHOICES: readonly ModelTriState[] = ["on", "off", "auto"];

/** The effective settings of one model. The host takes each value from `resolveModel()`. */
export interface ModelPanelModel {
	id: string;
	flags: string;
	/** Effective engine for this model (for example "Basalt" or "llama.cpp" inside a mixed llama-swap source). */
	serverType?: string;
	serverContextWindow: number | null;
	serverMaxTokens: number | null;
	contextWindow: number;
	contextWindowSource: string;
	maxTokens: number;
	maxTokensSource: string;
	reasoning: boolean;
	reasoningSource: string;
	/** The stored reasoning setting: `on`, `off`, or `auto` (no stored value). */
	reasoningSetting: ModelTriState;
	vision: boolean;
	visionSource: string;
	/** The stored vision setting: `on`, `off`, or `auto` (no stored value). */
	visionSetting: ModelTriState;
	/** The label of the family. Not set = the model has no family. */
	familyLabel?: string;
	familySource: "your setting" | "name" | "none";
	/** The stored family setting: `auto`, a family id, or `none`. */
	familySetting: string;
	/** All family ids, in match order. */
	familyChoices: readonly string[];
	thinking?: ModelPanelThinking;
	/** Information from the family. The extension does not use it. */
	audio?: boolean;
	tools?: boolean;
	/** The base model sends the recommended defaults (adaptive across Pi thinking levels). */
	defaultsOn: boolean;
	/** The model has recommended defaults (it has a thinking control or family sampling). */
	hasDefaults: boolean;
	/** The model is not registered with pi. */
	hidden: boolean;
	kind: string;
	reportSource: string;
	/** One line when the engine loads the model with less context than the model accepts. */
	contextWarning?: string;
	/** One line when the effective context window is tight for coding agents (`<= 16,384`). */
	agentContextWarning?: string;
	presetCount: number;
	routingSummary: string;
	overridden: boolean;
}

export interface ModelPanelInput {
	version: string;
	sourceName: string;
	/** Optional source metadata (enables idle llama-swap confirmation on the Test row). */
	source?: EndpointPanelSource;
	model: ModelPanelModel;
	armed?: readonly string[];
}

/** The family of a model: `Qwen 3.8 (name)`, `Qwen 3.8 (your setting)` or `none`. */
export function describeModelFamily(model: Pick<ModelPanelModel, "familyLabel" | "familySource" | "familySetting">): string {
	if (!model.familyLabel) return model.familySetting === "none" ? "none (your setting)" : "none";
	return `${model.familyLabel} (${model.familySource === "your setting" ? "your setting" : "name"})`;
}

/** Each row shows the value in use and where the value comes from. */
export function modelOverrideRows(model: ModelPanelModel): PanelRow[] {
	const defaultsLabel = model.familyLabel ?? "server profile";
	const noControl = model.thinking !== undefined && !model.thinking.toggle && model.thinking.efforts.length === 0;
	const levelSummary =
		model.thinking && model.thinking.efforts.length > 0
			? ` (${model.thinking.toggle ? "off, " : ""}${model.thinking.efforts.join(", ")})`
			: model.thinking?.toggle
				? " (off, on)"
				: "";
	return [
		model.hasDefaults
			? {
					key: `model:${model.id}:defaults`,
					label: "Adaptive defaults",
					value: model.defaultsOn
						? `on · ${defaultsLabel}${levelSummary}`
						: noControl
							? "off · base model sends no sampling"
							: "off · base model sends switch only",
					valueStyle: model.defaultsOn ? "success" : "muted",
					rawValue: String(model.defaultsOn),
					kind: "toggle",
				}
			: {
					key: `model:${model.id}:defaults`,
					label: "Adaptive defaults",
					value: noControl
						? "not available · no thinking control and no family sampling"
						: "not available · no thinking control",
					valueStyle: "muted",
					kind: "info",
					disabled: true,
				},
		{
			key: `model:${model.id}:contextWindow`,
			label: "Context window",
			value: `${num(model.contextWindow)} (${model.contextWindowSource}) · server ${num(model.serverContextWindow)}`,
			rawValue: String(model.contextWindow),
			kind: "input",
			inputHint: `Override context window of "${model.id}" · blank restores automatic value · Esc cancels`,
		},
		{
			key: `model:${model.id}:maxTokens`,
			label: "Max output tokens",
			value: `${num(model.maxTokens)} (${model.maxTokensSource}) · server ${num(model.serverMaxTokens)}`,
			rawValue: String(model.maxTokens),
			kind: "input",
			inputHint: `Override max output of "${model.id}" · blank restores automatic value · Esc cancels`,
		},
		{
			key: `model:${model.id}:reasoning`,
			label: "Reasoning",
			value: `${model.reasoning ? "on" : "off"} (${model.reasoningSource})`,
			rawValue: model.reasoningSetting,
			choices: [...MODEL_TRI_STATE_CHOICES],
			kind: "cycle",
		},
		{
			key: `model:${model.id}:vision`,
			label: "Vision (image input)",
			value: `${model.vision ? "yes" : "no"} (${model.visionSource})`,
			rawValue: model.visionSetting,
			choices: [...MODEL_TRI_STATE_CHOICES],
			kind: "cycle",
		},
		{
			key: `model:${model.id}:family`,
			label: "Family",
			value: describeModelFamily(model),
			rawValue: model.familySetting,
			choices: ["auto", ...model.familyChoices, "none"],
			kind: "cycle",
		},
		{
			key: `model:${model.id}:hidden`,
			label: "Visible in /model",
			value: model.hidden ? `no · hidden (${model.kind})` : `yes · ${model.kind}`,
			valueStyle: model.hidden ? "muted" : "text",
			rawValue: String(!model.hidden),
			kind: "toggle",
		},
	];
}

function customizeSummary(m: ModelPanelModel): string {
	const hasRouting = m.routingSummary && m.routingSummary !== "not configured";
	if (m.presetCount === 0 && !hasRouting) {
		return m.hasDefaults && m.defaultsOn ? "using adaptive defaults (0 custom) ›" : "none (0 custom) ›";
	}
	const parts: string[] = [];
	if (m.presetCount > 0) parts.push(`${m.presetCount} custom`);
	if (hasRouting) parts.push(m.routingSummary);
	return `${parts.join(" · ")} ›`;
}

export function buildModelSnapshot(input: ModelPanelInput): BuiltPanel {
	const armed = input.armed ?? [];
	const m = input.model;
	const clearKey = `model:${m.id}:clear`;
	const testKey = `model:${m.id}:test`;
	const testUpstream = input.source ? upstreamMember(input.source.baseUrl) : null;
	const testRow: PanelRow =
		input.source && rescanNeedsConfirm(input.source) && testUpstream
			? {
					key: testKey,
					label: "Test for agents",
					...armCell(testKey, `start "${testUpstream.member}" · stops active engine`, armed),
					kind: "action",
				}
			: testUpstream
				? {
						key: testKey,
						label: "Test for agents",
						value: `tools, thinking, KV cache · starts "${testUpstream.member}"`,
						valueStyle: "warning",
						kind: "action",
					}
				: {
						key: testKey,
						label: "Test for agents",
						value: "tools, thinking, KV cache ›",
						kind: "action",
					};
	const overrides = modelOverrideRows(m);
	const actions: PanelRow[] = [
		{
			key: `model:${m.id}:presets`,
			label: "Custom presets & aliases…",
			value: customizeSummary(m),
			kind: "action",
		},
		testRow,
		m.overridden
			? { key: clearKey, label: "Reset overrides", ...armCell(clearKey, `overrides on "${m.id}"`, armed), kind: "action" }
			: { key: clearKey, label: "Reset overrides", value: "using automatic values", valueStyle: "muted", kind: "info", disabled: true },
		{ key: BACK_KEY, label: `Back to ${input.sourceName}`, value: "esc", kind: "action", valueStyle: "muted" },
	];
	const information = [m.audio ? "[audio]" : "", m.tools ? "[tools]" : ""].filter(Boolean).join(" ");
	const engineTag = m.serverType ? ` (${m.serverType})` : "";
	const summaryLines = [
		`v${input.version} · source ${input.sourceName}${engineTag} · family: ${describeModelFamily(m)}${information ? ` ${information}` : ""}`,
		`thinking: ${describeThinkingProfile(m.thinking)}`,
	];
	const shortcuts: PanelShortcut[] = [
		{ key: "t", label: "test", action: testKey },
		{ key: "p", label: "presets", action: `model:${m.id}:presets` },
		{ key: "v", label: "vision", action: `model:${m.id}:vision` },
		{ key: "q", label: "back", action: BACK_KEY },
	];
	return {
		snapshot: padToFrame(
			{
				title: `Model: ${m.id}${m.flags}`,
				summaryLines,
				sections: [
					{ title: "Settings", rows: overrides },
					{ title: "Customize", rows: actions },
				],
				detailLines: [
					`server reports: ctx ${num(m.serverContextWindow)} · max ${num(m.serverMaxTokens)} · ${m.reportSource}`,
					m.hidden
						? `hidden from /model: pi does not register this model${m.overridden ? " · custom override" : ""}`
						: m.contextWarning
							? `⚠ ${m.contextWarning}`
							: m.agentContextWarning
								? `⚠ ${m.agentContextWarning}`
								: m.hasDefaults && m.defaultsOn
									? "base model adapts automatically on Shift-Tab · no @adaptive alias needed"
									: `each row shows the effective value and its source${m.overridden ? " · custom override" : ""}`,
				],
				idleMessage: `edits save and re-register immediately for "${m.id}"`,
				shortcuts,
			},
			MODEL_PANEL_ROWS,
		),
		page: 0,
		pages: 1,
	};
}

// ---------------------------------------------------------------------------
// custom presets & aliases list
// ---------------------------------------------------------------------------

export interface PresetsPanelInput {
	version: string;
	sourceName: string;
	modelId: string;
	presets: readonly { slug: string; summary: string }[];
	routingSummary: string;
	/** The recommended presets of the model. Not set = the model has no thinking control. */
	defaults?: PresetsPanelDefaults;
	armed?: readonly string[];
	page?: number;
}

export interface PresetsPanelDefaults {
	/** The family label, or "the server profile". */
	label: string;
	presetCount: number;
	/** The adaptive alias that the copy turns on. */
	aliasSlug: string;
	/** Stored presets that the copy replaces. Not empty = the row needs two presses. */
	replaces: readonly string[];
}

export function presetDefaultsKey(modelId: string): string {
	return `preset:${modelId}:defaults`;
}

/** What the row "Copy family defaults to edit" does. */
export function describePresetDefaults(defaults: PresetsPanelDefaults): string {
	return `Copy ${defaults.presetCount} preset(s) of ${defaults.label} to customize and enable @${defaults.aliasSlug}.`;
}

export function presetDefaultsRow(modelId: string, defaults: PresetsPanelDefaults | undefined, armed: readonly string[] = []): PanelRow {
	const key = presetDefaultsKey(modelId);
	const label = "Copy family defaults to edit";
	if (!defaults) {
		return { key, label, value: "not available · this model has no thinking control", valueStyle: "muted", kind: "info", disabled: true };
	}
	if (defaults.replaces.length) {
		const names = defaults.replaces.map((slug) => `"${slug}"`).join(", ");
		return { key, label, ...armCell(key, `replace ${names}`, armed), kind: "action" };
	}
	return { key, label, value: `copy ${defaults.presetCount} preset(s) of ${defaults.label} ›`, kind: "action" };
}

export function buildPresetsSnapshot(input: PresetsPanelInput): BuiltPanel {
	const routingValue =
		input.presets.length === 0 && input.defaults
			? `optional · copy defaults & configure @${input.defaults.aliasSlug} ›`
			: `${input.routingSummary} ›`;
	const actions: PanelRow[] = [
		{ key: `preset:${input.modelId}:add`, label: "Create custom preset", value: "+ new fixed or routed preset", kind: "action" },
		{
			key: `preset:${input.modelId}:recipe`,
			label: "Create from recipe…",
			value: "Strict JSON, Fast Subagent, Deep Architect ›",
			kind: "action",
		},
		presetDefaultsRow(input.modelId, input.defaults, input.armed),
		{ key: `routing:${input.modelId}`, label: "Adaptive alias (@adaptive)…", value: routingValue, kind: "action" },
		{ key: BACK_KEY, label: "Back to model", value: "esc", kind: "action", valueStyle: "muted" },
	];
	const shortcuts: PanelShortcut[] = [
		{ key: "n", label: "new", action: `preset:${input.modelId}:add` },
		{ key: "c", label: "recipe", action: `preset:${input.modelId}:recipe` },
		{ key: "r", label: "routing", action: `routing:${input.modelId}` },
		{ key: "q", label: "back", action: BACK_KEY },
	];
	// 1 top + 2 summary + 2 headers + 5 actions + 2 detail + 1 msg + 1 shortcuts + 1 nav + 1 bottom = 16 → 7 preset rows.
	const chrome = 1 + 2 + 2 + actions.length + 2 + 1 + (shortcuts.length ? 1 : 0) + 1 + 1;
	const rows = input.presets.length
		? input.presets.map(
				(preset): PanelRow => ({
					key: `preset:${input.modelId}:${preset.slug}`,
					label: preset.slug,
					value: `${preset.summary} ›`,
					kind: "action",
					valueStyle: "muted",
				}),
			)
		: [
				{
					key: `preset:${input.modelId}:empty`,
					label: "No custom presets",
					value: "base model already uses adaptive defaults",
					kind: "info",
					valueStyle: "muted",
				} satisfies PanelRow,
			];
	const window: RowPage = pageRows(rows, Math.max(1, PRESETS_PANEL_ROWS - chrome), input.page ?? 0);
	const pageNote = window.pages > 1 ? ` · page ${window.page + 1}/${window.pages}` : "";
	return {
		snapshot: padToFrame(
			{
				title: `Custom presets: ${input.modelId}`,
				summaryLines: [
					`v${input.version} · source ${input.sourceName} · ${input.presets.length} custom preset(s)`,
					"base model is already adaptive · add presets here only for custom tuning or fixed aliases",
				],
				sections: [
					{ title: `Custom presets (${input.presets.length})`, rows: window.rows },
					{ title: "Actions", rows: actions },
				],
				detailLines: [
					input.defaults ? describePresetDefaults(input.defaults) : `adaptive alias: ${input.routingSummary}`,
					`adaptive alias: ${input.routingSummary}${pageNote}`,
				],
				idleMessage: "enter edits a preset · n creates · c recipe · r adaptive alias · esc back",
				shortcuts,
			},
			PRESETS_PANEL_ROWS,
		),
		page: window.page,
		pages: window.pages,
	};
}

// ---------------------------------------------------------------------------
// 1-click preset recipes picker (exact 23-row fixed frame)
// ---------------------------------------------------------------------------

export interface PresetRecipesPanelInput {
	version: string;
	sourceName: string;
	modelId: string;
	recipes?: readonly PresetRecipe[];
}

const RECIPE_DISPLAY: Record<PresetRecipeId, { label: string; value: string }> = {
	"strict-json": { label: "Strict JSON / Deterministic", value: "temp 0.2 · thinking off · structured tools ›" },
	"fast-subagent": { label: "Fast Subagent", value: "thinking off / lowest effort · low latency ›" },
	"deep-architect": { label: "Deep Coding / Architect", value: "highest effort · preserve thinking ›" },
};

export function presetRecipeKey(modelId: string, recipeId: PresetRecipeId): string {
	return `preset:${modelId}:recipe:${recipeId}`;
}

export function buildPresetRecipesSnapshot(input: PresetRecipesPanelInput): BuiltPanel {
	const recipes = input.recipes ?? PRESET_RECIPES;
	const recipeRows: PanelRow[] = recipes.map((recipe): PanelRow => {
		const display = RECIPE_DISPLAY[recipe.id];
		return {
			key: presetRecipeKey(input.modelId, recipe.id),
			label: display?.label ?? recipe.label,
			value: display?.value ?? `${recipe.description} ›`,
			kind: "action",
		};
	});
	const actions: PanelRow[] = [
		{ key: BACK_KEY, label: "Back to presets", value: "esc", kind: "action", valueStyle: "muted" },
	];
	const shortcuts: PanelShortcut[] = [{ key: "q", label: "back", action: BACK_KEY }];
	return {
		snapshot: padToFrame(
			{
				title: `Preset recipes: ${input.modelId}`,
				summaryLines: [
					`v${input.version} · source ${input.sourceName} · 1-click coding-agent presets`,
					"tailored automatically to this model's supported thinking controls",
				],
				sections: [
					{ title: `Recipes (${recipeRows.length})`, rows: recipeRows },
					{ title: "Navigation", rows: actions },
				],
				detailLines: [
					"creates and registers a ready-to-use visible preset alias (@slug) immediately",
				],
				idleMessage: "enter creates a preset from the selected recipe · esc back",
				shortcuts,
			},
			PRESET_RECIPES_PANEL_ROWS,
		),
		page: 0,
		pages: 1,
	};
}

// ---------------------------------------------------------------------------
// preset editor (stable handle + engine-aware labels + 7 fields/page)
// ---------------------------------------------------------------------------

/** The editable knobs of a preset, in the order the editor shows them. */
export const PRESET_FIELD_ORDER = [
	"enable_thinking",
	"reasoning_effort",
	"preserve_thinking",
	"temperature",
	"top_p",
	"top_k",
	"min_p",
	"repetition_penalty",
	"presence_penalty",
	"frequency_penalty",
] as const;

export type PresetField = (typeof PRESET_FIELD_ORDER)[number];

/**
 * The fixed vocabularies cycle; every other field is a free numeric input.
 * These are the choices of a model with no thinking profile.
 */
export const PRESET_CHOICES: Partial<Record<PresetField, string[]>> = {
	enable_thinking: ["", "true", "false"],
	preserve_thinking: ["", "true", "false"],
	reasoning_effort: ["", ...KNOWN_REASONING_EFFORTS],
};

/**
 * The choices of one field for one model. A stored value that the model does
 * not accept stays in the list, so the user can see it and remove it.
 */
export function presetFieldChoices(
	field: PresetField,
	raw: string,
	controls: Pick<PresetPanelInput, "effortChoices" | "hasToggle" | "supportsPreserve"> = {},
): string[] | undefined {
	let choices = PRESET_CHOICES[field];
	if (field === "reasoning_effort" && controls.effortChoices) choices = ["", ...controls.effortChoices];
	if (field === "enable_thinking" && controls.hasToggle === false) choices = [""];
	if (field === "preserve_thinking" && controls.supportsPreserve === false) choices = [""];
	if (!choices) return undefined;
	return raw !== "" && !choices.includes(raw) ? [...choices, raw] : [...choices];
}

export interface PresetPanelInput {
	version: string;
	sourceName: string;
	modelId: string;
	/** Immutable handle for row keys during this editor session (prevents cursor jump on rename). */
	handle: string;
	/** Current draft slug shown in the UI and written on Save. Defaults to `handle`. */
	slug?: string;
	/** Draft values shown on the rows; `""` = omitted (server/model default). */
	fields: Record<PresetField, string>;
	/** Model alias this preset registers, e.g. `qwen4-35b@fast`. */
	aliasId: string;
	exposeAsModel: boolean;
	/** Human-readable problems with the draft; empty means valid. */
	issues: readonly string[];
	isNew: boolean;
	/** Effective engine name for engine-aware field labels (for example "Basalt", "llama.cpp", "Ollama"). */
	serverType?: string;
	/** The efforts that the model accepts. Not set = the model has no thinking profile: all known efforts. */
	effortChoices?: readonly string[];
	/** `false` = the model has no `enable_thinking` switch. */
	hasToggle?: boolean;
	/** `false` = the model does not read `preserve_thinking` / `preserve_reasoning`. */
	supportsPreserve?: boolean;
	armed?: readonly string[];
	page?: number;
}

export function presetKey(modelId: string, handle: string): string {
	return `preset:${modelId}:${handle}`;
}

export function presetFieldKey(modelId: string, handle: string, field: PresetField | string): string {
	return `cfg:preset:${modelId}:${handle}:${field}`;
}

const OLLAMA_UNSUPPORTED_SAMPLING: ReadonlySet<PresetField> = new Set(["top_k", "min_p", "repetition_penalty"]);

function presetFieldLabel(field: PresetField, serverType?: string): string {
	if (field === "preserve_thinking" && serverType === "Basalt") return "preserve_reasoning";
	if (field === "repetition_penalty" && (serverType === "llama.cpp" || serverType === "LM Studio")) return "repeat_penalty";
	return field;
}

export function presetFieldRows(input: PresetPanelInput): PanelRow[] {
	return PRESET_FIELD_ORDER.map((field): PanelRow => {
		const raw = input.fields[field] ?? "";
		const label = presetFieldLabel(field, input.serverType);
		const choices = presetFieldChoices(field, raw, input);
		if (choices && choices.length === 1) {
			return {
				key: presetFieldKey(input.modelId, input.handle, field),
				label,
				value: "not read by this model",
				rawValue: "",
				valueStyle: "muted",
				kind: "info",
				disabled: true,
			};
		}
		if (input.serverType === "Ollama" && OLLAMA_UNSUPPORTED_SAMPLING.has(field)) {
			return {
				key: presetFieldKey(input.modelId, input.handle, field),
				label,
				value: raw === "" ? "not sent on Ollama (OpenAI layer)" : `${raw} (ignored on Ollama)`,
				rawValue: raw,
				valueStyle: "muted",
				kind: raw === "" ? "info" : "input",
				disabled: raw === "",
				inputHint: `${label}: Ollama OpenAI layer ignores this field · submit blank to clear · Esc cancels`,
			};
		}
		return {
			key: presetFieldKey(input.modelId, input.handle, field),
			label,
			value: raw === "" ? "omitted (server/model default)" : raw,
			rawValue: raw,
			valueStyle: raw === "" ? "muted" : "text",
			choices: choices ? [...choices] : undefined,
			kind: choices ? "cycle" : "input",
			inputHint: choices
				? `${label}: enter cycles omitted → value · Esc cancels`
				: `${label}: submit blank to omit · Esc cancels`,
		};
	});
}

export function buildPresetSnapshot(input: PresetPanelInput): BuiltPanel {
	const armed = input.armed ?? [];
	const displaySlug = input.slug ?? input.handle;
	const base = presetKey(input.modelId, input.handle);
	const saveKey = `${base}:save`;
	const actions: PanelRow[] = [
		{
			key: saveKey,
			label: "Save preset",
			value: input.issues.length ? `⚠ ${input.issues.length} issue(s) · blocked` : `save "${displaySlug}"`,
			valueStyle: input.issues.length ? "warning" : "accent",
			kind: "action",
		},
		{
			key: presetFieldKey(input.modelId, input.handle, "slug"),
			label: "Preset name",
			value: displaySlug,
			rawValue: displaySlug,
			kind: "input",
			inputHint: `Slug for preset of "${input.modelId}" · lower-case letters/digits/-/_ · Esc cancels`,
		},
		{
			key: `${base}:expose`,
			label: "Show as fixed model in /model",
			value: input.exposeAsModel ? `visible (${input.aliasId})` : "hidden (routing only)",
			rawValue: String(input.exposeAsModel),
			kind: "toggle",
		},
		{ key: `${base}:clone`, label: "Clone preset", value: `"${displaySlug}-copy" ›`, kind: "action", valueStyle: "muted" },
		{
			key: `${base}:remove`,
			label: "Remove preset",
			...armCell(`${base}:remove`, `remove "${displaySlug}" from "${input.modelId}"`, armed),
			kind: "action",
		},
	];
	const shortcuts: PanelShortcut[] = [
		{ key: "s", label: "save", action: saveKey },
		{ key: "q", label: "back", action: BACK_KEY },
	];
	// 1 top + 2 summary + 2 headers + 5 actions + 1 detail + 1 msg + 1 shortcuts + 1 nav + 1 bottom = 15 → 8 fields/page (2 pages).
	const chrome = 1 + 2 + 2 + actions.length + 1 + 1 + (shortcuts.length ? 1 : 0) + 1 + 1;
	const fields: RowPage = pageRows(presetFieldRows(input), Math.max(1, PRESET_PANEL_ROWS - chrome), input.page ?? 0);
	const engineSuffix = input.serverType ? ` (${input.serverType})` : "";
	return {
		snapshot: padToFrame(
			{
				title: `Preset: ${displaySlug}${input.isNew ? " · new" : ""}`,
				summaryLines: [
					`v${input.version} · ${input.aliasId} → ${input.modelId}${engineSuffix}`,
					`source ${input.sourceName} · draft until Save · esc cancels`,
				],
				sections: [
					{ title: `Thinking + sampling (${PRESET_FIELD_ORDER.length})`, rows: fields.rows },
					{ title: "Actions", rows: actions },
				],
				detailLines: [
					`${input.issues.length ? `⚠ ${input.issues[0] ?? "invalid draft"}` : "draft is valid"} · page ${fields.page + 1}/${fields.pages}`,
				],
				idleMessage: input.issues.length
					? "fix the issue above before saving"
					: `s saves "${displaySlug}" · esc returns without saving`,
				shortcuts,
			},
			PRESET_PANEL_ROWS,
		),
		page: fields.page,
		pages: fields.pages,
	};
}

// ---------------------------------------------------------------------------
// adaptive alias routing editor (all 7 Pi levels in exact 23-row frame)
// ---------------------------------------------------------------------------

export interface RoutingPanelInput {
	version: string;
	sourceName: string;
	modelId: string;
	aliasSlug: string;
	aliasId: string;
	enabled: boolean;
	/** Pi level → preset slug ("" = unmapped). */
	levels: Record<string, string>;
	/** Preset slugs a level may cycle through, in display order. */
	choices: readonly string[];
	issues: readonly string[];
	/** The preset kinds that the conventional layout needs, for example off, low, high, max. */
	conventionalKinds?: readonly string[];
	armed?: readonly string[];
	page?: number;
}

export function routingLevelRows(input: RoutingPanelInput): PanelRow[] {
	return Object.entries(input.levels).map(([level, slug]): PanelRow => ({
		key: `routing:${input.modelId}:level:${level}`,
		label: `Pi ${level}`,
		value: slug ? `→ ${slug}` : "not selected",
		rawValue: slug,
		choices: [...input.choices],
		valueStyle: slug ? "text" : "warning",
		kind: "cycle",
		disabled: input.choices.length === 0,
	}));
}

export function buildRoutingSnapshot(input: RoutingPanelInput): BuiltPanel {
	const armed = input.armed ?? [];
	const removeKey = `routing:${input.modelId}:remove`;
	const saveKey = `routing:${input.modelId}:save`;
	const levels = routingLevelRows(input);
	const actions: PanelRow[] = [
		{
			key: `routing:${input.modelId}:enabled`,
			label: "Adaptive alias",
			value: input.enabled ? `enabled (@${input.aliasSlug})` : "disabled · mapping retained",
			rawValue: String(input.enabled),
			kind: "toggle",
		},
		{
			key: `cfg:routing:${input.modelId}:alias`,
			label: "Alias name",
			value: input.aliasSlug,
			rawValue: input.aliasSlug,
			kind: "input",
			inputHint: `Alias name for "${input.modelId}" · Esc cancels`,
		},
		{
			key: `routing:${input.modelId}:conventional`,
			label: "Map presets by kind",
			value: `${(input.conventionalKinds ?? ["off", "low", "medium", "xhigh"]).join("/")} → 7 levels`,
			kind: "action",
		},
		{
			key: saveKey,
			label: "Save routing",
			value: input.issues.length ? `⚠ ${input.issues.length} issue(s) · blocked` : `save "${input.aliasId}"`,
			valueStyle: input.issues.length ? "warning" : "accent",
			kind: "action",
		},
		{
			key: removeKey,
			label: "Remove adaptive alias",
			...armCell(removeKey, `remove "${input.aliasId}"`, armed),
			kind: "action",
		},
	];
	const shortcuts: PanelShortcut[] = [
		{ key: "c", label: "map", action: `routing:${input.modelId}:conventional` },
		{ key: "s", label: "save", action: saveKey },
		{ key: "q", label: "back", action: BACK_KEY },
	];
	// 1 top + 2 summary + 2 headers + 7 levels + 5 actions + 1 detail + 1 msg + 1 shortcuts + 1 nav + 1 bottom = 22 → padded to exact 23!
	const statusLine = input.issues.length
		? `⚠ ${input.issues[0] ?? "invalid mapping"}`
		: `${input.enabled ? `enabled as @${input.aliasSlug}` : "disabled"} · base model stays unchanged`;
	return {
		snapshot: padToFrame(
			{
				title: `Adaptive alias: ${input.aliasSlug}`,
				summaryLines: [
					`v${input.version} · ${input.aliasId} → ${input.modelId} (${input.sourceName})`,
					statusLine,
				],
				sections: [
					{ title: `Pi levels (${levels.length})`, rows: levels.map((row) => ({ ...row })) },
					{ title: "Actions", rows: actions },
				],
				detailLines: ["enter cycles a level · c maps by kind · s saves · esc back"],
				idleMessage: input.choices.length
					? `enter cycles each level through ${input.choices.length} preset(s)`
					: "create at least one preset before mapping levels",
				shortcuts,
			},
			ROUTING_PANEL_ROWS,
		),
		page: 0,
		pages: 1,
	};
}
