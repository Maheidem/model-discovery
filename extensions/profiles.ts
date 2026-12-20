/** All effort names that a chat template can accept, in order from the lowest to the highest. */
export const KNOWN_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface ChatTemplateKwargs {
	enable_thinking?: boolean;
	reasoning_effort?: string;
	preserve_thinking?: boolean;
}

/**
 * The thinking controls that one model accepts. `ThinkingProfile` of
 * `families.ts` has this shape. An empty `efforts` list means that the model
 * does not read `reasoning_effort`. `toggle` false with an empty `efforts`
 * list means that the model accepts no thinking value.
 */
export interface ThinkingControls {
	toggle: boolean;
	efforts: readonly string[];
	preserveThinking: boolean;
}

/** Where a server takes the thinking controls: in `chat_template_kwargs`, or as a top-level `reasoning_effort`. */
export type ThinkingTransport = "chat-template" | "top-level";

/**
 * The top-level `reasoning_effort` values that each engine accepts on its
 * OpenAI endpoint, from the lowest to the highest (tested 2026-11-27).
 * Ollama answers HTTP 500 for `xhigh` and `max`. LM Studio answers HTTP 400 for `max`.
 * An engine that is not in this table gets the value with no change.
 */
export const TOP_LEVEL_EFFORTS: Readonly<Record<string, readonly string[]>> = {
	Ollama: ["none", "minimal", "low", "medium", "high"],
	"LM Studio": ["none", "minimal", "low", "medium", "high", "xhigh"],
};
/** The top-level value for "thinking on" when the preset names no effort. */
export const TOP_LEVEL_THINKING_ON = "medium";
/** The top-level value for "thinking off". */
export const TOP_LEVEL_THINKING_OFF = "none";

/**
 * The top-level `reasoning_effort` to send to an engine. A value in the
 * accepted set goes out with no change. A higher value becomes the highest
 * accepted value. Any other value is not sent.
 */
export function topLevelEffort(effort: string, serverType?: string): string | undefined {
	const accepted = serverType !== undefined ? TOP_LEVEL_EFFORTS[serverType] : undefined;
	if (!accepted || accepted.includes(effort)) return effort;
	const scale: readonly string[] = KNOWN_REASONING_EFFORTS;
	const highest = accepted[accepted.length - 1];
	return scale.indexOf(effort) > scale.indexOf(highest) ? highest : undefined;
}

/** Backend-neutral sampling values stored in a named profile. */
export interface ProfileSampling {
	temperature?: number;
	topP?: number;
	topK?: number;
	minP?: number;
	repetitionPenalty?: number;
	presencePenalty?: number;
	frequencyPenalty?: number;
}

export interface ModelProfile {
	slug: string;
	chatTemplateKwargs?: ChatTemplateKwargs;
	sampling?: ProfileSampling;
	/** Whether this preset is also registered as a fixed model alias. Defaults to true. */
	exposeAsModel?: boolean;
}

export type RepetitionPenaltyWireKey = "repetition_penalty" | "repeat_penalty";
export type PreserveThinkingWireKey = "preserve_thinking" | "preserve_reasoning";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;
export type ThinkingProfileRoutes = Record<ThinkingLevel, ModelProfile>;

export interface ModelProfileRouting {
	enabled: boolean;
	aliasSlug: string;
	levels: Record<ThinkingLevel, string>;
}

export interface ExplicitProfileRoutingAnalysis {
	routing?: ModelProfileRouting;
	routes?: ThinkingProfileRoutes;
	errors: string[];
}

/**
 * The level map of an adaptive alias when the model has no thinking plan.
 * It is the Qwen 3.8 convention of 0.10.0: all seven pi levels are offered.
 */
export const LEGACY_THINKING_LEVEL_MAP: ThinkingLevelMap = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "xhigh",
	xhigh: "xhigh",
	max: "xhigh",
};

/** The preset kind of each pi level in the Qwen 3.8 convention of 0.10.0. */
export const LEGACY_LEVEL_KINDS: Record<ThinkingLevel, string> = {
	off: "off",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "xhigh",
	xhigh: "xhigh",
	max: "xhigh",
};

/** What the adapter knows about the thinking of one base model. */
export interface ModelThinkingPlan {
	controls: ThinkingControls;
	/** Which pi levels the model offers, and the effort name of each. */
	thinkingLevelMap: ThinkingLevelMap;
	/** The thinking-only request fields of each pi level (no sampling values). */
	levelParams: Record<ThinkingLevel, Record<string, unknown>>;
}

export interface ProfileCapableModel {
	id: string;
	name: string;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	compat?: Record<string, unknown>;
	samplingParams?: Record<string, unknown>;
	samplingParamsByThinkingLevel?: Partial<Record<ThinkingLevel, Record<string, unknown>>>;
}

export interface ProfileExpansionOptions {
	repetitionPenaltyKey?: RepetitionPenaltyWireKey;
	thinkingTransport?: ThinkingTransport;
	/** The engine. It selects the accepted effort values and the sampling fields. */
	serverType?: string;
	/** Thinking plan of each base model, keyed by the base model id. */
	plans?: ReadonlyMap<string, ModelThinkingPlan>;
	/** Per-model wire options for mixed proxies (for example llama-swap serving Basalt + llama.cpp). */
	levelOptionsByModel?: ReadonlyMap<string, LevelParamOptions>;
}

