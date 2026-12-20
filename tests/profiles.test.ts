import assert from "node:assert/strict";
import test from "node:test";
import {
	analyzeExplicitProfileRouting,
	analyzeThinkingProfileRoutes,
	buildLevelParams,
	buildProfileSamplingParams,
	buildRecipePreset,
	describeLocalModelCompat,
	describeProfileSampling,
	expandAdaptiveProfileRouters,
	expandModelProfiles,
	extensionThinkingCompat,
	localModelCompat,
	migrateLegacyProfileRouting,
	PRESET_RECIPES,
	preserveThinkingKeyForServer,
	profileModelId,
	filterChatTemplateKwargs,
	LEGACY_THINKING_LEVEL_MAP,
	repetitionPenaltyKeyForServer,
	THINKING_LEVELS,
	TOP_LEVEL_EFFORTS,
	TOP_LEVEL_THINKING_ON,
	topLevelEffort,
	validateChatTemplateKwargs,
	validateModelProfile,
	validateProfileSampling,
	validateProfileSlug,
	type LocalModelCompat,
	type ModelProfile,
	type ModelProfileRouting,
	type ModelThinkingPlan,
	type PresetRecipeId,
	type ThinkingControls,
} from "../extensions/profiles.ts";

const baseModel = {
	id: "Qwen3.8-27B",
	name: "Qwen3.8-27B",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 262_144,
	maxTokens: 32_768,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	compat: { thinkingFormat: "qwen-chat-template" },
};

const qwen38Controls: ThinkingControls = { toggle: true, efforts: ["low", "medium", "xhigh"], preserveThinking: true };
const toggleOnlyControls: ThinkingControls = { toggle: true, efforts: [], preserveThinking: false };
const effortOnlyControls: ThinkingControls = {
	toggle: false,
	efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
	preserveThinking: false,
};

test("validates profile names and the supported kwargs", () => {
	assert.equal(validateProfileSlug("xhigh"), null);
	assert.equal(validateProfileSlug("coding.fast_2"), null);
	assert.match(validateProfileSlug("bad name") ?? "", /letters, numbers/);

	assert.equal(
		validateChatTemplateKwargs({
			enable_thinking: true,
			reasoning_effort: "xhigh",
			preserve_thinking: false,
		}),
		null,
	);
	// With no model profile, each known effort name is allowed.
	assert.equal(validateChatTemplateKwargs({ reasoning_effort: "high" }), null);
	assert.match(validateChatTemplateKwargs({ reasoning_effort: "ultra" }) ?? "", /none, minimal, low, medium, high, xhigh, max/);
	// With a model profile, only the values that the model accepts are allowed.
	assert.match(validateChatTemplateKwargs({ reasoning_effort: "high" }, qwen38Controls) ?? "", /low, medium, xhigh/);
	assert.equal(validateChatTemplateKwargs({ reasoning_effort: "xhigh" }, qwen38Controls), null);
	assert.match(validateChatTemplateKwargs({ reasoning_effort: "low" }, toggleOnlyControls) ?? "", /does not read reasoning_effort/);
	assert.match(validateChatTemplateKwargs({ enable_thinking: true }, effortOnlyControls) ?? "", /no enable_thinking switch/);
	assert.equal(validateChatTemplateKwargs({ reasoning_effort: "none" }, effortOnlyControls), null);
	assert.equal(validateChatTemplateKwargs({ enable_thinking: false, reasoning_effort: "low" }), null);
	assert.equal(validateChatTemplateKwargs({}), null);
	assert.match(validateChatTemplateKwargs({ temperature: 0.2 }) ?? "", /Unsupported/);
	assert.match(validateModelProfile({ slug: "empty", chatTemplateKwargs: {} }) ?? "", /at least one/);
	assert.equal(
		validateModelProfile({ slug: "low", chatTemplateKwargs: { reasoning_effort: "low" } }),
		null,
	);
});

test("the legacy level map offers all seven pi levels with the Qwen 3.8 efforts", () => {
	assert.deepEqual(LEGACY_THINKING_LEVEL_MAP, {
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "xhigh",
		xhigh: "xhigh",
		max: "xhigh",
	});
});

test("a value that the model does not accept is not sent", () => {
	assert.deepEqual(
		filterChatTemplateKwargs({ enable_thinking: true, reasoning_effort: "high", preserve_thinking: false }, qwen38Controls),
		{ enable_thinking: true, preserve_thinking: false },
	);
	assert.deepEqual(filterChatTemplateKwargs({ enable_thinking: true, reasoning_effort: "low" }, toggleOnlyControls), {
		enable_thinking: true,
	});
	assert.deepEqual(filterChatTemplateKwargs({ enable_thinking: true, reasoning_effort: "max" }, effortOnlyControls), {
		reasoning_effort: "max",
	});
	// With no model profile, the values go out as they are.
	assert.deepEqual(filterChatTemplateKwargs({ enable_thinking: true, reasoning_effort: "high" }, undefined), {
		enable_thinking: true,
		reasoning_effort: "high",
	});
});

test("one function builds the request fields of a preset for each server type", () => {
	const preset: ModelProfile = {
		slug: "thinking-low",
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "low" },
		sampling: { temperature: 1, repetitionPenalty: 1.1 },
	};
	assert.deepEqual(buildLevelParams(preset, qwen38Controls), {
		temperature: 1,
		repetition_penalty: 1.1,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" },
	});
	assert.deepEqual(buildLevelParams(preset, toggleOnlyControls, { repetitionPenaltyKey: "repeat_penalty" }), {
		temperature: 1,
		repeat_penalty: 1.1,
		chat_template_kwargs: { enable_thinking: true },
	});
	// Ollama and LM Studio take no chat_template_kwargs on /v1.
	assert.deepEqual(buildLevelParams(preset, undefined, { thinkingTransport: "top-level" }), {
		temperature: 1,
		repetition_penalty: 1.1,
		reasoning_effort: "low",
	});
	assert.deepEqual(
		buildLevelParams({ chatTemplateKwargs: { enable_thinking: false } }, undefined, { thinkingTransport: "top-level" }),
		{ reasoning_effort: "none" },
	);
	assert.deepEqual(buildLevelParams({ sampling: { topK: 20 } }, qwen38Controls), { top_k: 20 });
});

