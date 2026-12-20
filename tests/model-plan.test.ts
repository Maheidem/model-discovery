import assert from "node:assert/strict";
import test from "node:test";
import { loadBundledFamilies } from "../extensions/family-store.ts";
import { agentContextWarning, contextLimitWarning, judgeScan, resolveModel } from "../extensions/model-plan.ts";
import type { ModelConfig } from "../extensions/providers.ts";

const registry = loadBundledFamilies();

function config(id: string, patch: Partial<ModelConfig> = {}): ModelConfig {
	return {
		id,
		name: id,
		contextWindow: null,
		maxTokens: null,
		reasoning: null,
		input: null,
		source: "api",
		vision: null,
		modelType: null,
		thinking: null,
		...patch,
	};
}

test("Qwen 3.8 with the server profile: base model sends the bundled preset of each level", () => {
	const model = resolveModel(
		{},
		config("Qwen3.8-27B", {
			modelType: "vlm",
			vision: true,
			thinking: { thinkingDefault: true, preserveThinkingDefault: true, reasoningEfforts: ["low", "medium", "xhigh"] },
		}),
		registry,
		"oMLX",
	);
	assert.equal(model.family?.id, "qwen3.8");
	assert.equal(model.thinking?.source, "server");
	assert.equal(model.reasoning, true);
	assert.equal(model.visionSource, "server");
	assert.deepEqual(model.baseLevelParams?.off, {
		temperature: 0.7,
		top_p: 0.8,
		top_k: 20,
		min_p: 0,
		presence_penalty: 1.5,
		chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
	});
	assert.deepEqual(model.baseLevelParams?.high, {
		temperature: 1,
		top_p: 0.95,
		top_k: 20,
		min_p: 0,
		presence_penalty: 0,
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true },
	});
	assert.deepEqual(model.plan?.levelParams.minimal, {
		chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low", preserve_thinking: true },
	});
	assert.deepEqual(
		model.defaults?.presets.map((preset) => preset.slug),
		["instruct", "thinking-low", "thinking-medium", "thinking-xhigh"],
	);
	assert.deepEqual(model.levelKinds, {
		off: "off", minimal: "low", low: "low", medium: "medium", high: "xhigh", xhigh: "xhigh", max: "xhigh",
	});
});

test("the server profile decides: a reduced effort list sends no rejected value", () => {
	const model = resolveModel(
		{},
		config("Qwen3.8-27B", { thinking: { thinkingDefault: true, preserveThinkingDefault: null, reasoningEfforts: ["low"] } }),
		registry,
		"oMLX",
	);
	for (const params of Object.values(model.baseLevelParams ?? {})) {
		const kwargs = params.chat_template_kwargs as Record<string, unknown>;
		assert.ok(kwargs.reasoning_effort === undefined || kwargs.reasoning_effort === "low");
		assert.equal(kwargs.preserve_thinking, undefined);
	}
});

test("Gemma 4: off and on only, no effort, no preserve", () => {
	const model = resolveModel(
		{},
		config("gemma-4-e4b", { thinking: { thinkingDefault: false, preserveThinkingDefault: true, reasoningEfforts: null } }),
		registry,
		"oMLX",
	);
	assert.deepEqual(model.levelMap?.offered, ["off", "high"]);
	assert.deepEqual(model.baseLevelParams?.high, {
		temperature: 1, top_p: 0.95, top_k: 64, chat_template_kwargs: { enable_thinking: true },
	});
	assert.deepEqual(model.baseLevelParams?.off.chat_template_kwargs, { enable_thinking: false });
	assert.equal(model.audio, true);
});

test("Inkling 2 Mini: the effort name of each level, no switch", () => {
	const model = resolveModel(
		{},
		config("Inkling-2-Mini", { thinking: { thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: [] } }),
		registry,
		"oMLX",
	);
	assert.deepEqual(model.baseLevelParams?.off, { temperature: 1, chat_template_kwargs: { reasoning_effort: "none" } });
	assert.deepEqual(model.baseLevelParams?.xhigh, { temperature: 1, chat_template_kwargs: { reasoning_effort: "xhigh" } });
});

