/**
 * The effective settings of one model.
 *
 * Pure module. It joins four inputs: the setting of the user, the facts that
 * the server reports, the family file and the fixed defaults. The order is
 * always: user setting, then server, then family, then fixed default.
 * `registerProvider` and the panels read the same result, so the panel shows
 * what is registered.
 */

import {
	buildFamilyPresets,
	detectModelKind,
	familyCapabilities,
	hasThinkingControl,
	levelKwargs,
	mapLevels,
	matchFamily,
	resolveThinkingProfile,
	type FamilyRegistry,
	type LevelControl,
	type LevelMap,
	type ModelFamily,
	type ModelKind,
	type ThinkingProfile,
} from "./families.ts";
import {
	buildLevelParams,
	repetitionPenaltyKeyForServer,
	THINKING_LEVELS,
	type LevelParamOptions,
	type ModelProfile,
	type ModelProfileRouting,
	type ModelThinkingPlan,
	type ThinkingLevel,
	type ThinkingProfileKind,
	type ThinkingTransport,
} from "./profiles.ts";
import { extractModelConfig, type ModelConfig } from "./providers.ts";

/** The part of `ModelOverride` and `DiscoveredProvider` that this module reads. */
export interface ModelPlanOverride {
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: string[];
	/** A family id, or `"none"`. Not set = find the family from the name. */
	family?: string;
	/** `false` = do not send the recommended sampling and efforts on the base model. */
	familyDefaults?: boolean;
	/** `true` = do not register the model. `false` = register a model that is not a chat model. */
	hidden?: boolean;
}

export interface ModelPlanSource {
	defaultContextWindow?: number;
	defaultMaxTokens?: number;
	modelOverrides?: Record<string, ModelPlanOverride>;
}

export type ValueSource = "your setting" | "server" | "family" | "source default" | "default";

export interface ResolvedModel {
	config: ModelConfig;
	kind: ModelKind;
	/** The model is not registered with pi. */
	hidden: boolean;
	family?: ModelFamily;
	familySource: "your setting" | "name" | "none";
	/**
	 * The thinking controls that the model accepts. Not set = nothing reports a
	 * control. A profile with no switch and no effort (`hasThinkingControl` false)
	 * = the engine reports that the model has no thinking control.
	 */
	thinking?: ThinkingProfile;
	levelMap?: LevelMap;
	reasoning: boolean;
	reasoningSource: ValueSource;
	input: ("text" | "image")[];
	vision: boolean;
	visionSource: ValueSource;
	audio?: boolean;
	tools?: boolean;
	contextWindow: number;
	contextWindowSource: ValueSource;
	maxTokens: number;
	maxTokensSource: ValueSource;
	/** The largest context that the model accepts, as the server reports it. Not set = unknown. */
	maxContextWindow?: number;
	/** One line when the engine loads the model with less context than the model accepts. */
	contextWarning?: string;
	/** The recommended defaults are sent on the base model. */
	defaultsOn: boolean;
	/**
	 * The bundled presets and routing of the model. Not set when the model has no
	 * thinking profile, or when it has no thinking control and the family has no sampling.
	 */
	defaults?: { presets: ModelProfile[]; routing: ModelProfileRouting; levelSlugs: Record<ThinkingLevel, string> };
	/** The pi `thinkingLevelMap` of the base model. */
	baseThinkingLevelMap?: ModelThinkingPlan["thinkingLevelMap"];
	/** The request fields of the base model at each pi level. */
	baseLevelParams?: Record<ThinkingLevel, Record<string, unknown>>;
	/** The plan that the preset aliases of this model use. */
	plan?: ModelThinkingPlan;
	/** The preset kind that each pi level needs (for the conventional routing). */
	levelKinds?: Record<ThinkingLevel, ThinkingProfileKind>;
}

export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const FALLBACK_MAX_TOKENS = 16_384;
export const AGENT_MIN_CONTEXT_WINDOW = 16_384;

/**
 * The engines that list the capabilities of each model. For these engines, a
 * report with no thinking capability means "no thinking control" (Ollama
 * `capabilities` with no "thinking", LM Studio `capabilities` with no "reasoning",
 * 2026-11-28; Basalt `reasoning.supported_efforts: ["none"]`, 2026-12-17;
 * Splash `reasoning: { thinks: null, efforts: [], default: null }`, 2026-12-19).
 */