test("the preset roles follow the level kinds of the model", () => {
	const gemma: ModelProfile[] = [
		{ slug: "instruct", chatTemplateKwargs: { enable_thinking: false } },
		{ slug: "thinking", chatTemplateKwargs: { enable_thinking: true } },
	];
	const kinds = { off: "off", minimal: "on", low: "on", medium: "on", high: "on", xhigh: "on", max: "on" };
	const analysis = analyzeThinkingProfileRoutes(gemma, kinds);
	assert.deepEqual(analysis.issues, []);
	assert.equal(analysis.routes?.off.slug, "instruct");
	assert.equal(analysis.routes?.max.slug, "thinking");
	// The legacy kinds need off, low, medium and xhigh.
	assert.deepEqual(analyzeThinkingProfileRoutes(gemma).issues, ["missing low", "missing medium", "missing xhigh"]);
});

const routedProfiles: ModelProfile[] = [
	{ slug: "instruct", chatTemplateKwargs: { enable_thinking: false }, sampling: { temperature: 0.7 } },
	{ slug: "thinking-low", chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "low" }, sampling: { topP: 0.95 } },
	{ slug: "thinking-low-creative", chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "low" }, sampling: { temperature: 1.2 } },
	{ slug: "thinking-medium", chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "medium" }, sampling: { topP: 0.95, presencePenalty: 0 } },
	{ slug: "thinking-xhigh", chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "xhigh" }, sampling: { topP: 0.95 } },
];

const explicitRouting: ModelProfileRouting = {
	enabled: true,
	aliasSlug: "adaptive",
	levels: {
		off: "instruct",
		minimal: "thinking-low",
		low: "thinking-low-creative",
		medium: "thinking-medium",
		high: "thinking-xhigh",
		xhigh: "thinking-xhigh",
		max: "thinking-xhigh",
	},
};

test("explicit routing permits duplicate-effort presets and resolves all seven levels", () => {
	const analysis = analyzeExplicitProfileRouting(explicitRouting, routedProfiles);
	assert.deepEqual(analysis.errors, []);
	assert.ok(analysis.routes);
	assert.equal(analysis.routes.minimal.slug, "thinking-low");
	assert.equal(analysis.routes.low.slug, "thinking-low-creative");
	assert.equal(analysis.routes.medium.slug, "thinking-medium");

});

test("explicit routing reports missing references and alias collisions", () => {
	const missing = analyzeExplicitProfileRouting(
		{ ...explicitRouting, aliasSlug: "instruct", levels: { ...explicitRouting.levels, max: "missing" } },
		routedProfiles,
	);
	assert.ok(missing.errors.some((error) => error.includes("collides")));
	assert.ok(missing.errors.some((error) => error.includes('max references missing preset "missing"')));
});

test("conservatively migrates the one legacy adaptive sampling alias", () => {
	const legacy = [
		...routedProfiles.filter((profile) => profile.slug !== "thinking-low-creative"),
		{ slug: "thinking", sampling: { temperature: 1 } },
	];
	const migration = migrateLegacyProfileRouting(legacy, undefined);
	assert.equal(migration.changed, true);
	assert.equal(migration.routing?.aliasSlug, "thinking");
	assert.equal(migration.routing?.levels.off, "instruct");
	assert.equal(migration.routing?.levels.medium, "thinking-medium");
	assert.equal(migration.profiles.some((profile) => profile.slug === "thinking"), false);
	assert.equal(migrateLegacyProfileRouting(legacy, explicitRouting).changed, false);
});

test("validates all supported sampling values and ranges", () => {
	assert.equal(
		validateProfileSampling({
			temperature: 0,
			topP: 1,
			topK: 0,
			minP: 0,
			repetitionPenalty: 1,
			presencePenalty: -2,
			frequencyPenalty: 2,
		}),
		null,
	);
	assert.match(validateProfileSampling({ temperature: 2.1 }) ?? "", /between 0 and 2/);
	assert.match(validateProfileSampling({ topP: -0.1 }) ?? "", /top_p/);
	assert.match(validateProfileSampling({ topK: 2.5 }) ?? "", /integer/);
	assert.match(validateProfileSampling({ minP: 1.1 }) ?? "", /min_p/);
	assert.match(validateProfileSampling({ repetitionPenalty: 0 }) ?? "", /greater than 0/);
	assert.match(validateProfileSampling({ presencePenalty: 2.1 }) ?? "", /presence_penalty/);
	assert.match(validateProfileSampling({ frequencyPenalty: -2.1 }) ?? "", /frequency_penalty/);
	assert.match(validateProfileSampling({ seed: 1 }) ?? "", /Unsupported/);
});

test("expands profiles into inherited aliases with exact request overrides", () => {
	const profile: ModelProfile = {
		slug: "xhigh",
		chatTemplateKwargs: {
			enable_thinking: true,
			reasoning_effort: "xhigh",
			preserve_thinking: false,
		},
		sampling: {
			temperature: 0.7,
			topP: 0.9,
			topK: 20,
			minP: 0.05,
			repetitionPenalty: 1.05,
			presencePenalty: 0.2,
			frequencyPenalty: -0.1,
		},
	};
	const result = expandModelProfiles([baseModel], { [baseModel.id]: [profile] });

	assert.equal(result.profileCount, 1);
	assert.deepEqual(result.warnings, []);
	assert.equal(result.models.length, 2);
	assert.deepEqual(result.models[0], baseModel);
	const alias = result.models[1];
	assert.equal(alias.id, "Qwen3.8-27B@xhigh");
	assert.equal(alias.name, "Qwen3.8-27B (xhigh)");
	assert.equal(alias.contextWindow, baseModel.contextWindow);
	assert.deepEqual(alias.input, baseModel.input);
	assert.equal(alias.reasoning, true);
	assert.deepEqual(alias.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: "xhigh",
		max: null,
	});
	assert.deepEqual(alias.compat, {
		thinkingFormat: "chat-template",
		chatTemplateKwargs: {},
		supportsReasoningEffort: false,
	});
	assert.deepEqual(alias.samplingParams, {
		model: "Qwen3.8-27B",
		temperature: 0.7,
		top_p: 0.9,
		top_k: 20,
		min_p: 0.05,
		repetition_penalty: 1.05,
		presence_penalty: 0.2,
		frequency_penalty: -0.1,
		chat_template_kwargs: profile.chatTemplateKwargs,
	});
});