test("the family file is the fallback when the server reports nothing", () => {
	const model = resolveModel({ defaultMaxTokens: 4096 }, config("qwen3.6-35b"), registry, "OpenAI-compatible");
	assert.equal(model.thinking?.source, "family");
	assert.equal(model.reasoningSource, "family");
	assert.equal(model.vision, true);
	assert.equal(model.visionSource, "family");
	assert.equal(model.contextWindowSource, "family");
	assert.equal(model.maxTokensSource, "source default");
	assert.deepEqual(model.baseLevelParams?.high.chat_template_kwargs, { enable_thinking: true, preserve_thinking: true });
	assert.deepEqual(model.defaults?.presets.map((preset) => preset.slug), ["instruct", "thinking", "thinking-general"]);
});

test("a server fact wins over the family, and the user setting wins over the server", () => {
	const noVision = resolveModel({}, config("gemma-4-31b", { vision: false }), registry, "llama.cpp");
	assert.equal(noVision.vision, false);
	assert.equal(noVision.visionSource, "server");
	assert.deepEqual(noVision.input, ["text"]);
	const forced = resolveModel(
		{ modelOverrides: { "gemma-4-31b": { input: ["text", "image"], reasoning: false } } },
		config("gemma-4-31b", { vision: false }),
		registry,
		"llama.cpp",
	);
	assert.equal(forced.visionSource, "your setting");
	assert.equal(forced.vision, true);
	assert.equal(forced.reasoning, false);
});

test("recommended defaults off: the base model sends the switch only", () => {
	const model = resolveModel(
		{ modelOverrides: { "Qwen3.8-27B": { familyDefaults: false } } },
		config("Qwen3.8-27B", { thinking: { thinkingDefault: true, preserveThinkingDefault: true, reasoningEfforts: ["low", "medium", "xhigh"] } }),
		registry,
		"oMLX",
	);
	assert.deepEqual(model.baseLevelParams?.max, { chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } });
	assert.deepEqual(model.baseLevelParams?.off, { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } });
	// The preset aliases still accept the full efforts of the model.
	assert.deepEqual(model.plan?.controls.efforts, ["low", "medium", "xhigh"]);
});

test("Ollama and LM Studio get a top-level reasoning_effort", () => {
	const model = resolveModel({}, config("qwen3.8:27b"), registry, "Ollama");
	assert.deepEqual(model.baseLevelParams?.off.reasoning_effort, "none");
	assert.equal(model.baseLevelParams?.off.chat_template_kwargs, undefined);
	assert.equal(model.baseLevelParams?.medium.reasoning_effort, "medium");
});

test("top-level thinking: each engine gets only an effort that it accepts", () => {
	// With no server report the Qwen 3.8 family gives the efforts low, medium and xhigh.
	const effortAt = (serverType: string, level: "high" | "max") =>
		resolveModel({}, config("qwen3.8-27b"), registry, serverType).baseLevelParams?.[level].reasoning_effort;
	// Ollama refuses xhigh. It gets its highest value.
	assert.equal(effortAt("Ollama", "max"), "high");
	assert.equal(effortAt("Ollama", "high"), "high");
	// LM Studio accepts xhigh.
	assert.equal(effortAt("LM Studio", "max"), "xhigh");
	// Ollama gets the OpenAI sampling fields only. LM Studio gets all fields.
	const ollama = resolveModel({}, config("qwen3.8-27b"), registry, "Ollama").baseLevelParams?.off ?? {};
	assert.deepEqual(Object.keys(ollama).sort(), ["presence_penalty", "reasoning_effort", "temperature", "top_p"]);
	const lmStudio = resolveModel({}, config("qwen3.8-27b"), registry, "LM Studio").baseLevelParams?.off ?? {};
	assert.equal(lmStudio.top_k, 20);
	assert.equal(lmStudio.min_p, 0);
});

test("contextLimitWarning: one line for Ollama and LM Studio when the loaded context is lower than the maximum", () => {
	const limited = { contextWindow: 32768, maxContextWindow: 262144, contextWindowFrom: "loaded" as const };
	assert.equal(
		contextLimitWarning("Ollama", limited),
		"engine context 32,768 (loaded) of 262,144 maximum · raise it: OLLAMA_CONTEXT_LENGTH or Modelfile PARAMETER num_ctx",
	);
	assert.equal(
		contextLimitWarning("LM Studio", { ...limited, contextWindow: 8192, contextWindowFrom: "last-seen" }),
		"engine context 8,192 (last load) of 262,144 maximum · raise it: the load setting or the default context length of LM Studio",
	);
	assert.match(contextLimitWarning("Ollama", { ...limited, contextWindowFrom: "other-model" }) ?? "", /\(from another loaded model\)/);
	// No line: the context is at the maximum, a value is unknown, or the engine is a different one.
	assert.equal(contextLimitWarning("Ollama", { ...limited, contextWindow: 262144 }), null);
	assert.equal(contextLimitWarning("Ollama", { ...limited, contextWindow: null }), null);
	assert.equal(contextLimitWarning("Ollama", { contextWindow: 32768, contextWindowFrom: "loaded" }), null);
	assert.equal(contextLimitWarning("Ollama", { contextWindow: 32768, maxContextWindow: 262144 }), null);
	assert.equal(contextLimitWarning("oMLX", limited), null);
	// `resolveModel` gives the same line and the maximum.
	const resolved = resolveModel({}, config("qwen3.8-27b:latest", limited), registry, "Ollama");
	assert.equal(resolved.maxContextWindow, 262144);
	assert.equal(resolved.contextWindow, 32768);
	assert.equal(resolved.contextWarning, contextLimitWarning("Ollama", limited));
});