export interface ProfileExpansion<T extends ProfileCapableModel> {
	models: Array<T & ProfileCapableModel>;
	profileCount: number;
	warnings: string[];
}

const PROFILE_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHAT_TEMPLATE_KEYS = new Set(["enable_thinking", "reasoning_effort", "preserve_thinking"]);
const PROFILE_SAMPLING_KEYS = new Set([
	"temperature",
	"topP",
	"topK",
	"minP",
	"repetitionPenalty",
	"presencePenalty",
	"frequencyPenalty",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(object: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(object, key);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

export function validateProfileSlug(slug: string): string | null {
	if (!slug) return "Profile name cannot be empty.";
	if (!PROFILE_SLUG_PATTERN.test(slug)) {
		return "Use 1–64 characters: letters, numbers, dot, underscore, or hyphen; start with a letter or number.";
	}
	return null;
}

/**
 * Validate the thinking values of a preset. With `controls`, the values must
 * be ones that the model accepts. With no `controls`, each known effort name
 * is allowed.
 */
export function validateChatTemplateKwargs(value: unknown, controls?: ThinkingControls): string | null {
	if (!isRecord(value)) return "chat_template_kwargs must be an object.";

	for (const key of Object.keys(value)) {
		if (!CHAT_TEMPLATE_KEYS.has(key)) return `Unsupported chat_template_kwargs key: ${key}`;
	}

	if (hasOwn(value, "enable_thinking")) {
		if (typeof value.enable_thinking !== "boolean") return "enable_thinking must be true or false.";
		if (controls && !controls.toggle) return "This model has no enable_thinking switch.";
	}
	if (hasOwn(value, "reasoning_effort")) {
		const allowed: readonly string[] = controls ? controls.efforts : KNOWN_REASONING_EFFORTS;
		if (controls && allowed.length === 0) return "This model does not read reasoning_effort.";
		if (typeof value.reasoning_effort !== "string" || !allowed.includes(value.reasoning_effort)) {
			return `reasoning_effort must be one of: ${allowed.join(", ")}.`;
		}
	}
	if (hasOwn(value, "preserve_thinking") && typeof value.preserve_thinking !== "boolean") {
		return "preserve_thinking must be true or false.";
	}
	return null;
}

export function validateProfileSampling(value: unknown): string | null {
	if (value === undefined) return null;
	if (!isRecord(value)) return "sampling must be an object.";

	for (const key of Object.keys(value)) {
		if (!PROFILE_SAMPLING_KEYS.has(key)) return `Unsupported sampling key: ${key}`;
	}
	for (const [key, fieldValue] of Object.entries(value)) {
		if (!isFiniteNumber(fieldValue)) return `${key} must be a finite number.`;
	}

	const temperature = value.temperature;
	if (temperature !== undefined && (!isFiniteNumber(temperature) || temperature < 0 || temperature > 2)) {
		return "temperature must be between 0 and 2.";
	}
	const topP = value.topP;
	if (topP !== undefined && (!isFiniteNumber(topP) || topP < 0 || topP > 1)) {
		return "top_p must be between 0 and 1.";
	}
	const topK = value.topK;
	if (topK !== undefined && (!isFiniteNumber(topK) || !Number.isInteger(topK) || topK < 0)) {
		return "top_k must be an integer greater than or equal to 0.";
	}
	const minP = value.minP;
	if (minP !== undefined && (!isFiniteNumber(minP) || minP < 0 || minP > 1)) {
		return "min_p must be between 0 and 1.";
	}
	const repetitionPenalty = value.repetitionPenalty;
	if (repetitionPenalty !== undefined && (!isFiniteNumber(repetitionPenalty) || repetitionPenalty <= 0)) {
		return "repetition penalty must be greater than 0 (1 disables it).";
	}
	const presencePenalty = value.presencePenalty;
	if (presencePenalty !== undefined && (!isFiniteNumber(presencePenalty) || presencePenalty < -2 || presencePenalty > 2)) {
		return "presence_penalty must be between -2 and 2.";
	}
	const frequencyPenalty = value.frequencyPenalty;
	if (frequencyPenalty !== undefined && (!isFiniteNumber(frequencyPenalty) || frequencyPenalty < -2 || frequencyPenalty > 2)) {
		return "frequency_penalty must be between -2 and 2.";
	}
	return null;
}

export function validateModelProfile(value: unknown, controls?: ThinkingControls): string | null {
	if (!isRecord(value)) return "Profile must be an object.";
	if (typeof value.slug !== "string") return "Profile name must be a string.";

	const chatTemplateKwargs = value.chatTemplateKwargs ?? {};
	const slugError = validateProfileSlug(value.slug);
	if (slugError) return slugError;
	const chatError = validateChatTemplateKwargs(chatTemplateKwargs, controls);
	if (chatError) return chatError;
	const samplingError = validateProfileSampling(value.sampling);
	if (samplingError) return samplingError;
	if (hasOwn(value, "exposeAsModel") && typeof value.exposeAsModel !== "boolean") {
		return "exposeAsModel must be true or false.";
	}

	const hasThinking = Object.keys(chatTemplateKwargs as Record<string, unknown>).length > 0;
	const hasSampling = isRecord(value.sampling) && Object.keys(value.sampling).length > 0;
	if (!hasThinking && !hasSampling) return "Configure at least one thinking or sampling value.";
	return null;
}

export function profileModelId(baseModelId: string, slug: string): string {
	return `${baseModelId}@${slug}`;
}

export function repetitionPenaltyKeyForServer(serverType: string): RepetitionPenaltyWireKey {
	switch (serverType) {
		case "llama.cpp":
		case "LM Studio":
			return "repeat_penalty";
		case "Basalt":
		case "Splash":
		case "oMLX":
		case "vLLM":
		case "SGLang":
		case "Ollama":
		case "OpenAI-compatible":
		default:
			// Ollama gets no repetition field at all (see OPENAI_SAMPLING_ONLY).
			// Use the ecosystem's common extension key as a
			// best-effort fallback for unknown/OpenAI-compatible servers.
			return "repetition_penalty";
	}
}

/**
 * The wire key for `preserve_thinking` inside `chat_template_kwargs`.
 * Basalt reads `preserve_reasoning` and ignores `preserve_thinking` (verified 2026-12-17).
 * Splash accepts both top-level and `chat_template_kwargs.preserve_thinking` (not `preserve_reasoning`).
 */
export function preserveThinkingKeyForServer(serverType?: string): PreserveThinkingWireKey {
	return serverType === "Basalt" ? "preserve_reasoning" : "preserve_thinking";
}

/**
 * Engines whose OpenAI endpoint maps only `temperature`, `top_p`,
 * `presence_penalty` and `frequency_penalty`. They do not get `top_k`, `min_p`
 * or a repetition penalty. Ollama answered HTTP 200 for a request with those
 * fields (2026-11-27). That shows that it accepts them, not that it uses them.
 */
const OPENAI_SAMPLING_ONLY: ReadonlySet<string> = new Set(["Ollama"]);

export function buildProfileSamplingParams(
	sampling: ProfileSampling | undefined,
	repetitionPenaltyKey: RepetitionPenaltyWireKey = "repetition_penalty",
	serverType?: string,
): Record<string, unknown> {
	if (!sampling) return {};
	const extended = serverType === undefined || !OPENAI_SAMPLING_ONLY.has(serverType);
	const params: Record<string, unknown> = {};
	if (sampling.temperature !== undefined) params.temperature = sampling.temperature;
	if (sampling.topP !== undefined) params.top_p = sampling.topP;
	if (extended && sampling.topK !== undefined) params.top_k = sampling.topK;
	if (extended && sampling.minP !== undefined) params.min_p = sampling.minP;
	if (extended && sampling.repetitionPenalty !== undefined) params[repetitionPenaltyKey] = sampling.repetitionPenalty;
	if (sampling.presencePenalty !== undefined) params.presence_penalty = sampling.presencePenalty;
	if (sampling.frequencyPenalty !== undefined) params.frequency_penalty = sampling.frequencyPenalty;
	return params;
}

/** The thinking role of a preset: "off", "on", or an effort name. */
export type ThinkingProfileKind = string;

export interface ThinkingProfileRouteAnalysis {
	byKind: Record<ThinkingProfileKind, ModelProfile[]>;
	routes?: ThinkingProfileRoutes;
	issues: string[];
}

export function thinkingProfileKind(profile: ModelProfile): ThinkingProfileKind | undefined {
	const kwargs = profile.chatTemplateKwargs;
	if (kwargs?.enable_thinking === false) return "off";
	if (kwargs?.reasoning_effort !== undefined) return kwargs.reasoning_effort;
	if (kwargs?.enable_thinking === true) return "on";
	return undefined;
}

/**
 * Explain missing/ambiguous preset roles as well as returning a complete route.
 * `levelKinds` gives the preset kind that each pi level needs for this model.
 */
export function analyzeThinkingProfileRoutes(
	profiles: readonly ModelProfile[] | undefined,
	levelKinds: Record<ThinkingLevel, ThinkingProfileKind> = LEGACY_LEVEL_KINDS,
): ThinkingProfileRouteAnalysis {
	const kinds = [...new Set(THINKING_LEVELS.map((level) => levelKinds[level]))];
	const byKind: Record<ThinkingProfileKind, ModelProfile[]> = Object.fromEntries(kinds.map((kind) => [kind, []]));
	for (const profile of profiles ?? []) {
		if (validateModelProfile(profile) !== null) continue;
		const kind = thinkingProfileKind(profile);
		if (kind !== undefined && byKind[kind]) byKind[kind].push(profile);
	}
	const issues: string[] = [];
	for (const kind of kinds) {
		const matching = byKind[kind];
		if (matching.length === 0) issues.push(`missing ${kind}`);
		else if (matching.length > 1) issues.push(`ambiguous ${kind}: ${matching.map((profile) => profile.slug).join(", ")}`);
	}
	if (issues.length > 0) return { byKind, issues };
	return {
		byKind,
		issues,
		routes: Object.fromEntries(
			THINKING_LEVELS.map((level) => [level, byKind[levelKinds[level]][0]]),
		) as ThinkingProfileRoutes,
	};
}

/**
 * Build a complete native-level router when there is exactly one fixed profile
 * for each kind that the model needs. Sampling-only profiles are deliberately
 * ignored so they can themselves act as adaptive router aliases.
 */
export function resolveThinkingProfileRoutes(
	profiles: readonly ModelProfile[] | undefined,
	levelKinds: Record<ThinkingLevel, ThinkingProfileKind> = LEGACY_LEVEL_KINDS,
): ThinkingProfileRoutes | undefined {
	return analyzeThinkingProfileRoutes(profiles, levelKinds).routes;
}

export function routingLevelsFromProfiles(routes: ThinkingProfileRoutes): Record<ThinkingLevel, string> {
	return Object.fromEntries(THINKING_LEVELS.map((level) => [level, routes[level].slug])) as Record<ThinkingLevel, string>;
}

/** Validate an explicit adaptive alias and resolve every level to its preset. */
export function analyzeExplicitProfileRouting(
	value: unknown,
	profiles: readonly ModelProfile[] | undefined,
): ExplicitProfileRoutingAnalysis {
	const errors: string[] = [];
	if (!isRecord(value)) return { errors: ["Routing configuration must be an object."] };
	if (typeof value.enabled !== "boolean") errors.push("enabled must be true or false.");
	if (typeof value.aliasSlug !== "string") errors.push("Adaptive alias must be a string.");
	else {
		const slugError = validateProfileSlug(value.aliasSlug);
		if (slugError) errors.push(`Adaptive alias: ${slugError}`);
	}
	if (!isRecord(value.levels)) errors.push("Routing levels must be an object.");

	const validProfiles = (profiles ?? []).filter((profile) => validateModelProfile(profile) === null);
	const profilesBySlug = new Map<string, ModelProfile[]>();
	for (const profile of validProfiles) {
		const matching = profilesBySlug.get(profile.slug) ?? [];
		matching.push(profile);
		profilesBySlug.set(profile.slug, matching);
	}
	if (typeof value.aliasSlug === "string" && profilesBySlug.has(value.aliasSlug)) {
		errors.push(`Adaptive alias "${value.aliasSlug}" collides with a preset name.`);
	}

	const resolved = {} as ThinkingProfileRoutes;
	if (isRecord(value.levels)) {
		for (const key of Object.keys(value.levels)) {
			if (!(THINKING_LEVELS as readonly string[]).includes(key)) errors.push(`Unsupported Pi level: ${key}`);
		}
		for (const level of THINKING_LEVELS) {
			const slug = value.levels[level];
			if (typeof slug !== "string" || !slug) {
				errors.push(`Missing preset mapping for ${level}.`);
				continue;
			}
			const matching = profilesBySlug.get(slug) ?? [];
			if (matching.length === 0) errors.push(`${level} references missing preset "${slug}".`);
			else if (matching.length > 1) errors.push(`${level} references duplicate preset name "${slug}".`);
			else resolved[level] = matching[0];
		}
	}

	if (errors.length > 0) return { errors };
	return {
		errors,
		routing: value as unknown as ModelProfileRouting,
		routes: resolved,
	};
}

export interface LegacyProfileRoutingMigration {
	profiles: ModelProfile[];
	routing?: ModelProfileRouting;
	changed: boolean;
}

/** One-time conservative migration for the previously shipped implicit router. */
export function migrateLegacyProfileRouting(
	profiles: readonly ModelProfile[],
	existingRouting: unknown,
): LegacyProfileRoutingMigration {
	if (existingRouting !== undefined) return { profiles: [...profiles], changed: false };
	const routes = resolveThinkingProfileRoutes(profiles);
	if (!routes) return { profiles: [...profiles], changed: false };
	const adaptiveCandidates = profiles.filter(
		(profile) =>
			(profile.chatTemplateKwargs === undefined || Object.keys(profile.chatTemplateKwargs).length === 0) &&
			profile.sampling !== undefined,
	);
	if (adaptiveCandidates.length !== 1) return { profiles: [...profiles], changed: false };
	const adaptive = adaptiveCandidates[0];
	return {
		profiles: profiles.filter((profile) => profile !== adaptive),
		routing: {
			enabled: true,
			aliasSlug: adaptive.slug,
			levels: routingLevelsFromProfiles(routes),
		},
		changed: true,
	};
}

/**
 * Keep only the thinking values that the model accepts. A template gives an
 * error for an effort name that it does not know, so that value is not sent.
 * A model with no thinking control gets no thinking value, also no
 * `preserve_thinking`. When `controls.preserveThinking` is `false`, both
 * `preserve_thinking` and `preserve_reasoning` are stripped (for example
 * Gemma 4, where preserving thinking degrades multi-turn quality). With no
 * `controls`, the values go out as they are.
 */
export function filterChatTemplateKwargs(
	kwargs: ChatTemplateKwargs | undefined,
	controls: ThinkingControls | undefined,
): ChatTemplateKwargs {
	const next: ChatTemplateKwargs = { ...kwargs };
	if (!controls) return next;
	if (!controls.toggle && controls.efforts.length === 0) return {};
	if (!controls.toggle) delete next.enable_thinking;
	if (next.reasoning_effort !== undefined && !controls.efforts.includes(next.reasoning_effort)) {
		delete next.reasoning_effort;
	}
	if (controls.preserveThinking === false) {
		delete next.preserve_thinking;
		delete (next as Record<string, unknown>).preserve_reasoning;
	}
	return next;
}

export interface LevelParamOptions {
	repetitionPenaltyKey?: RepetitionPenaltyWireKey;
	thinkingTransport?: ThinkingTransport;
	/** The engine. It selects the accepted effort values and the sampling fields. */
	serverType?: string;
}

/**
 * The request fields of one preset: the sampling values and the thinking
 * values. The base model, a fixed alias and the adaptive alias all use this
 * one function, so the three send the same fields for the same preset.
 */
export function buildLevelParams(
	profile: Pick<ModelProfile, "chatTemplateKwargs" | "sampling">,
	controls: ThinkingControls | undefined,
	options: LevelParamOptions = {},
): Record<string, unknown> {
	const params = buildProfileSamplingParams(
		profile.sampling,
		options.repetitionPenaltyKey ?? "repetition_penalty",
		options.serverType,
	);
	const kwargs = filterChatTemplateKwargs(profile.chatTemplateKwargs, controls);
	if (options.thinkingTransport === "top-level") {
		// One field carries the switch and the effort. "Off" wins over an effort.
		let effort: string | undefined;
		if (kwargs.enable_thinking === false) effort = TOP_LEVEL_THINKING_OFF;
		else if (kwargs.reasoning_effort !== undefined) effort = topLevelEffort(kwargs.reasoning_effort, options.serverType);
		else if (kwargs.enable_thinking === true) effort = TOP_LEVEL_THINKING_ON;
		if (effort !== undefined) params.reasoning_effort = effort;
	} else if (Object.keys(kwargs).length > 0) {
		const wireKwargs: Record<string, unknown> = { ...kwargs };
		const preserveKey = preserveThinkingKeyForServer(options.serverType);
		if (preserveKey !== "preserve_thinking" && wireKwargs.preserve_thinking !== undefined) {
			wireKwargs[preserveKey] = wireKwargs.preserve_thinking;
			delete wireKwargs.preserve_thinking;
		}
		params.chat_template_kwargs = wireKwargs;
	}
	return params;
}

/**
 * Pi OpenAI-compatible `compat` defaults for a self-hosted local inference engine.
 * Disables cloud-only fields (`store`, `prompt_cache_key`, `prompt_cache_retention`)
 * everywhere and turns on engine-verified KV/session policies per server type.
 */
export interface LocalModelCompat {
	supportsStore: boolean;
	supportsLongCacheRetention: boolean;
	promptCacheKeyMode: "auto" | "disabled" | "enabled";
	sendSessionAffinityHeaders: boolean;
	sessionAffinityFormat?: "openai" | "openai-nosession" | "openrouter";
	supportsMidConvoSystemMessages: boolean;
	supportsMidConvoToolAdditions: boolean;
	[key: string]: unknown;
}

const BASE_LOCAL_MODEL_COMPAT: LocalModelCompat = {
	supportsStore: false,
	supportsLongCacheRetention: false,
	promptCacheKeyMode: "disabled",
	sendSessionAffinityHeaders: false,
	supportsMidConvoSystemMessages: false,
	supportsMidConvoToolAdditions: false,
};

export interface LocalModelCompatOptions {
	/** Whether Splash reported `later_system: "native" | "patched"` on `GET /status`. */
	laterSystem?: boolean;
}

/**
 * Build the Pi `compat` object for one local model based on its resolved engine
 * (`serverType`) and any explicit user overrides (`userCompat`, e.g. `provider.compat`).
 * Explicit user keys always win over engine defaults.
 */
export function localModelCompat(
	serverType: string | undefined,
	userCompat?: Record<string, unknown>,
	options?: LocalModelCompatOptions,
): LocalModelCompat {
	const engineDefaults: LocalModelCompat = { ...BASE_LOCAL_MODEL_COMPAT };
	if (serverType === "oMLX") {
		engineDefaults.supportsMidConvoSystemMessages = true;
		engineDefaults.supportsMidConvoToolAdditions = false;
	} else if (serverType === "Basalt") {
		engineDefaults.sendSessionAffinityHeaders = true;
		engineDefaults.sessionAffinityFormat = "openrouter";
	} else if (serverType === "Splash") {
		engineDefaults.supportsMidConvoSystemMessages = options?.laterSystem === true;
		engineDefaults.supportsMidConvoToolAdditions = false;
	}
	return { ...engineDefaults, ...(userCompat ?? {}) };
}

/**
 * Concise 1-line summary of the active local adapter compat policies for `/discover doctor`.
 */
export function describeLocalModelCompat(
	serverType: string | undefined,
	userCompat?: Record<string, unknown>,
	options?: LocalModelCompatOptions,
): string {
	const compat = localModelCompat(serverType, userCompat, options);
	const parts: string[] = [];
	if (compat.supportsMidConvoSystemMessages === true) parts.push("mid-convo system preserved");
	if (compat.supportsMidConvoToolAdditions === true) parts.push("mid-convo tools preserved");
	if (compat.sendSessionAffinityHeaders === true) {
		if (compat.sessionAffinityFormat === "openrouter") parts.push("x-session-id affinity");
		else if (typeof compat.sessionAffinityFormat === "string") parts.push(`session affinity (${compat.sessionAffinityFormat})`);
		else parts.push("session affinity");
	}
	if (compat.promptCacheKeyMode === "disabled" && !compat.supportsLongCacheRetention && !compat.supportsStore) {
		parts.push("cloud cache keys off");
	} else {
		if (compat.promptCacheKeyMode === "disabled") parts.push("cloud cache keys off");
		else parts.push(`prompt cache key ${String(compat.promptCacheKeyMode)}`);
		if (compat.supportsLongCacheRetention === true) parts.push("long cache retention on");
		if (compat.supportsStore === true) parts.push("store on");
	}
	return parts.join(" · ");
}

/** The `compat` of a model whose thinking values come only from this extension. */
export function extensionThinkingCompat(compat: Record<string, unknown> | undefined): Record<string, unknown> {
	return { ...compat, thinkingFormat: "chat-template", chatTemplateKwargs: {}, supportsReasoningEffort: false };
}

export function describeChatTemplateKwargs(kwargs: ChatTemplateKwargs | undefined): string {
	const values: string[] = [];
	if (kwargs?.enable_thinking !== undefined) values.push(`thinking ${kwargs.enable_thinking ? "on" : "off"}`);
	if (kwargs?.reasoning_effort !== undefined) values.push(`effort ${kwargs.reasoning_effort}`);
	if (kwargs?.preserve_thinking !== undefined) values.push(`preserve ${kwargs.preserve_thinking ? "on" : "off"}`);
	return values.join(" · ");
}

export function describeProfileSampling(
	sampling: ProfileSampling | undefined,
	repetitionPenaltyKey: RepetitionPenaltyWireKey = "repetition_penalty",
	serverType?: string,
): string {
	return Object.entries(buildProfileSamplingParams(sampling, repetitionPenaltyKey, serverType))
		.map(([key, value]) => `${key} ${value}`)
		.join(" · ");
}

/** A preset with a fixed thinking state offers one pi level only. */
function fixedThinkingLevelMap(kwargs: ChatTemplateKwargs, base: ProfileCapableModel): ThinkingLevelMap | undefined {
	const { enable_thinking, reasoning_effort } = kwargs;
	if (enable_thinking === false) return undefined;
	const locked: ThinkingLevel | undefined =
		reasoning_effort !== undefined
			? (THINKING_LEVELS as readonly string[]).includes(reasoning_effort)
				? (reasoning_effort as ThinkingLevel)
				: "high"
			: enable_thinking === true
				? "high"
				: undefined;
	if (locked === undefined) return base.thinkingLevelMap;
	// pi has no generic on/off reasoning level. One visible level makes sure that
	// the UI does not show an effort that the preset does not send.
	return Object.fromEntries(
		THINKING_LEVELS.map((level) => [level, level === locked ? level : null]),
	) as ThinkingLevelMap;
}

/**
 * Add selectable alias models for valid profiles. The alias remains Pi's model
 * identity while samplingParams rewrites the OpenAI-compatible request to the
 * real server model and the profile's fixed thinking/sampling values.
 */
export function expandModelProfiles<T extends ProfileCapableModel>(
	baseModels: readonly T[],
	profilesByModel: Record<string, ModelProfile[]> | undefined,
	options: ProfileExpansionOptions = {},
): ProfileExpansion<T> {
	const models = baseModels.map((model) => ({ ...model })) as Array<T & ProfileCapableModel>;
	const warnings: string[] = [];
	const usedModelIds = new Set(baseModels.map((model) => model.id));
	const baseModelIds = new Set(usedModelIds);
	const levelOptions: LevelParamOptions = {
		repetitionPenaltyKey: options.repetitionPenaltyKey ?? "repetition_penalty",
		thinkingTransport: options.thinkingTransport,
		serverType: options.serverType,
	};
	let profileCount = 0;

	for (const base of baseModels) {
		const plan = options.plans?.get(base.id);
		const modelLevelOptions = options.levelOptionsByModel?.get(base.id) ?? levelOptions;
		const rawProfiles: unknown = profilesByModel?.[base.id];
		if (rawProfiles === undefined) continue;
		if (!Array.isArray(rawProfiles)) {
			warnings.push(`Profiles for "${base.id}" are not an array and were skipped.`);
			continue;
		}

		for (const rawProfile of rawProfiles) {
			const error = validateModelProfile(rawProfile);
			if (error) {
				warnings.push(`Invalid profile for "${base.id}": ${error}`);
				continue;
			}
			const profile = rawProfile as ModelProfile;
			if (profile.exposeAsModel === false) continue;
			const aliasId = profileModelId(base.id, profile.slug);
			if (usedModelIds.has(aliasId)) {
				warnings.push(`Profile "${aliasId}" collides with another model and was skipped.`);
				continue;
			}

			// The alias shows what it sends. A value that the model does not accept is not sent.
			const kwargs = filterChatTemplateKwargs(profile.chatTemplateKwargs, plan?.controls);
			const hasThinkingValues = Object.keys(profile.chatTemplateKwargs ?? {}).length > 0;
			const enabled = kwargs.enable_thinking;
			const effort = kwargs.reasoning_effort;
			const reasoning = hasThinkingValues
				? enabled === false || effort === "none"
					? false
					: enabled === true || effort !== undefined
						? true
						: base.reasoning
				: base.reasoning;
			const profileModel = {
				...base,
				id: aliasId,
				name: `${base.name} (${profile.slug})`,
				reasoning,
				thinkingLevelMap: hasThinkingValues
					? reasoning
						? fixedThinkingLevelMap(kwargs, base)
						: undefined
					: base.thinkingLevelMap,
				compat: hasThinkingValues || plan ? extensionThinkingCompat(base.compat) : base.compat,
				samplingParams: {
					...base.samplingParams,
					model: base.id,
					...buildLevelParams(profile, plan?.controls, modelLevelOptions),
				},
				// A preset with thinking values is fixed at each level. A sampling-only
				// preset keeps the thinking of the base model at each level.
				samplingParamsByThinkingLevel: hasThinkingValues ? undefined : plan?.levelParams,
			} as T & ProfileCapableModel;

			models.push(profileModel);
			usedModelIds.add(aliasId);
			profileCount++;
		}
	}

	for (const [modelId, rawProfiles] of Object.entries(profilesByModel ?? {})) {
		if (!baseModelIds.has(modelId) && Array.isArray(rawProfiles) && rawProfiles.length > 0) {
			warnings.push(`Profiles for missing model "${modelId}" were retained but not registered.`);
		}
	}

	return { models, profileCount, warnings };
}

export interface AdaptiveRouterExpansion<T extends ProfileCapableModel> {
	models: Array<T & ProfileCapableModel>;
	routerCount: number;
	warnings: string[];
	/** The preset of each pi level, for the footer label. The request fields are on the model. */
	runtimeRoutes: Map<string, ThinkingProfileRoutes>;
}

/** Add only explicitly enabled adaptive aliases; base and preset aliases are untouched. */
export function expandAdaptiveProfileRouters<T extends ProfileCapableModel>(
	baseModels: readonly T[],
	profilesByModel: Record<string, ModelProfile[]> | undefined,
	routingByModel: Record<string, ModelProfileRouting> | undefined,
	options: ProfileExpansionOptions = {},
): AdaptiveRouterExpansion<T> {
	const models = baseModels.map((model) => ({ ...model })) as Array<T & ProfileCapableModel>;
	const warnings: string[] = [];
	const runtimeRoutes = new Map<string, ThinkingProfileRoutes>();
	const usedModelIds = new Set(baseModels.map((model) => model.id));
	const levelOptions: LevelParamOptions = {
		repetitionPenaltyKey: options.repetitionPenaltyKey ?? "repetition_penalty",
		thinkingTransport: options.thinkingTransport,
		serverType: options.serverType,
	};
	let routerCount = 0;

	for (const base of baseModels) {
		const rawRouting: unknown = routingByModel?.[base.id];
		if (rawRouting === undefined) continue;
		const profiles = Array.isArray(profilesByModel?.[base.id]) ? profilesByModel?.[base.id] : [];
		const analysis = analyzeExplicitProfileRouting(rawRouting, profiles);
		if (analysis.errors.length > 0) {
			warnings.push(`Invalid adaptive routing for "${base.id}": ${analysis.errors.join(" ")}`);
			continue;
		}
		if (!analysis.routing?.enabled || !analysis.routes) continue;
		const aliasId = profileModelId(base.id, analysis.routing.aliasSlug);
		if (usedModelIds.has(aliasId)) {
			warnings.push(`Adaptive alias "${aliasId}" collides with another model and was skipped.`);
			continue;
		}
		const plan = options.plans?.get(base.id);
		const modelLevelOptions = options.levelOptionsByModel?.get(base.id) ?? levelOptions;
		const routes = analysis.routes;
		// A model with no thinking control keeps the reasoning flag of the base model and offers "off" only.
		const noControl = plan !== undefined && !plan.controls.toggle && plan.controls.efforts.length === 0;
		models.push({
			...base,
			id: aliasId,
			name: `${base.name} (${analysis.routing.aliasSlug}; adaptive)`,
			reasoning: noControl ? base.reasoning : true,
			thinkingLevelMap: noControl ? undefined : { ...(plan?.thinkingLevelMap ?? LEGACY_THINKING_LEVEL_MAP) },
			compat: extensionThinkingCompat(base.compat),
			samplingParams: { ...base.samplingParams, model: base.id },
			samplingParamsByThinkingLevel: Object.fromEntries(
				THINKING_LEVELS.map((level) => [level, buildLevelParams(routes[level], plan?.controls, modelLevelOptions)]),
			),
		} as T & ProfileCapableModel);
		usedModelIds.add(aliasId);
		runtimeRoutes.set(aliasId, routes);
		routerCount++;
	}

	for (const modelId of Object.keys(routingByModel ?? {})) {
		if (!baseModels.some((model) => model.id === modelId)) {
			warnings.push(`Adaptive routing for missing model "${modelId}" was retained but not registered.`);
		}
	}
	return { models, routerCount, warnings, runtimeRoutes };
}

// ---------------------------------------------------------------------------
// 1-click preset recipes for coding agents
// ---------------------------------------------------------------------------

export type PresetRecipeId = "strict-json" | "fast-subagent" | "deep-architect";

export interface PresetRecipe {
	id: PresetRecipeId;
	label: string;
	description: string;
}

export const PRESET_RECIPES: readonly PresetRecipe[] = [
	{
		id: "strict-json",
		label: "Strict JSON",
		description: "Low temperature (0.2) with thinking off for deterministic structured output and tool calls.",
	},
	{
		id: "fast-subagent",
		label: "Fast Subagent",
		description: "Thinking off (or lowest effort) for quick, low-latency subagent turns.",
	},
	{
		id: "deep-architect",
		label: "Deep Architect",
		description: "Highest supported thinking effort with reasoning preserved when supported.",
	},
];

function uniquePresetSlug(baseSlug: string, existingSlugs: readonly string[]): string {
	const taken = new Set(existingSlugs);
	if (!taken.has(baseSlug)) return baseSlug;
	for (let suffix = 2; ; suffix++) {
		const candidate = `${baseSlug}-${suffix}`;
		if (!taken.has(candidate)) return candidate;
	}
}

function cloneValidSampling(sampling: ProfileSampling | undefined): ProfileSampling | undefined {
	if (!sampling) return undefined;
	const cleaned: ProfileSampling = {};
	if (sampling.temperature !== undefined) cleaned.temperature = sampling.temperature;
	if (sampling.topP !== undefined) cleaned.topP = sampling.topP;
	if (sampling.topK !== undefined) cleaned.topK = sampling.topK;
	if (sampling.minP !== undefined) cleaned.minP = sampling.minP;
	if (sampling.repetitionPenalty !== undefined) cleaned.repetitionPenalty = sampling.repetitionPenalty;
	if (sampling.presencePenalty !== undefined) cleaned.presencePenalty = sampling.presencePenalty;
	if (sampling.frequencyPenalty !== undefined) cleaned.frequencyPenalty = sampling.frequencyPenalty;
	if (Object.keys(cleaned).length === 0) return undefined;
	return validateProfileSampling(cleaned) === null ? cleaned : undefined;
}

function lowestAcceptedEffort(efforts: readonly string[]): string | undefined {
	if (efforts.length === 0) return undefined;
	if (efforts.includes("none")) return "none";
	const scale: readonly string[] = KNOWN_REASONING_EFFORTS;
	let best = efforts[0];
	let bestIdx = scale.indexOf(best);
	for (const effort of efforts.slice(1)) {
		const idx = scale.indexOf(effort);
		if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
			best = effort;
			bestIdx = idx;
		}
	}
	return best;
}

function highestAcceptedEffort(efforts: readonly string[]): string | undefined {
	const active = efforts.filter((effort) => effort !== "none");
	if (active.length === 0) return undefined;
	const scale: readonly string[] = KNOWN_REASONING_EFFORTS;
	let best = active[active.length - 1];
	let bestIdx = scale.indexOf(best);
	for (const effort of active) {
		const idx = scale.indexOf(effort);
		if (idx !== -1 && (bestIdx === -1 || idx > bestIdx)) {
			best = effort;
			bestIdx = idx;
		}
	}
	return best;
}

function lowThinkingKwargs(controls: ThinkingControls | undefined): ChatTemplateKwargs | undefined {
	if (controls === undefined) return { enable_thinking: false };
	if (controls.toggle) return { enable_thinking: false };
	const lowest = lowestAcceptedEffort(controls.efforts);
	if (lowest !== undefined) return { reasoning_effort: lowest };
	return undefined;
}

function deepThinkingKwargs(controls: ThinkingControls | undefined): ChatTemplateKwargs | undefined {
	if (controls === undefined) return { enable_thinking: true, reasoning_effort: "high" };
	const kwargs: ChatTemplateKwargs = {};
	if (controls.toggle) kwargs.enable_thinking = true;
	const highest = highestAcceptedEffort(controls.efforts);
	if (highest !== undefined) kwargs.reasoning_effort = highest;
	if (controls.preserveThinking === true && (controls.toggle || highest !== undefined)) {
		kwargs.preserve_thinking = true;
	}
	return Object.keys(kwargs).length > 0 ? kwargs : undefined;
}

/**
 * Build a ready-to-save `ModelProfile` from a named coding-agent recipe, tailored
 * to the model's `ThinkingControls` and guaranteed to allocate a free slug and
 * pass `validateModelProfile(profile, controls) === null`.
 */
export function buildRecipePreset(
	recipeId: PresetRecipeId,
	controls: ThinkingControls | undefined,
	existingSlugs: readonly string[],
	fallbackSampling?: ProfileSampling,
): ModelProfile {
	const slug = uniquePresetSlug(recipeId, existingSlugs);
	let sampling: ProfileSampling;
	let chatTemplateKwargs: ChatTemplateKwargs | undefined;

	if (recipeId === "strict-json") {
		sampling = { temperature: 0.2, topP: 0.9 };
		chatTemplateKwargs = lowThinkingKwargs(controls);
	} else if (recipeId === "fast-subagent") {
		sampling = cloneValidSampling(fallbackSampling) ?? { temperature: 0.6, topP: 0.85 };
		chatTemplateKwargs = lowThinkingKwargs(controls);
	} else {
		sampling = cloneValidSampling(fallbackSampling) ?? { temperature: 1.0, topP: 0.95 };
		chatTemplateKwargs = deepThinkingKwargs(controls);
	}

	const profile: ModelProfile = {
		slug,
		...(chatTemplateKwargs ? { chatTemplateKwargs } : {}),
		sampling,
		exposeAsModel: true,
	};
	return profile;
}