test("registers only an explicit adaptive alias and leaves base/fixed aliases untouched", () => {
	const profiles = routedProfiles.map((profile) =>
		profile.slug === "thinking-low-creative" ? { ...profile, exposeAsModel: false } : profile,
	);
	const fixed = expandModelProfiles([baseModel], { [baseModel.id]: profiles });
	assert.equal(fixed.models[0].id, baseModel.id);
	assert.equal(fixed.models.some((model) => model.id === `${baseModel.id}@thinking-low-creative`), false);
	assert.equal(fixed.models.some((model) => model.id === `${baseModel.id}@adaptive`), false);

	const adaptive = expandAdaptiveProfileRouters(
		fixed.models,
		{ [baseModel.id]: profiles },
		{ [baseModel.id]: explicitRouting },
	);
	assert.deepEqual(adaptive.warnings, []);
	assert.equal(adaptive.routerCount, 1);
	assert.equal(adaptive.models[0].id, baseModel.id);
	assert.deepEqual(adaptive.models.find((model) => model.id === `${baseModel.id}@instruct`), fixed.models.find((model) => model.id === `${baseModel.id}@instruct`));
	const router = adaptive.models.find((model) => model.id === `${baseModel.id}@adaptive`);
	assert.ok(router);
	assert.equal(router.name, "Qwen3.8-27B (adaptive; adaptive)");
	assert.deepEqual(router.samplingParams, { model: baseModel.id });
	assert.deepEqual(adaptive.runtimeRoutes.get(`${baseModel.id}@adaptive`)?.low, profiles[2]);
	// The request fields of each level are on the model. pi merges them last into the request.
	assert.deepEqual(router.compat, { thinkingFormat: "chat-template", chatTemplateKwargs: {}, supportsReasoningEffort: false });
	assert.deepEqual(router.thinkingLevelMap, LEGACY_THINKING_LEVEL_MAP);
	assert.deepEqual(router.samplingParamsByThinkingLevel?.off, {
		temperature: 0.7,
		chat_template_kwargs: { enable_thinking: false },
	});
	assert.deepEqual(router.samplingParamsByThinkingLevel?.low, {
		temperature: 1.2,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" },
	});
	assert.deepEqual(router.samplingParamsByThinkingLevel?.max, {
		top_p: 0.95,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh" },
	});
});

test("aliases follow the thinking plan of the model", () => {
	const plan: ModelThinkingPlan = {
		controls: toggleOnlyControls,
		thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
		levelParams: {
			off: { chat_template_kwargs: { enable_thinking: false } },
			minimal: { chat_template_kwargs: { enable_thinking: true } },
			low: { chat_template_kwargs: { enable_thinking: true } },
			medium: { chat_template_kwargs: { enable_thinking: true } },
			high: { chat_template_kwargs: { enable_thinking: true } },
			xhigh: { chat_template_kwargs: { enable_thinking: true } },
			max: { chat_template_kwargs: { enable_thinking: true } },
		},
	};
	const base = { ...baseModel, id: "gemma-4-e4b", name: "gemma-4-e4b", thinkingLevelMap: plan.thinkingLevelMap, samplingParamsByThinkingLevel: plan.levelParams };
	const profiles: ModelProfile[] = [
		{ slug: "instruct", chatTemplateKwargs: { enable_thinking: false }, sampling: { topK: 64 } },
		// The model does not read reasoning_effort, so the effort is not sent.
		{ slug: "thinking", chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "low" }, sampling: { topK: 64 } },
		{ slug: "creative", sampling: { temperature: 1.3 } },
	];
	const options = { plans: new Map([[base.id, plan]]) };
	const fixed = expandModelProfiles([base], { [base.id]: profiles }, options);
	const thinking = fixed.models.find((model) => model.id === "gemma-4-e4b@thinking");
	assert.deepEqual(thinking?.samplingParams, { model: base.id, top_k: 64, chat_template_kwargs: { enable_thinking: true } });
	assert.equal(thinking?.samplingParamsByThinkingLevel, undefined);
	assert.equal(thinking?.thinkingLevelMap?.high, "high");
	assert.equal(thinking?.thinkingLevelMap?.low, null);
	// A sampling-only preset keeps the thinking of the base model at each level.
	const creative = fixed.models.find((model) => model.id === "gemma-4-e4b@creative");
	assert.deepEqual(creative?.samplingParams, { model: base.id, temperature: 1.3 });
	assert.deepEqual(creative?.samplingParamsByThinkingLevel, plan.levelParams);
	assert.deepEqual(creative?.thinkingLevelMap, plan.thinkingLevelMap);

	const routing: ModelProfileRouting = {
		enabled: true,
		aliasSlug: "adaptive",
		levels: { off: "instruct", minimal: "thinking", low: "thinking", medium: "thinking", high: "thinking", xhigh: "thinking", max: "thinking" },
	};
	const adaptive = expandAdaptiveProfileRouters(fixed.models, { [base.id]: profiles }, { [base.id]: routing }, options);
	const router = adaptive.models.find((model) => model.id === "gemma-4-e4b@adaptive");
	// Shift-Tab offers only the real levels of the model: off and on.
	assert.deepEqual(router?.thinkingLevelMap, plan.thinkingLevelMap);
	assert.deepEqual(router?.samplingParamsByThinkingLevel?.high, { top_k: 64, chat_template_kwargs: { enable_thinking: true } });
	assert.deepEqual(router?.samplingParamsByThinkingLevel?.off, { top_k: 64, chat_template_kwargs: { enable_thinking: false } });
});