test("a model that is not a chat model is hidden, and the user can show it", () => {
	const asr = resolveModel({}, config("Qwen3-ASR", { modelType: "audio_stt" }), registry, "oMLX");
	assert.equal(asr.kind, "speech-to-text");
	assert.equal(asr.hidden, true);
	assert.equal(asr.family, undefined);
	assert.equal(resolveModel({}, config("embed-gemma2"), registry, "OpenAI-compatible").hidden, true);
	const shown = resolveModel({ modelOverrides: { "Qwen3-ASR": { hidden: false } } }, config("Qwen3-ASR", { modelType: "audio_stt" }), registry, "oMLX");
	assert.equal(shown.hidden, false);
	assert.equal(resolveModel({}, config("unknown-model"), registry, "oMLX").thinking, undefined);
});

test("an unknown family with a server profile gets a level map and no sampling", () => {
	const model = resolveModel(
		{},
		config("SenseNova-Loop-9B", { thinking: { thinkingDefault: true, preserveThinkingDefault: null, reasoningEfforts: null } }),
		registry,
		"oMLX",
	);
	assert.equal(model.family, undefined);
	assert.deepEqual(model.baseLevelParams?.high, { chat_template_kwargs: { enable_thinking: true } });
	assert.deepEqual(model.levelMap?.offered, ["off", "high"]);
});

test("judgeScan: a catalogue with no visible model does not replace a cache with a visible model", () => {
	const chat = { id: "qwen3.8-27b", owned_by: "organization_owner" };
	const embedding = { id: "text-embedding-nomic-embed-text-v1.5", owned_by: "organization_owner" };
	const cached = { cachedModels: [chat, embedding] };
	// LM Studio is still loading: only the embedding model is listed.
	assert.deepEqual(judgeScan(cached, [embedding]), { kind: "keep-cache", idCount: 1 });
	// The full list: a usual scan.
	assert.deepEqual(judgeScan(cached, [chat, embedding]), { kind: "ok" });
	// An empty list is refused before by each scan path. It is not decided here.
	assert.deepEqual(judgeScan(cached, []), { kind: "ok" });
	// No cache, or a cache with no visible model: there is no cache to keep.
	assert.deepEqual(judgeScan({}, [embedding]), { kind: "no-visible-model", idCount: 1 });
	assert.deepEqual(judgeScan({ cachedModels: [embedding] }, [embedding]), { kind: "no-visible-model", idCount: 1 });
	// The server type of the native data decides the kind too.
	assert.deepEqual(judgeScan(cached, [{ id: "plain-name", __md: { modelType: "embedding" } }]), { kind: "keep-cache", idCount: 1 });
});

test("judgeScan: the hidden setting of the user is the same decision as registerProvider", () => {
	const a = { id: "model-a" };
	const b = { id: "model-b" };
	// Each model is hidden by the user, and the new scan has the same ids: a usual scan.
	const allHidden = { cachedModels: [a, b], modelOverrides: { "model-a": { hidden: true }, "model-b": { hidden: true } } };
	assert.deepEqual(judgeScan(allHidden, [a, b]), { kind: "no-visible-model", idCount: 2 });
	// The user shows an embedding model: it is visible, so the scan is usual.
	const embedding = { id: "text-embedding-nomic-embed-text-v1.5" };
	assert.deepEqual(judgeScan({ cachedModels: [a], modelOverrides: { [embedding.id]: { hidden: false } } }, [embedding]), { kind: "ok" });
	// The only visible model of the cache is gone, and the new id is hidden by the user.
	assert.deepEqual(judgeScan({ cachedModels: [a, b], modelOverrides: { "model-b": { hidden: true } } }, [b]), { kind: "keep-cache", idCount: 1 });
});