export const ENGINES_WITH_CAPABILITY_LIST: ReadonlySet<string> = new Set(["Ollama", "LM Studio", "Basalt", "Splash"]);

export function thinkingTransportForServer(registry: FamilyRegistry, serverType: string): ThinkingTransport {
	return registry.index.servers?.[serverType]?.thinking ?? "chat-template";
}

/** Where the user raises the loaded context of each engine. */
const RAISE_CONTEXT: Readonly<Record<string, string>> = {
	Ollama: "raise it: OLLAMA_CONTEXT_LENGTH or Modelfile PARAMETER num_ctx",
	"LM Studio": "raise it: the load setting or the default context length of LM Studio",
};

const CONTEXT_ORIGIN_TEXT: Readonly<Record<string, string>> = {
	loaded: "loaded",
	"last-seen": "last load",
	"other-model": "from another loaded model",
};

/**
 * One line for an Ollama or LM Studio model that the engine loads with less
 * context than the model accepts. `null` = no warning. Example:
 * `engine context 32,768 (loaded) of 262,144 maximum · raise it: ...`.
 */
export function contextLimitWarning(
	serverType: string,
	config: Pick<ModelConfig, "contextWindow" | "maxContextWindow" | "contextWindowFrom">,
): string | null {
	const where = RAISE_CONTEXT[serverType];
	const { contextWindow, maxContextWindow, contextWindowFrom } = config;
	if (!where || contextWindow === null || maxContextWindow === undefined || !contextWindowFrom) return null;
	if (contextWindow >= maxContextWindow) return null;
	const number = (value: number): string => value.toLocaleString("en-US");
	return `engine context ${number(contextWindow)} (${CONTEXT_ORIGIN_TEXT[contextWindowFrom]}) of ${number(maxContextWindow)} maximum · ${where}`;
}

/**
 * One-line warning when a visible chat model's effective context window is
 * `<= 16,384` tokens, which is tight for coding agents with tool definitions.
 * Returns `undefined` for hidden models, non-chat models, or larger windows.
 */
export function agentContextWarning(resolved: ResolvedModel): string | undefined {
	if (resolved.hidden || resolved.kind !== "chat") return undefined;
	if (resolved.contextWindow > AGENT_MIN_CONTEXT_WINDOW) return undefined;
	return `Context ${resolved.contextWindow.toLocaleString("en-US")} is tight for coding agents with tools (recommended >= 32,768).`;
}

/** The preset kind of a level control: "off", "on", or the effort name. */
export function controlKind(control: LevelControl): ThinkingProfileKind {
	if (control.enableThinking === false) return "off";
	return control.effort ?? "on";
}

function perLevel<T>(build: (level: ThinkingLevel) => T): Record<ThinkingLevel, T> {
	return Object.fromEntries(THINKING_LEVELS.map((level) => [level, build(level)])) as Record<ThinkingLevel, T>;
}

/**
 * The visibility decision of `registerProvider`: the setting of the user, else
 * a model that is not a chat model is hidden.
 */
export function isModelHidden(
	source: ModelPlanSource,
	config: Pick<ModelConfig, "id" | "name" | "modelType">,
	kind: ModelKind = detectModelKind(config.id, config.name, config.modelType ?? undefined),
): boolean {
	return source.modelOverrides?.[config.id]?.hidden ?? kind !== "chat";
}

function hasVisibleModel(source: ModelPlanSource, models: readonly Record<string, unknown>[] | undefined): boolean {
	return (models ?? []).some((raw) => !isModelHidden(source, extractModelConfig(raw)));
}

/**
 * The decision for a scan that gave a catalogue with at least one id.
 *
 * - `ok`: record the scan as a successful scan.
 * - `keep-cache`: the catalogue has no visible model, and the cached catalogue
 *   has one. Do not record the scan as successful. Keep and register the cache.
 *   LM Studio behind llama-swap lists only its embedding model for about 2 s
 *   after the engine is ready (seen 2026-11-28).
 * - `no-visible-model`: the catalogue has no visible model, and the cache has
 *   none either (a first add, or a source whose models the user hid). There is
 *   no cache to keep, so the scan is recorded.
 *
 * An empty catalogue is not decided here: each scan path refuses it before.
 */