test("no thinking control: a stored fixed preset and a stored routing send no thinking field", () => {
	const none: ThinkingControls = { toggle: false, efforts: [], preserveThinking: false };
	const plan: ModelThinkingPlan = {
		controls: none,
		thinkingLevelMap: {},
		levelParams: Object.fromEntries(THINKING_LEVELS.map((level) => [level, {}])) as ModelThinkingPlan["levelParams"],
	};
	const base = {
		...baseModel,
		id: "inkling-2-mini:latest",
		name: "inkling-2-mini:latest",
		reasoning: false,
		compat: { thinkingFormat: "chat-template", chatTemplateKwargs: {}, supportsReasoningEffort: false },
		samplingParamsByThinkingLevel: Object.fromEntries(THINKING_LEVELS.map((level) => [level, { temperature: 1 }])),
	};
	// Presets from an older version: each value is one that Ollama refuses with HTTP 400 for this model.
	const profiles: ModelProfile[] = [
		{ slug: "thinking-high", chatTemplateKwargs: { reasoning_effort: "high", preserve_thinking: true }, sampling: { temperature: 1 } },
		{ slug: "instruct", chatTemplateKwargs: { enable_thinking: false }, sampling: { temperature: 0.7 } },
		{ slug: "thinking-xhigh", chatTemplateKwargs: { reasoning_effort: "xhigh" } },
	];
	for (const thinkingTransport of ["top-level", "chat-template"] as const) {
		const options = { plans: new Map([[base.id, plan]]), thinkingTransport, serverType: "Ollama" };
		const fixed = expandModelProfiles([base], { [base.id]: profiles }, options);
		const high = fixed.models.find((model) => model.id === "inkling-2-mini:latest@thinking-high");
		assert.deepEqual(high?.samplingParams, { model: base.id, temperature: 1 }, thinkingTransport);
		assert.equal(high?.reasoning, false);
		assert.equal(high?.thinkingLevelMap, undefined);
		assert.equal(fixed.models.find((model) => model.id === "inkling-2-mini:latest@instruct")?.samplingParams?.reasoning_effort, undefined);

		const routing: ModelProfileRouting = {
			enabled: true,
			aliasSlug: "adaptive",
			levels: { off: "instruct", minimal: "thinking-high", low: "thinking-high", medium: "thinking-high", high: "thinking-high", xhigh: "thinking-xhigh", max: "thinking-xhigh" },
		};
		const adaptive = expandAdaptiveProfileRouters(fixed.models, { [base.id]: profiles }, { [base.id]: routing }, options);
		const router = adaptive.models.find((model) => model.id === "inkling-2-mini:latest@adaptive");
		assert.equal(router?.reasoning, false);
		assert.equal(router?.thinkingLevelMap, undefined);
		for (const level of THINKING_LEVELS) {
			const params: Record<string, unknown> = router?.samplingParamsByThinkingLevel?.[level] ?? {};
			assert.equal("reasoning_effort" in params || "chat_template_kwargs" in params, false, `${thinkingTransport} ${level}`);
		}
		assert.deepEqual(router?.samplingParamsByThinkingLevel?.high, { temperature: 1 });
		assert.deepEqual(router?.samplingParamsByThinkingLevel?.off, { temperature: 0.7 });
	}
	assert.deepEqual(filterChatTemplateKwargs({ enable_thinking: true, reasoning_effort: "high", preserve_thinking: true }, none), {});
	// A model with preserveThinking false strips preserve_thinking even when it has a toggle.
	assert.deepEqual(filterChatTemplateKwargs({ preserve_thinking: true }, { ...none, toggle: true }), {});
	// A model with a control and preserveThinking true keeps preserve_thinking.
	assert.deepEqual(
		filterChatTemplateKwargs({ preserve_thinking: true }, { ...none, toggle: true, preserveThinking: true }),
		{ preserve_thinking: true },
	);
});

test("maps repetition penalty by backend", () => {
	const sampling = { repetitionPenalty: 1.1 };
	assert.equal(repetitionPenaltyKeyForServer("oMLX"), "repetition_penalty");
	assert.equal(repetitionPenaltyKeyForServer("vLLM"), "repetition_penalty");
	assert.equal(repetitionPenaltyKeyForServer("SGLang"), "repetition_penalty");
	assert.equal(repetitionPenaltyKeyForServer("Ollama"), "repetition_penalty");
	assert.equal(repetitionPenaltyKeyForServer("OpenAI-compatible"), "repetition_penalty");
	assert.equal(repetitionPenaltyKeyForServer("unknown future server"), "repetition_penalty");
	assert.equal(repetitionPenaltyKeyForServer("llama.cpp"), "repeat_penalty");
	assert.equal(repetitionPenaltyKeyForServer("LM Studio"), "repeat_penalty");
	assert.deepEqual(buildProfileSamplingParams(sampling, "repetition_penalty"), { repetition_penalty: 1.1 });
	assert.deepEqual(buildProfileSamplingParams(sampling, "repeat_penalty"), { repeat_penalty: 1.1 });

	const llamaAlias = expandModelProfiles(
		[baseModel],
		{ [baseModel.id]: [{ slug: "llama", sampling }] },
		{ repetitionPenaltyKey: repetitionPenaltyKeyForServer("llama.cpp") },
	).models[1];
	assert.deepEqual(llamaAlias.samplingParams, { model: baseModel.id, repeat_penalty: 1.1 });
});

test("top-level thinking: a value outside the accepted set of the engine is not sent as it is", () => {
	assert.deepEqual(TOP_LEVEL_EFFORTS.Ollama, ["none", "minimal", "low", "medium", "high"]);
	assert.deepEqual(TOP_LEVEL_EFFORTS["LM Studio"], ["none", "minimal", "low", "medium", "high", "xhigh"]);
	const sent = (serverType: string | undefined) =>
		["none", "minimal", "low", "medium", "high", "xhigh", "max"].map((effort) => topLevelEffort(effort, serverType));
	// Ollama answers HTTP 500 for xhigh and max. LM Studio answers HTTP 400 for max.
	assert.deepEqual(sent("Ollama"), ["none", "minimal", "low", "medium", "high", "high", "high"]);
	assert.deepEqual(sent("LM Studio"), ["none", "minimal", "low", "medium", "high", "xhigh", "xhigh"]);
	// An engine with no table gets the value with no change.
	assert.deepEqual(sent(undefined), ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
	// An unknown name is not sent to an engine with a table.
	assert.equal(topLevelEffort("extreme", "Ollama"), undefined);

	const top = (kwargs: ModelProfile["chatTemplateKwargs"], serverType: string) =>
		buildLevelParams({ chatTemplateKwargs: kwargs }, undefined, { thinkingTransport: "top-level", serverType });
	assert.deepEqual(top({ enable_thinking: true, reasoning_effort: "max" }, "Ollama"), { reasoning_effort: "high" });
	assert.deepEqual(top({ enable_thinking: true, reasoning_effort: "max" }, "LM Studio"), { reasoning_effort: "xhigh" });
	// "On" with no effort sends the explicit on value. Before, it sent nothing.
	assert.equal(TOP_LEVEL_THINKING_ON, "medium");
	assert.deepEqual(top({ enable_thinking: true }, "Ollama"), { reasoning_effort: "medium" });
	assert.deepEqual(top({ enable_thinking: true }, "LM Studio"), { reasoning_effort: "medium" });
	// "Off" is "none", also when the preset has an effort.
	assert.deepEqual(top({ enable_thinking: false }, "Ollama"), { reasoning_effort: "none" });
	assert.deepEqual(top({ enable_thinking: false, reasoning_effort: "high" }, "LM Studio"), { reasoning_effort: "none" });
	// A preset with no thinking value sends no thinking field.
	assert.deepEqual(top({ preserve_thinking: true }, "Ollama"), {});
	assert.deepEqual(top(undefined, "Ollama"), {});
});

test("Ollama gets only the sampling fields of its OpenAI endpoint", () => {
	const sampling = {
		temperature: 0.7,
		topP: 0.8,
		topK: 20,
		minP: 0,
		repetitionPenalty: 1.05,
		presencePenalty: 1.5,
		frequencyPenalty: 0.1,
	};
	assert.deepEqual(buildProfileSamplingParams(sampling, "repetition_penalty", "Ollama"), {
		temperature: 0.7,
		top_p: 0.8,
		presence_penalty: 1.5,
		frequency_penalty: 0.1,
	});
	// The other engines get all fields.
	assert.deepEqual(Object.keys(buildProfileSamplingParams(sampling, "repeat_penalty", "LM Studio")).sort(), [
		"frequency_penalty",
		"min_p",
		"presence_penalty",
		"repeat_penalty",
		"temperature",
		"top_k",
		"top_p",
	]);
	assert.equal(Object.keys(buildProfileSamplingParams(sampling, "repetition_penalty")).length, 7);

	// The preset list of a panel shows the fields that go out, with the same filter.
	assert.equal(
		describeProfileSampling(sampling, "repetition_penalty", "Ollama"),
		"temperature 0.7 · top_p 0.8 · presence_penalty 1.5 · frequency_penalty 0.1",
	);
	assert.match(describeProfileSampling(sampling, "repeat_penalty", "LM Studio"), /top_k 20 · min_p 0 · repeat_penalty 1\.05/);

	// A fixed alias and an adaptive alias of an Ollama source use the same filter.
	const preset: ModelProfile = { slug: "fast", chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "xhigh" }, sampling };
	const alias = expandModelProfiles([baseModel], { [baseModel.id]: [preset] }, { thinkingTransport: "top-level", serverType: "Ollama" }).models[1];
	assert.deepEqual(alias.samplingParams, {
		model: baseModel.id,
		temperature: 0.7,
		top_p: 0.8,
		presence_penalty: 1.5,
		frequency_penalty: 0.1,
		reasoning_effort: "high",
	});
});