// The report of an engine that lists capabilities, for a model with no thinking capability (Inkling 2 Mini, 2026-11-28).
const NO_CONTROL_REPORT = { thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null };

test("no thinking control on Ollama and LM Studio: reasoning off from the server, the family sampling at each level", () => {
	for (const serverType of ["Ollama", "LM Studio"]) {
		const model = resolveModel({}, config("ggml-org/inkling-2-mini", { thinking: NO_CONTROL_REPORT }), registry, serverType);
		assert.equal(model.family?.id, "inkling2-mini", serverType);
		assert.deepEqual([model.reasoning, model.reasoningSource], [false, "server"]);
		assert.equal(model.baseThinkingLevelMap, undefined);
		assert.deepEqual(model.baseLevelParams?.off, { temperature: 1 });
		assert.deepEqual(model.baseLevelParams?.max, { temperature: 1 });
		// The plan is set, so the aliases send no thinking value.
		assert.deepEqual(model.plan?.controls, model.thinking);
		assert.deepEqual(model.plan?.thinkingLevelMap, {});
		assert.deepEqual(model.plan?.levelParams.high, {});
		assert.deepEqual(model.defaults?.levelSlugs.high, "default");
	}
	// The recommended defaults off: no sampling, and still no thinking value.
	const off = resolveModel(
		{ modelOverrides: { "inkling-2-mini:latest": { familyDefaults: false } } },
		config("inkling-2-mini:latest", { thinking: NO_CONTROL_REPORT }),
		registry,
		"Ollama",
	);
	assert.deepEqual(off.baseLevelParams?.high, {});
	assert.ok(off.defaults);
});

test("no thinking control and no family sampling: no recommended presets, and no level sends a field", () => {
	const unknown = resolveModel({}, config("some-chat:latest", { thinking: NO_CONTROL_REPORT }), registry, "Ollama");
	assert.equal(unknown.family, undefined);
	assert.equal(unknown.defaults, undefined);
	assert.deepEqual(unknown.baseLevelParams?.medium, {});
	assert.ok(unknown.plan);
});

test("no thinking control: the rule does not apply to oMLX, llama.cpp or an engine with no report", () => {
	const omlx = resolveModel({}, config("Inkling-2-Mini", { thinking: NO_CONTROL_REPORT }), registry, "oMLX");
	assert.equal(omlx.thinking, undefined);
	assert.equal(omlx.reasoningSource, "default");
	// No report at all (for example /api/tags failed): the family profile applies.
	const family = resolveModel({}, config("inkling-2-mini:latest"), registry, "Ollama");
	assert.equal(family.thinking?.source, "family");
	assert.equal(family.reasoningSource, "family");
});

test("agentContextWarning warns on visible chat models with contextWindow <= 16,384 only", () => {
	const tight = resolveModel({}, config("small-chat", { contextWindow: 8192 }), registry, "vLLM");
	assert.equal(
		agentContextWarning(tight),
		"Context 8,192 is tight for coding agents with tools (recommended >= 32,768).",
	);

	// Boundary: 16,384 warns; 16,385 and 32,768 do not.
	const atLimit = resolveModel({}, config("limit-chat", { contextWindow: 16384 }), registry, "SGLang");
	assert.match(agentContextWarning(atLimit) ?? "", /Context 16,384 is tight/);

	const aboveLimit = resolveModel({}, config("ok-chat", { contextWindow: 16385 }), registry, "vLLM");
	assert.equal(agentContextWarning(aboveLimit), undefined);

	const spacious = resolveModel({}, config("big-chat", { contextWindow: 32768 }), registry, "vLLM");
	assert.equal(agentContextWarning(spacious), undefined);

	// Hidden chat model -> no warning
	const hidden = resolveModel(
		{ modelOverrides: { "small-chat": { hidden: true } } },
		config("small-chat", { contextWindow: 8192 }),
		registry,
		"vLLM",
	);
	assert.equal(agentContextWarning(hidden), undefined);

	// Non-chat (embedding) model -> no warning even if forced visible
	const embed = resolveModel(
		{ modelOverrides: { "bge-m3-embed": { hidden: false } } },
		config("bge-m3-embed", { contextWindow: 8192, modelType: "embedding" }),
		registry,
		"vLLM",
	);
	assert.equal(agentContextWarning(embed), undefined);
});