export type ScanVerdict =
	| { kind: "ok" }
	| { kind: "keep-cache"; idCount: number }
	| { kind: "no-visible-model"; idCount: number };

export function judgeScan(
	source: ModelPlanSource & { cachedModels?: readonly Record<string, unknown>[] },
	models: readonly Record<string, unknown>[],
): ScanVerdict {
	if (models.length === 0 || hasVisibleModel(source, models)) return { kind: "ok" };
	return hasVisibleModel(source, source.cachedModels)
		? { kind: "keep-cache", idCount: models.length }
		: { kind: "no-visible-model", idCount: models.length };
}

export function resolveModel(
	source: ModelPlanSource,
	config: ModelConfig,
	registry: FamilyRegistry,
	serverType: string,
	options: Pick<LevelParamOptions, "repetitionPenaltyKey"> = {},
): ResolvedModel {
	const effectiveServerType = config.serverType ?? serverType;
	const override = source.modelOverrides?.[config.id] ?? {};
	const kind = detectModelKind(config.id, config.name, config.modelType ?? undefined);
	const hidden = isModelHidden(source, config, kind);

	const family = kind === "chat" ? matchFamily(registry, config.id, config.name, override.family) : undefined;
	const familySource: ResolvedModel["familySource"] = !family
		? "none"
		: override.family === family.id
			? "your setting"
			: "name";
	const capabilities = family ? familyCapabilities(family, config.id, config.name) : {};

	const thinking =
		kind === "chat"
			? resolveThinkingProfile(config.thinking ?? undefined, family, {
					engineListsCapabilities: ENGINES_WITH_CAPABILITY_LIST.has(effectiveServerType),
				})
			: undefined;
	const levelMap = thinking ? mapLevels(thinking) : undefined;
	const thinkingControl = thinking ? hasThinkingControl(thinking) : false;

	let reasoning: boolean;
	let reasoningSource: ValueSource;
	if (override.reasoning !== undefined) [reasoning, reasoningSource] = [override.reasoning, "your setting"];
	else if (thinking && thinkingControl && thinking.source !== "family") [reasoning, reasoningSource] = [true, "server"];
	else if (config.reasoning !== null) [reasoning, reasoningSource] = [config.reasoning, "server"];
	// The engine reports no thinking control. A reasoning flag of /v1/models wins (the line before).
	else if (thinking && !thinkingControl) [reasoning, reasoningSource] = [false, "server"];
	else if (thinking) [reasoning, reasoningSource] = [true, "family"];
	else [reasoning, reasoningSource] = [false, "default"];

	let vision: boolean;
	let visionSource: ValueSource;
	if (override.input !== undefined) [vision, visionSource] = [override.input.includes("image"), "your setting"];
	else if (config.vision !== null) [vision, visionSource] = [config.vision, "server"];
	else if (capabilities.image !== undefined) [vision, visionSource] = [capabilities.image, "family"];
	else [vision, visionSource] = [false, "default"];

	let contextWindow: number;
	let contextWindowSource: ValueSource;
	if (override.contextWindow !== undefined) [contextWindow, contextWindowSource] = [override.contextWindow, "your setting"];
	// A value of another loaded model is an estimate. The source default of the user wins over it.
	else if (config.contextWindow !== null && !(config.contextWindowFrom === "other-model" && source.defaultContextWindow !== undefined)) {
		[contextWindow, contextWindowSource] = [config.contextWindow, "server"];
	} else if (source.defaultContextWindow !== undefined) [contextWindow, contextWindowSource] = [source.defaultContextWindow, "source default"];
	else if (capabilities.contextWindow !== undefined) [contextWindow, contextWindowSource] = [capabilities.contextWindow, "family"];
	else [contextWindow, contextWindowSource] = [FALLBACK_CONTEXT_WINDOW, "default"];

	let maxTokens: number;
	let maxTokensSource: ValueSource;
	if (override.maxTokens !== undefined) [maxTokens, maxTokensSource] = [override.maxTokens, "your setting"];
	else if (config.maxTokens !== null) [maxTokens, maxTokensSource] = [config.maxTokens, "server"];
	else if (source.defaultMaxTokens !== undefined) [maxTokens, maxTokensSource] = [source.defaultMaxTokens, "source default"];
	else [maxTokens, maxTokensSource] = [FALLBACK_MAX_TOKENS, "default"];

	const resolved: ResolvedModel = {
		config,
		kind,
		hidden,
		family,
		familySource,
		thinking,
		levelMap,
		reasoning,
		reasoningSource,
		input: vision ? ["text", "image"] : ["text"],
		vision,
		visionSource,
		audio: capabilities.audio,
		tools: capabilities.tools,
		contextWindow,
		contextWindowSource,
		maxTokens,
		maxTokensSource,
		defaultsOn: override.familyDefaults !== false,
	};
	if (config.maxContextWindow !== undefined) resolved.maxContextWindow = config.maxContextWindow;
	// An estimate from another model that a user value replaced gives no warning.
	const estimateReplaced = config.contextWindowFrom === "other-model" && contextWindowSource !== "server";
	const contextWarning = estimateReplaced ? null : contextLimitWarning(effectiveServerType, config);
	if (contextWarning) resolved.contextWarning = contextWarning;
	if (!thinking || !levelMap) return resolved;

	const levelOptions: LevelParamOptions = {
		repetitionPenaltyKey:
			options.repetitionPenaltyKey ??
			(config.serverType ? repetitionPenaltyKeyForServer(effectiveServerType) : undefined),
		thinkingTransport: thinkingTransportForServer(registry, effectiveServerType),
		serverType: effectiveServerType,
	};
	const defaults = buildFamilyPresets(family, thinking, config.id, config.name);
	if (defaults.presets.length > 0) resolved.defaults = defaults;
	resolved.levelKinds = perLevel((level) => controlKind(levelMap.controls[level]));

	if (!thinkingControl) {
		// No thinking control: no level sends a thinking value, and pi offers "off" only.
		// With the recommended defaults on, each level sends the sampling of the preset "default".
		// The extension compat stays on with no preset, so that pi adds no thinking field
		// of its own, also when the user sets Reasoning on.
		const preset = resolved.defaultsOn ? defaults.presets.find((p) => p.slug === defaults.levelSlugs.off) : undefined;
		resolved.baseThinkingLevelMap = undefined;
		resolved.baseLevelParams = perLevel(() => buildLevelParams(preset ?? {}, thinking, levelOptions));
		resolved.plan = { controls: thinking, thinkingLevelMap: {}, levelParams: perLevel(() => ({})) };
		return resolved;
	}

	if (resolved.defaultsOn) {
		// The base model sends the bundled preset of each level: thinking values and sampling.
		const bySlug = new Map(defaults.presets.map((preset) => [preset.slug, preset]));
		resolved.baseThinkingLevelMap = levelMap.thinkingLevelMap;
		resolved.baseLevelParams = perLevel((level) =>
			buildLevelParams(bySlug.get(defaults.levelSlugs[level]) ?? {}, thinking, levelOptions),
		);
		resolved.plan = {
			controls: thinking,
			thinkingLevelMap: levelMap.thinkingLevelMap,
			levelParams: perLevel((level) =>
				buildLevelParams(
					{ chatTemplateKwargs: levelKwargs(levelMap.controls[level], thinking) },
					thinking,
					levelOptions,
				),
			),
		};
		return resolved;
	}

	// Recommended defaults off: the base model sends the on/off switch only, with
	// no effort and no sampling. This is the behaviour of 0.10.0 for each family.
	// The preset aliases still use the full controls of the model.
	const switchOnly: ThinkingProfile | undefined = thinking.toggle ? { ...thinking, efforts: [] } : undefined;
	const switchMap = switchOnly ? mapLevels(switchOnly) : undefined;
	const switchParams =
		switchOnly && switchMap
			? perLevel((level) =>
					buildLevelParams(
						{ chatTemplateKwargs: levelKwargs(switchMap.controls[level], switchOnly) },
						switchOnly,
						levelOptions,
					),
				)
			: perLevel(() => ({}));
	resolved.baseThinkingLevelMap = switchMap?.thinkingLevelMap;
	resolved.baseLevelParams = switchOnly ? switchParams : undefined;
	resolved.plan = {
		controls: thinking,
		thinkingLevelMap: switchMap?.thinkingLevelMap ?? levelMap.thinkingLevelMap,
		levelParams: switchParams,
	};
	return resolved;
}