test("retains configured zero values while omitting unspecified sampling keys", () => {
	assert.deepEqual(
		buildProfileSamplingParams({
			temperature: 0,
			topP: 0,
			topK: 0,
			minP: 0,
			presencePenalty: 0,
			frequencyPenalty: 0,
		}),
		{
			temperature: 0,
			top_p: 0,
			top_k: 0,
			min_p: 0,
			presence_penalty: 0,
			frequency_penalty: 0,
		},
	);
});

test("sampling-only profiles preserve the base thinking behavior", () => {
	const result = expandModelProfiles([baseModel], {
		[baseModel.id]: [{ slug: "creative", sampling: { temperature: 1.2, topP: 0.95 } }],
	});
	const alias = result.models[1];
	assert.equal(alias.reasoning, baseModel.reasoning);
	assert.deepEqual(alias.compat, baseModel.compat);
	assert.equal(Object.hasOwn(alias.samplingParams ?? {}, "chat_template_kwargs"), false);
	assert.deepEqual(alias.samplingParams, { model: baseModel.id, temperature: 1.2, top_p: 0.95 });
});

test("locks Pi's visible thinking level to each fixed profile effort", () => {
	const profiles: ModelProfile[] = (["low", "medium", "xhigh"] as const).map((effort) => ({
		slug: effort,
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: effort },
	}));
	const result = expandModelProfiles([baseModel], { [baseModel.id]: profiles });

	for (const [index, effort] of (["low", "medium", "xhigh"] as const).entries()) {
		const map = result.models[index + 1].thinkingLevelMap;
		assert.equal(map?.[effort], effort);
		assert.deepEqual(
			Object.entries(map ?? {})
				.filter(([, mapped]) => mapped !== null)
				.map(([level]) => level),
			[effort],
		);
	}
});

test("disabled profiles expose reasoning as off", () => {
	const result = expandModelProfiles([baseModel], {
		[baseModel.id]: [{ slug: "fast", chatTemplateKwargs: { enable_thinking: false } }],
	});
	const alias = result.models[1];
	assert.equal(alias.reasoning, false);
	assert.equal(alias.thinkingLevelMap, undefined);
	assert.deepEqual(alias.samplingParams?.chat_template_kwargs, { enable_thinking: false });
});

test("skips invalid, duplicate, colliding, and orphaned profiles without dropping base models", () => {
	const collidingBase = { ...baseModel, id: profileModelId(baseModel.id, "server") };
	const profiles = {
		[baseModel.id]: [
			{ slug: "server", chatTemplateKwargs: { enable_thinking: true } },
			{ slug: "same", chatTemplateKwargs: { reasoning_effort: "low" } },
			{ slug: "same", chatTemplateKwargs: { reasoning_effort: "medium" } },
			{ slug: "bad name", chatTemplateKwargs: { enable_thinking: true } },
		],
		missing: [{ slug: "kept", chatTemplateKwargs: { preserve_thinking: false } }],
	} as Record<string, ModelProfile[]>;
	const result = expandModelProfiles([baseModel, collidingBase], profiles);

	assert.equal(result.models.length, 3);
	assert.equal(result.profileCount, 1);
	assert.ok(result.warnings.some((warning) => warning.includes("collides")));
	assert.ok(result.warnings.some((warning) => warning.includes("Invalid profile")));
	assert.ok(result.warnings.some((warning) => warning.includes('missing model "missing"')));
});

test("Basalt wire translation: repetition_penalty and preserve_reasoning (true and false)", () => {
	assert.equal(repetitionPenaltyKeyForServer("Basalt"), "repetition_penalty");
	assert.equal(repetitionPenaltyKeyForServer("llama.cpp"), "repeat_penalty");
	assert.equal(preserveThinkingKeyForServer("Basalt"), "preserve_reasoning");
	assert.equal(preserveThinkingKeyForServer("llama.cpp"), "preserve_thinking");
	assert.equal(preserveThinkingKeyForServer("oMLX"), "preserve_thinking");

	const controls: ThinkingControls = { toggle: true, efforts: ["low", "high", "max"], preserveThinking: true };
	const keepOn = buildLevelParams(
		{
			chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
			sampling: { temperature: 1, repetitionPenalty: 1.05 },
		},
		controls,
		{ serverType: "Basalt", repetitionPenaltyKey: repetitionPenaltyKeyForServer("Basalt") },
	);
	assert.deepEqual(keepOn, {
		temperature: 1,
		repetition_penalty: 1.05,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_reasoning: true },
	});

	const keepOff = buildLevelParams(
		{
			chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "low", preserve_thinking: false },
			sampling: { repetitionPenalty: 1.1 },
		},
		controls,
		{ serverType: "Basalt", repetitionPenaltyKey: repetitionPenaltyKeyForServer("Basalt") },
	);
	assert.deepEqual(keepOff, {
		repetition_penalty: 1.1,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low", preserve_reasoning: false },
	});

	// Non-Basalt servers keep preserve_thinking and repeat_penalty for llama.cpp.
	const llama = buildLevelParams(
		{
			chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
			sampling: { repetitionPenalty: 1.05 },
		},
		controls,
		{ serverType: "llama.cpp", repetitionPenaltyKey: repetitionPenaltyKeyForServer("llama.cpp") },
	);
	assert.deepEqual(llama, {
		repeat_penalty: 1.05,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
	});
});

test("levelOptionsByModel gives distinct wire keys to Basalt and llama.cpp models on one mixed source", () => {
	const basaltModel = { ...baseModel, id: "qwen4-35b", name: "qwen4-35b" };
	const llamaModel = { ...baseModel, id: "qwen3.8-27b", name: "qwen3.8-27b" };
	const preset: ModelProfile = {
		slug: "tuned",
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: false },
		sampling: { repetitionPenalty: 1.08 },
	};
	const levelOptionsByModel = new Map([
		["qwen4-35b", { serverType: "Basalt", repetitionPenaltyKey: "repetition_penalty" as const }],
		["qwen3.8-27b", { serverType: "llama.cpp", repetitionPenaltyKey: "repeat_penalty" as const }],
	]);
	const expanded = expandModelProfiles(
		[basaltModel, llamaModel],
		{ "qwen4-35b": [preset], "qwen3.8-27b": [preset] },
		{ serverType: "llama-swap", repetitionPenaltyKey: "repetition_penalty", levelOptionsByModel },
	);
	const basaltAlias = expanded.models.find((m) => m.id === "qwen4-35b@tuned");
	const llamaAlias = expanded.models.find((m) => m.id === "qwen3.8-27b@tuned");
	assert.deepEqual(basaltAlias?.samplingParams, {
		model: "qwen4-35b",
		repetition_penalty: 1.08,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_reasoning: false },
	});
	assert.deepEqual(llamaAlias?.samplingParams, {
		model: "qwen3.8-27b",
		repeat_penalty: 1.08,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: false },
	});
});

test("localModelCompat applies cloud-leak-free base defaults and per-engine policies", () => {
	const baseExpected: LocalModelCompat = {
		supportsStore: false,
		supportsLongCacheRetention: false,
		promptCacheKeyMode: "disabled",
		sendSessionAffinityHeaders: false,
		supportsMidConvoSystemMessages: false,
		supportsMidConvoToolAdditions: false,
	};

	for (const serverType of ["llama.cpp", "Ollama", "LM Studio", "llama-swap", "OpenAI-compatible", "vLLM", undefined]) {
		const compat = localModelCompat(serverType);
		assert.deepEqual(compat, baseExpected, `serverType=${String(serverType)}`);
		assert.equal("sessionAffinityFormat" in compat, false, `no sessionAffinityFormat for ${String(serverType)}`);
	}

	// oMLX enables mid-convo system messages (preserve_mid_system_cache / Splash later_system) only.
	assert.deepEqual(localModelCompat("oMLX"), {
		...baseExpected,
		supportsMidConvoSystemMessages: true,
		supportsMidConvoToolAdditions: false,
	});

	// Basalt enables x-session-id affinity via openrouter format (never x-client-request-id).
	assert.deepEqual(localModelCompat("Basalt"), {
		...baseExpected,
		sendSessionAffinityHeaders: true,
		sessionAffinityFormat: "openrouter",
	});
});

test("localModelCompat gives explicit user compat precedence over engine defaults", () => {
	const omlxOverride = localModelCompat("oMLX", {
		supportsMidConvoSystemMessages: false,
		supportsDeveloperRole: false,
	});
	assert.equal(omlxOverride.supportsMidConvoSystemMessages, false);
	assert.equal(omlxOverride.supportsDeveloperRole, false);
	assert.equal(omlxOverride.promptCacheKeyMode, "disabled");

	const basaltOverride = localModelCompat("Basalt", {
		sendSessionAffinityHeaders: false,
		promptCacheKeyMode: "enabled",
		supportsStore: true,
	});
	assert.equal(basaltOverride.sendSessionAffinityHeaders, false);
	assert.equal(basaltOverride.sessionAffinityFormat, "openrouter");
	assert.equal(basaltOverride.promptCacheKeyMode, "enabled");
	assert.equal(basaltOverride.supportsStore, true);

	// Fresh object per call; mutating one result never leaks to subsequent calls.
	omlxOverride.supportsStore = true;
	assert.equal(localModelCompat("oMLX").supportsStore, false);
});

test("extensionThinkingCompat and profile expansion preserve all localModelCompat keys", () => {
	const omlxLayered = extensionThinkingCompat(localModelCompat("oMLX", { supportsDeveloperRole: false }));
	assert.deepEqual(omlxLayered, {
		supportsStore: false,
		supportsLongCacheRetention: false,
		promptCacheKeyMode: "disabled",
		sendSessionAffinityHeaders: false,
		supportsMidConvoSystemMessages: true,
		supportsMidConvoToolAdditions: false,
		supportsDeveloperRole: false,
		thinkingFormat: "chat-template",
		chatTemplateKwargs: {},
		supportsReasoningEffort: false,
	});

	const basaltCompat = localModelCompat("Basalt");
	const basaltLayered = extensionThinkingCompat(basaltCompat);
	assert.equal(basaltLayered.sendSessionAffinityHeaders, true);
	assert.equal(basaltLayered.sessionAffinityFormat, "openrouter");
	assert.equal(basaltLayered.supportsStore, false);
	assert.equal(basaltLayered.supportsLongCacheRetention, false);
	assert.equal(basaltLayered.promptCacheKeyMode, "disabled");
	assert.equal(basaltLayered.thinkingFormat, "chat-template");
	assert.equal(basaltLayered.supportsReasoningEffort, false);

	const basaltBase = { ...baseModel, compat: basaltCompat };
	const fixed = expandModelProfiles([basaltBase], { [basaltBase.id]: routedProfiles });
	const instruct = fixed.models.find((m) => m.id === `${basaltBase.id}@instruct`);
	assert.equal(instruct?.compat?.sendSessionAffinityHeaders, true);
	assert.equal(instruct?.compat?.sessionAffinityFormat, "openrouter");
	assert.equal(instruct?.compat?.promptCacheKeyMode, "disabled");
	assert.equal(instruct?.compat?.supportsStore, false);

	const adaptive = expandAdaptiveProfileRouters(fixed.models, { [basaltBase.id]: routedProfiles }, { [basaltBase.id]: explicitRouting });
	const router = adaptive.models.find((m) => m.id === `${basaltBase.id}@adaptive`);
	assert.equal(router?.compat?.sendSessionAffinityHeaders, true);
	assert.equal(router?.compat?.sessionAffinityFormat, "openrouter");
	assert.equal(router?.compat?.promptCacheKeyMode, "disabled");
	assert.equal(router?.compat?.thinkingFormat, "chat-template");
});

test("describeLocalModelCompat returns concise adapter summaries for doctor", () => {
	assert.equal(describeLocalModelCompat("oMLX"), "mid-convo system preserved · cloud cache keys off");
	assert.equal(describeLocalModelCompat("Basalt"), "x-session-id affinity · cloud cache keys off");
	assert.equal(describeLocalModelCompat("llama.cpp"), "cloud cache keys off");
	assert.equal(describeLocalModelCompat("Ollama"), "cloud cache keys off");
	assert.equal(describeLocalModelCompat("LM Studio"), "cloud cache keys off");
	assert.equal(describeLocalModelCompat("llama-swap"), "cloud cache keys off");
	assert.equal(describeLocalModelCompat(undefined), "cloud cache keys off");

	// Reflects user overrides accurately.
	assert.equal(describeLocalModelCompat("oMLX", { supportsMidConvoSystemMessages: false }), "cloud cache keys off");
	assert.equal(describeLocalModelCompat("Basalt", { sendSessionAffinityHeaders: false }), "cloud cache keys off");
	assert.equal(
		describeLocalModelCompat("Basalt", { sessionAffinityFormat: "openai" }),
		"session affinity (openai) · cloud cache keys off",
	);
	assert.equal(
		describeLocalModelCompat("llama.cpp", { promptCacheKeyMode: "enabled", supportsStore: true }),
		"prompt cache key enabled · store on",
	);
});

test("filterChatTemplateKwargs strips preserve_thinking and preserve_reasoning when preserveThinking is false (Gemma 4 L011 guard)", () => {
	const gemma4Controls: ThinkingControls = { toggle: true, efforts: [], preserveThinking: false };

	assert.deepEqual(
		filterChatTemplateKwargs({ enable_thinking: true, preserve_thinking: true }, gemma4Controls),
		{ enable_thinking: true },
	);
	assert.deepEqual(
		filterChatTemplateKwargs({ enable_thinking: false, preserve_thinking: false }, gemma4Controls),
		{ enable_thinking: false },
	);
	const withPreserveReasoning = {
		enable_thinking: true,
		preserve_thinking: true,
		preserve_reasoning: true,
	} as unknown as ModelProfile["chatTemplateKwargs"];
	assert.deepEqual(filterChatTemplateKwargs(withPreserveReasoning, gemma4Controls), { enable_thinking: true });

	// buildLevelParams strips preserve fields across all chat-template servers for Gemma 4.
	const handEditedPreset: ModelProfile = {
		slug: "hand-edited",
		chatTemplateKwargs: withPreserveReasoning,
		sampling: { temperature: 1, topK: 64 },
	};
	for (const serverType of ["oMLX", "llama.cpp", "Basalt"] as const) {
		const params = buildLevelParams(handEditedPreset, gemma4Controls, { serverType });
		assert.deepEqual(
			params.chat_template_kwargs,
			{ enable_thinking: true },
			`Gemma 4 must not leak preserve_thinking/preserve_reasoning on ${serverType}`,
		);
	}

	// Contrast: models with preserveThinking true keep preserve_thinking (and translate for Basalt).
	const qwenControls: ThinkingControls = { toggle: true, efforts: ["low", "high", "xhigh"], preserveThinking: true };
	assert.deepEqual(
		filterChatTemplateKwargs({ enable_thinking: true, reasoning_effort: "high", preserve_thinking: true }, qwenControls),
		{ enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
	);
	assert.deepEqual(
		buildLevelParams(
			{ chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true } },
			qwenControls,
			{ serverType: "Basalt" },
		),
		{ chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_reasoning: true } },
	);

	// Contrast: undefined controls passes kwargs through untouched.
	assert.deepEqual(
		filterChatTemplateKwargs({ enable_thinking: true, preserve_thinking: true }, undefined),
		{ enable_thinking: true, preserve_thinking: true },
	);
});

test("Splash wire contract: repetition_penalty, chat_template_kwargs.preserve_thinking, and laterSystem-gated compat", () => {
	assert.equal(repetitionPenaltyKeyForServer("Splash"), "repetition_penalty");
	assert.equal(preserveThinkingKeyForServer("Splash"), "preserve_thinking");

	const controls: ThinkingControls = { toggle: true, efforts: ["low", "high", "xhigh"], preserveThinking: true };
	assert.deepEqual(
		buildLevelParams(
			{
				chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
				sampling: { temperature: 1, topP: 0.95, topK: 20, minP: 0, repetitionPenalty: 1.05, presencePenalty: 0 },
			},
			controls,
			{ serverType: "Splash", repetitionPenaltyKey: repetitionPenaltyKeyForServer("Splash") },
		),
		{
			temperature: 1,
			top_p: 0.95,
			top_k: 20,
			min_p: 0,
			repetition_penalty: 1.05,
			presence_penalty: 0,
			chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true },
		},
	);

	// Default Splash compat (no laterSystem or false): mid-convo system off, cloud cache keys off, no session affinity.
	assert.deepEqual(localModelCompat("Splash"), {
		supportsStore: false,
		supportsLongCacheRetention: false,
		promptCacheKeyMode: "disabled",
		sendSessionAffinityHeaders: false,
		supportsMidConvoSystemMessages: false,
		supportsMidConvoToolAdditions: false,
	});
	assert.deepEqual(localModelCompat("Splash", undefined, { laterSystem: false }), {
		supportsStore: false,
		supportsLongCacheRetention: false,
		promptCacheKeyMode: "disabled",
		sendSessionAffinityHeaders: false,
		supportsMidConvoSystemMessages: false,
		supportsMidConvoToolAdditions: false,
	});

	// Splash with laterSystem: true (native or patched): mid-convo system preserved, mid-convo tools still false.
	assert.deepEqual(localModelCompat("Splash", undefined, { laterSystem: true }), {
		supportsStore: false,
		supportsLongCacheRetention: false,
		promptCacheKeyMode: "disabled",
		sendSessionAffinityHeaders: false,
		supportsMidConvoSystemMessages: true,
		supportsMidConvoToolAdditions: false,
	});

	// Explicit user override wins over Splash defaults.
	assert.equal(
		localModelCompat("Splash", { supportsMidConvoSystemMessages: false }, { laterSystem: true })
			.supportsMidConvoSystemMessages,
		false,
	);
	assert.equal(
		localModelCompat("Splash", { supportsMidConvoSystemMessages: true }, { laterSystem: false })
			.supportsMidConvoSystemMessages,
		true,
	);

	assert.equal(describeLocalModelCompat("Splash"), "cloud cache keys off");
	assert.equal(describeLocalModelCompat("Splash", undefined, { laterSystem: false }), "cloud cache keys off");
	assert.equal(
		describeLocalModelCompat("Splash", undefined, { laterSystem: true }),
		"mid-convo system preserved · cloud cache keys off",
	);
});

test("vLLM and SGLang use repetition_penalty and cloud-leak-free localModelCompat defaults", () => {
	for (const engine of ["vLLM", "SGLang"] as const) {
		assert.equal(repetitionPenaltyKeyForServer(engine), "repetition_penalty");
		assert.equal(preserveThinkingKeyForServer(engine), "preserve_thinking");
		assert.deepEqual(localModelCompat(engine), {
			supportsStore: false,
			supportsLongCacheRetention: false,
			promptCacheKeyMode: "disabled",
			sendSessionAffinityHeaders: false,
			supportsMidConvoSystemMessages: false,
			supportsMidConvoToolAdditions: false,
		});
		assert.equal(localModelCompat(engine, { supportsMidConvoSystemMessages: true }).supportsMidConvoSystemMessages, true);
		assert.equal(describeLocalModelCompat(engine), "cloud cache keys off");
	}
});

test("1-click Preset Recipes generate valid profiles across toggle, effort, Gemma 4, no-thinking, and undefined controls", () => {
	assert.deepEqual(
		PRESET_RECIPES.map((r) => r.id),
		["strict-json", "fast-subagent", "deep-architect"],
	);
	for (const recipe of PRESET_RECIPES) {
		assert.ok(recipe.label.length > 0);
		assert.ok(recipe.description.length > 0);
	}

	const gemma4Controls: ThinkingControls = { toggle: true, efforts: [], preserveThinking: false };
	const noThinkingControls: ThinkingControls = { toggle: false, efforts: [], preserveThinking: false };
	const mistral5Controls: ThinkingControls = { toggle: false, efforts: ["low", "high", "max"], preserveThinking: false };

	const controlSets: Array<{ label: string; controls: ThinkingControls | undefined }> = [
		{ label: "qwen3.8", controls: qwen38Controls },
		{ label: "toggle-only", controls: toggleOnlyControls },
		{ label: "effort-only-with-none", controls: effortOnlyControls },
		{ label: "effort-only-without-none", controls: mistral5Controls },
		{ label: "gemma4", controls: gemma4Controls },
		{ label: "no-thinking", controls: noThinkingControls },
		{ label: "undefined", controls: undefined },
	];

	const recipeIds: PresetRecipeId[] = ["strict-json", "fast-subagent", "deep-architect"];

	// Every recipe on every control shape must pass validateModelProfile strictly and exposeAsModel: true
	for (const { label, controls } of controlSets) {
		for (const recipeId of recipeIds) {
			const profile = buildRecipePreset(recipeId, controls, []);
			assert.equal(validateModelProfile(profile, controls), null, `${label}/${recipeId} must validate`);
			assert.equal(profile.slug, recipeId);
			assert.equal(profile.exposeAsModel, true);
		}
	}

	// Qwen 3.8 (toggle + efforts + preserveThinking: true)
	const qwenStrict = buildRecipePreset("strict-json", qwen38Controls, []);
	assert.deepEqual(qwenStrict.sampling, { temperature: 0.2, topP: 0.9 });
	assert.deepEqual(qwenStrict.chatTemplateKwargs, { enable_thinking: false });

	const qwenFast = buildRecipePreset("fast-subagent", qwen38Controls, [], { temperature: 0.7, topP: 0.8, topK: 20 });
	assert.deepEqual(qwenFast.sampling, { temperature: 0.7, topP: 0.8, topK: 20 });
	assert.deepEqual(qwenFast.chatTemplateKwargs, { enable_thinking: false });

	const qwenDeep = buildRecipePreset("deep-architect", qwen38Controls, []);
	assert.deepEqual(qwenDeep.sampling, { temperature: 1.0, topP: 0.95 });
	assert.deepEqual(qwenDeep.chatTemplateKwargs, {
		enable_thinking: true,
		reasoning_effort: "xhigh",
		preserve_thinking: true,
	});

	// Gemma 4 (toggle: true, efforts: [], preserveThinking: false -> NEVER sets preserve_thinking or reasoning_effort)
	const gemmaDeep = buildRecipePreset("deep-architect", gemma4Controls, []);
	assert.equal(gemmaDeep.chatTemplateKwargs?.preserve_thinking, undefined);
	assert.equal(gemmaDeep.chatTemplateKwargs?.reasoning_effort, undefined);
	assert.deepEqual(gemmaDeep.chatTemplateKwargs, { enable_thinking: true });

	// Effort-only with "none" (Inkling 2 Mini)
	assert.deepEqual(buildRecipePreset("strict-json", effortOnlyControls, []).chatTemplateKwargs, { reasoning_effort: "none" });
	assert.deepEqual(buildRecipePreset("fast-subagent", effortOnlyControls, []).chatTemplateKwargs, { reasoning_effort: "none" });
	assert.deepEqual(buildRecipePreset("deep-architect", effortOnlyControls, []).chatTemplateKwargs, { reasoning_effort: "max" });

	// Effort-only without "none" (Mistral 5 NemoChonk -> lowest is "low", highest is "max")
	assert.deepEqual(buildRecipePreset("strict-json", mistral5Controls, []).chatTemplateKwargs, { reasoning_effort: "low" });
	assert.deepEqual(buildRecipePreset("fast-subagent", mistral5Controls, []).chatTemplateKwargs, { reasoning_effort: "low" });
	assert.deepEqual(buildRecipePreset("deep-architect", mistral5Controls, []).chatTemplateKwargs, { reasoning_effort: "max" });

	// No-thinking model omits chatTemplateKwargs completely and keeps valid sampling
	const plainFast = buildRecipePreset("fast-subagent", noThinkingControls, []);
	assert.equal(plainFast.chatTemplateKwargs, undefined);
	assert.deepEqual(plainFast.sampling, { temperature: 0.6, topP: 0.85 });

	// Unique slug allocation when base slug is already taken
	assert.equal(buildRecipePreset("strict-json", qwen38Controls, ["strict-json"]).slug, "strict-json-2");
	assert.equal(
		buildRecipePreset("strict-json", qwen38Controls, ["strict-json", "strict-json-2"]).slug,
		"strict-json-3",
	);
});
