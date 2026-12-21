/**
 * Tests for the pure family logic (families.ts) with the bundled family files.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	EFFORT_SCALE,
	buildFamilyPresets,
	controlSlug,
	detectModelKind,
	hasThinkingControl,
	familyCapabilities,
	familySampling,
	levelKwargs,
	mapLevels,
	matchFamily,
	nearestEffort,
	parseTemplateThinking,
	resolveThinkingProfile,
	validateFamily,
	validateFamilyIndex,
	type ModelFamily,
	type ModelKind,
	type ThinkingProfile,
} from "../extensions/families.ts";
import { loadBundledFamilies } from "../extensions/family-store.ts";
import { buildLevelParams, repetitionPenaltyKeyForServer } from "../extensions/profiles.ts";

const registry = loadBundledFamilies();

function family(id: string): ModelFamily {
	const found = registry.families.find((entry) => entry.id === id);
	assert.ok(found, `the bundled family ${id} exists`);
	return found;
}

// ---------------------------------------------------------------------------
// Match and kind
// ---------------------------------------------------------------------------

/** Model id, expected kind from the name only, expected family id. */
const MODELS: [string, ModelKind, string | undefined][] = [
	// llama-swap ids
	["embed-gemma2", "embedding", undefined],
	["embeddinggemma-2", "embedding", undefined],
	["gemma4-12b", "chat", "gemma4"],
	["gemma4-26b", "chat", "gemma4"],
	["gemma4-31b", "chat", "gemma4"],
	["gemma4-e2b", "chat", "gemma4"],
	["gemma4-e4b", "chat", "gemma4"],
	["llamacpp", "chat", undefined],
	["qwen3-asr-1.7b", "speech-to-text", undefined],
	["qwen3-tts-1.7b-customvoice", "text-to-speech", undefined],
	["qwen3.5-0.8b", "chat", "qwen3.5-small"],
	["qwen3.5-2b", "chat", "qwen3.5-small"],
	["qwen3.5-4b", "chat", "qwen3.5"],
	["qwen3.5-9b", "chat", "qwen3.5"],
	["qwen3.6-35b", "chat", "qwen3.6"],
	["qwen3.8-27b", "chat", "qwen3.8"],
	["stt-qwen3-asr", "speech-to-text", undefined],
	["vllm-omni-tts", "text-to-speech", undefined],
	// oMLX ids
	["Qwen3.8-27B", "chat", "qwen3.8"],
	["qwen3.8-flash", "chat", "qwen3.8"],
	["gemma-4-e4b", "chat", "gemma4"],
	["Inkling-2-Mini", "chat", "inkling2-mini"],
	["Qwen3-ASR", "speech-to-text", undefined],
	["Qwen3-Reranker", "reranker", undefined],
	["MarkItDown", "chat", undefined],
	["clef-flash", "chat", undefined],
	// Engine ids (Ollama and LM Studio on the desktop)
	["qwen3.5-9b:latest", "chat", "qwen3.5"],
	["qwen3.6-35b:latest", "chat", "qwen3.6"],
	["qwen3.5-9b-mtp@q6_k", "chat", "qwen3.5"],
	["qwen3.6-35b-a3b-mtp", "chat", "qwen3.6"],
	["inkling-2-mini:latest", "chat", "inkling2-mini"],
	["inkling-2-mini", "chat", "inkling2-mini"],
	// LM Studio key of 2026-11-28: the publisher and a slash before the name.
	["ggml-org/inkling-2-mini", "chat", "inkling2-mini"],
	["gemma4-e4b:latest", "chat", "gemma4"],
	["gemma-4-e4b-it@q4_k_xl", "chat", "gemma4"],
	["qwen3.8-27b:latest", "chat", "qwen3.8"],
	// LFM3: text and omni are in scope; vision and audio are server-truth only
	["LFM3-1.7B-MLX-8bit", "chat", "lfm3"],
	["LFM3-Omni-2B-MLX-8bit", "chat", "lfm3-omni"],
	["LFM3-Omni", "chat", "lfm3-omni"],
	["LFM3-VL-2B-MLX-8bit", "chat", undefined],
	["LFM3-Audio-2B-MLX-8bit", "chat", undefined],
	// Qwen4: the 35B-A3B MoE. `main` on mac-m3 matches nothing by name (manual override).
	["Qwen4-35B-A3B-oQ4e-mtp", "chat", "qwen4"],
	["qwen4-35b-a3b", "chat", "qwen4"],
	["Qwen4-35B-A3B", "chat", "qwen4"],
	["main", "chat", undefined],
	["main_old", "chat", undefined],
	// Other names
	["Inkling-2-Small", "chat", "inkling2-small"],
	["Inkling", "chat", "inkling"],
	["Qwen3-8B", "chat", "qwen3"],
	["Qwen3.5-9B-MLX-4bit", "chat", "qwen3.5"],
	["Qwen3.6-35B-A3B-oQ4e-mtp", "chat", "qwen3.6"],
	["Huihui-Qwen3.8-27B-abliterated-mlx-4Bit", "chat", "qwen3.8"],
	["Qwen3.8-Flash-Next-UD-Q4_K_XL", "chat", "qwen3.8"],
	["Qwen3-ForcedAligner", "speech-to-text", undefined],
	["qwen-max", "chat", undefined],
	["Qwen2.5-7B", "chat", undefined],
	// Muse Glimmer 1.5 (v1.5 only; v1.0 excluded; prefix dflash-/mmproj- and suffix -assistant are helpers; suffix -dflash stays chat)
	["Muse-Glimmer-1.5-30B", "chat", "muse-glimmer-1.5"],
	["meta-models/Muse-Glimmer-1.5-30B", "chat", "muse-glimmer-1.5"],
	["unsloth/Muse-Glimmer-1.5-30B-GGUF", "chat", "muse-glimmer-1.5"],
	["Duckets/Muse-Glimmer-1.5-30B-MLX-4bit", "chat", "muse-glimmer-1.5"],
	["avi0n/Muse-Glimmer-1.5-30B-oQ4e", "chat", "muse-glimmer-1.5"],
	["muse-glimmer:1.5", "chat", "muse-glimmer-1.5"],
	["muse-glimmer-1.5:30b-q4_K_M-dflash", "chat", "muse-glimmer-1.5"],
	["muse_glimmer_1_5_30b", "chat", "muse-glimmer-1.5"],
	["Muse-Glimmer-30B", "chat", undefined],
	["meta-models/Muse-Glimmer-30B", "chat", undefined],
	["muse-glimmer:30b-q4_K_M-dflash", "chat", undefined],
	["Muse-Glimmer-1.5-30B-assistant", "other", undefined],
	["meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant", "other", undefined],
	["dflash-Muse-Glimmer-1.5-30B-Q4_K", "other", undefined],
	["unsloth/dflash-Muse-Glimmer-1.5-30B-GGUF", "other", undefined],
	["mmproj-Muse-Glimmer-1.5-30B-BF16", "other", undefined],
	["unsloth/mmproj-Muse-Glimmer-1.5-30B", "other", undefined],
	["Muse-Glimmer-1.50-30B", "chat", undefined],
	["Muse-Spark", "chat", undefined],
	// Mistral 5 (NemoChonk): Nano & Flash, -mtp stays chat, mmproj- hidden, older Mistral/Nemotron excluded
	["NemoChonk-Nano-95B-A7B-Preview", "chat", "mistral5-nemochonk"],
	["mistralai/NemoChonk-Nano-95B-A7B-Preview", "chat", "mistral5-nemochonk"],
	["NemoChonk-Flash-422B-A24B-Preview", "chat", "mistral5-nemochonk"],
	["mlx-community/NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp", "chat", "mistral5-nemochonk"],
	["rapidraid/NemoChonk-Nano-95B-A7B-MXFP4-Basalt", "chat", "mistral5-nemochonk"],
	["unsloth/NemoChonk-Nano-95B-A7B-Preview-GGUF:MXFP4", "chat", "mistral5-nemochonk"],
	["NanoChonk", "chat", "mistral5-nemochonk"],
	["Mistral-5-Nano", "chat", "mistral5-nemochonk"],
	["Mistral-5-Flash", "chat", "mistral5-nemochonk"],
	["mistral_large5", "chat", "mistral5-nemochonk"],
	["Mistral-Large-5", "chat", "mistral5-nemochonk"],
	["mmproj-NemoChonk-Nano-95B-A7B-BF16", "other", undefined],
	["unsloth/mmproj-NemoChonk-Nano", "other", undefined],
	["Mistral-Nemo-Instruct-2407", "chat", undefined],
	["Mistral-Small-4", "chat", "mistral-small-4"],
	["Mistral-Large-3", "chat", undefined],
	["Ministral-3", "chat", undefined],
	["Mistral-Multimodal-Embed-1B", "embedding", undefined],
	["Mistral-50B", "chat", undefined],
	// DeepSeek: V4.1, V4, V3.2, V3.1, R1 (R1 precedes qwen3 so R1-Qwen3 distill matches deepseek-r1; base & helpers excluded)
	["deepseek-ai/DeepSeek-V4.1-Flash-1214", "chat", "deepseek-v4.1"],
	["DeepSeek-V4.1-Flash-UD-Q4_K_XL", "chat", "deepseek-v4.1"],
	["unsloth/dflash-DeepSeek-V4.1-Flash", "other", undefined],
	["DeepSeek-V4.1-Base", "chat", undefined],
	["deepseek-ai/DeepSeek-V4-Flash-0731", "chat", "deepseek-v4"],
	["DeepSeek-V4-Pro", "chat", "deepseek-v4"],
	["DeepSeek-V4-Vision", "chat", "deepseek-v4"],
	["unsloth/mmproj-DeepSeek-V4", "other", undefined],
	["DeepSeek-V4-Base", "chat", undefined],
	["deepseek-ai/DeepSeek-V3.2", "chat", "deepseek-v3.2"],
	["DeepSeek-V3.2-Speciale", "chat", "deepseek-v3.2"],
	["DeepSeek-V3.2-Base", "chat", undefined],
	["deepseek-ai/DeepSeek-V3.1-Terminus", "chat", "deepseek-v3.1"],
	["DeepSeek-V3.1-Base", "chat", undefined],
	["deepseek-ai/DeepSeek-R1-0528", "chat", "deepseek-r1"],
	["deepseek-ai/DeepSeek-R1-0528-Qwen3-8B", "chat", "deepseek-r1"],
	["DeepSeek-R1-Distill-Llama-70B", "chat", "deepseek-r1"],
	["DeepSeek-V3-0324", "chat", undefined],
	["DeepSeek-V2.5", "chat", undefined],
	// GLM: 5.3, 5.2, 5/5.1, 4.7, 4.6 (GLM-4.5 omitted; mmproj excluded)
	["zai-org/GLM-5.3", "chat", "glm-5.3"],
	["zai-org/GLM-5.3-Flash", "chat", "glm-5.3"],
	["mmproj-GLM-5.3-Flash-BF16", "other", undefined],
	["zai-org/GLM-5.2", "chat", "glm-5.2"],
	["zai-org/GLM-5", "chat", "glm-5"],
	["zai-org/GLM-5.1", "chat", "glm-5"],
	["zai-org/GLM-4.7", "chat", "glm-4.7"],
	["zai-org/GLM-4.7-Flash", "chat", "glm-4.7"],
	["zai-org/GLM-4.6", "chat", "glm-4.6"],
	["zai-org/GLM-4.6V-Flash", "chat", "glm-4.6"],
	["zai-org/GLM-4.5", "chat", undefined],
	["zai-org/GLM-4.5-Air", "chat", undefined],
	// GPT-OSS
	["openai/gpt-oss-120b", "chat", "gpt-oss"],
	["openai/gpt-oss-20b", "chat", "gpt-oss"],
	["gpt-oss:20b", "chat", "gpt-oss"],
	["gpt-oss", "chat", "gpt-oss"],
	["gpt-ossify", "chat", undefined],
	// MiniMax: M3.1, M3, M2..M2.7
	["MiniMaxAI/MiniMax-M3.1-Flash", "chat", "minimax-m3.1"],
	["mmproj-MiniMax-M3.1-Flash", "other", undefined],
	["MiniMaxAI/MiniMax-M3", "chat", "minimax-m3"],
	["MiniMaxAI/MiniMax-M2", "chat", "minimax-m2"],
	["MiniMaxAI/MiniMax-M2.5", "chat", "minimax-m2"],
	["MiniMaxAI/MiniMax-M2.7", "chat", "minimax-m2"],
	["MiniMax-Text-01", "chat", undefined],
	// K2 Horizon (IFM) + Kimi (Moonshot AI)
	["IFM/K2-Horizon-32B", "chat", "k2-horizon"],
	["IFM/K2-Horizon-MoVA-36B-A4B", "chat", "k2-horizon"],
	["moonshotai/Kimi-K3", "chat", "kimi-k3"],
	["moonshotai/Kimi-K3.1-Pro", "chat", "kimi-k3"],
	["mmproj-Kimi-K3-BF16", "other", undefined],
	["moonshotai/Kimi-K2.7-Code", "chat", "kimi-k2.7-code"],
	["moonshotai/Kimi-K2.6", "chat", "kimi-k2.6"],
	["moonshotai/Kimi-K2.5", "chat", "kimi-k2.5"],
	["moonshotai/Kimi-K2-Thinking", "chat", "kimi-k2-thinking"],
	["moonshotai/Kimi-K2-Instruct", "chat", "kimi-k2"],
	["moonshotai/Kimi-K2-Instruct-0905", "chat", "kimi-k2"],
	["moonshotai/Kimi-K2-Base", "chat", undefined],
	["Kimi-VL-A3B-Instruct", "chat", undefined],
	// Mistral Small 4 & Devstral
	["mistralai/Mistral-Small-4-119B-2603", "chat", "mistral-small-4"],
	["mmproj-Mistral-Small-4-119B", "other", undefined],
	["Mistral-Small-4-119B-eagle", "chat", undefined],
	["Mistral-Small-3.2-24B-Instruct-2506", "chat", undefined],
	["mistralai/Devstral-Small-2-24B-Instruct-2512", "chat", "devstral"],
	["mistralai/Devstral-2-123B-Instruct-2512", "chat", "devstral"],
	["mistralai/Devstral-Small-2507", "chat", "devstral"],
	["mmproj-Devstral-Small-2-24B", "other", undefined],
	// Nemotron-Labs Cascade 3: exact Cascade 3 match; older Nemotron 30B-A3B and specialized Nemotron-Labs excluded
	["nvidia/Nemotron-Labs-Cascade-3-30B-A3B", "chat", "nemotron-cascade-3"],
	["Nemotron-Labs-Cascade-3-30B-A3B-Q4_K_M", "chat", "nemotron-cascade-3"],
	["nemotron-cascade-3", "chat", "nemotron-cascade-3"],
	["nemotron-cascade-3:30b", "chat", "nemotron-cascade-3"],
	["Nemotron_Cascade_3_30B_A3B", "chat", "nemotron-cascade-3"],
	["nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16", "chat", undefined],
	["nvidia/Nemotron-Cascade-2-30B-A3B", "chat", undefined],
	["nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16", "chat", "nemotron-3.5"],
	["nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4", "chat", "nemotron-3.5"],
	["nvidia/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-GGUF", "chat", "nemotron-3.5"],
	["RecursiveSI/flint", "chat", "flint"],
	["unsloth/flint-v1.1-GGUF", "chat", "flint"],
	["nvidia/Nemotron-Labs-Audex-30B-A3B", "chat", undefined],
	["nvidia/Nemotron-Labs-Image-30B-A3B", "chat", undefined],
	["nvidia/NVIDIA-Nemotron-3.5-Transcribe-30B-A4B", "chat", undefined],
	["Nemotron-Cascade-3.5-30B", "chat", undefined],
	["Nemotron-Cascade-30B", "chat", undefined],
];

test("each known model id gets the correct kind and family", () => {
	for (const [id, kind, familyId] of MODELS) {
		assert.equal(detectModelKind(id), kind, `kind of ${id}`);
		assert.equal(matchFamily(registry, id)?.id, familyId, `family of ${id}`);
	}
});

test("the model name is tested when the id does not match", () => {
	assert.equal(matchFamily(registry, "model-a", "Qwen3.8 27B")?.id, "qwen3.8");
	assert.equal(matchFamily(registry.families, "model-a", "Some Model"), undefined);
	assert.equal(detectModelKind("model-a", "Whisper Large"), "speech-to-text");
});

test("the server model type decides the kind before the name", () => {
	const cases: [string, ModelKind][] = [
		["llm", "chat"],
		["vlm", "chat"],
		["audio_stt", "speech-to-text"],
		["audio_tts", "text-to-speech"],
		["tts", "text-to-speech"],
		["embedding", "embedding"],
		["reranker", "reranker"],
		["markitdown", "other"],
		["decision", "other"],
	];
	for (const [serverType, kind] of cases) {
		assert.equal(detectModelKind("Qwen3-ASR", undefined, serverType), kind, serverType);
	}
	assert.equal(detectModelKind("Qwen3-ASR", undefined, ""), "speech-to-text");
});

test("a forced family id replaces the pattern match", () => {
	assert.equal(matchFamily(registry, "Qwen3.8-27B", undefined, "none"), undefined);
	assert.equal(matchFamily(registry, "my-model", undefined, "gemma4")?.id, "gemma4");
	assert.equal(matchFamily(registry, "Qwen3.8-27B", undefined, "not-a-family")?.id, "qwen3.8");
});

test("variants change the capabilities of a matching model only", () => {
	const gemma = family("gemma4");
	assert.equal(familyCapabilities(gemma, "gemma4-e4b").audio, true);
	assert.equal(familyCapabilities(gemma, "gemma-4-E2B-it").audio, true);
	assert.equal(familyCapabilities(gemma, "gemma4-e4b").contextWindow, 131072);
	assert.equal(familyCapabilities(gemma, "gemma4-31b").audio, false);
	assert.equal(familyCapabilities(gemma, "gemma4-31b").contextWindow, 262144);
	assert.equal(familyCapabilities(gemma, "gemma4-31b").image, true);
});

test("variants change the sampling of a matching model only", () => {
	const custom: ModelFamily = {
		...family("qwen3"),
		variants: [{ match: ["8b"], sampling: { on: { temperature: 0.5 } } }],
	};
	assert.deepEqual(familySampling(custom, "Qwen3-8B").on, { temperature: 0.5, topP: 0.95, topK: 20, minP: 0 });
	assert.deepEqual(familySampling(custom, "Qwen3-4B").on, { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
});

test("LFM3: text and omni are covered, vision and audio are not", () => {
	const text = family("lfm3");
	const omni = family("lfm3-omni");
	// text: pure-text chat, general sampling
	assert.deepEqual(familyCapabilities(text, "LFM3-1.7B-MLX-8bit"), {
		image: false,
		audio: false,
		tools: true,
		contextWindow: 200000,
	});
	assert.deepEqual(familySampling(text, "LFM3-1.7B-MLX-8bit"), {
		off: { temperature: 0.1, topK: 50, repetitionPenalty: 1.1 },
		on: { temperature: 0.1, topK: 50, repetitionPenalty: 1.1 },
	});
	// omni: image and audio in, greedy text output, 128000 fallback context
	assert.deepEqual(familyCapabilities(omni, "LFM3-Omni-2B-MLX-8bit"), {
		image: true,
		audio: true,
		tools: true,
		contextWindow: 128000,
	});
	assert.deepEqual(familyCapabilities(omni, "LFM3-Omni"), {
		image: true,
		audio: true,
		tools: true,
		contextWindow: 128000,
	});
	assert.deepEqual(familySampling(omni, "LFM3-Omni"), {
		off: { temperature: 0 },
		on: { temperature: 0 },
	});
	// both families are non-reasoning: no thinking control declared
	assert.equal(text.thinking, undefined);
	assert.equal(omni.thinking, undefined);
});

test("LFM3: the two families never overlap", () => {
	// text ids match the text family only; omni ids match the omni family only
	assert.equal(matchFamily(registry, "LFM3-1.7B-MLX-8bit")?.id, "lfm3");
	assert.equal(matchFamily(registry, "LFM3-Omni-2B-MLX-8bit")?.id, "lfm3-omni");
	assert.equal(matchFamily(registry, "LFM3-Omni")?.id, "lfm3-omni");
	// VL and Audio are out of scope: no family
	assert.equal(matchFamily(registry, "LFM3-VL-2B-MLX-8bit"), undefined);
	assert.equal(matchFamily(registry, "LFM3-Audio-2B-MLX-8bit"), undefined);
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("the bundled data is valid and has the approved values", () => {
	assert.deepEqual(registry.rejected, []);
	assert.equal(validateFamilyIndex(registry.index), null);
	for (const entry of registry.families) assert.equal(validateFamily(entry), null, entry.id);
	assert.deepEqual(family("qwen3.8").thinking?.efforts, ["low", "medium", "xhigh"]);
	assert.deepEqual(family("qwen3.8").sampling.off, {
		temperature: 0.7,
		topP: 0.8,
		topK: 20,
		minP: 0,
		presencePenalty: 1.5,
	});
	assert.equal(family("qwen3.5-small").thinking?.defaultOn, false);
	assert.equal(family("gemma4").thinking?.sendPreserve, false);
	assert.equal(family("qwen3.6").extraPresets?.[0].sampling.presencePenalty, 0);
	// Qwen4: no medium effort, sampling per the official card and the Unsloth guide
	assert.deepEqual(family("qwen4").thinking?.efforts, ["low", "high", "xhigh"]);
	assert.equal(family("qwen4").thinking?.sendPreserve, true);
	assert.equal(family("qwen4").capabilities.contextWindow, 262144);
	assert.deepEqual(family("qwen4").sampling.off, {
		temperature: 0.7,
		topP: 0.8,
		topK: 20,
		minP: 0,
		presencePenalty: 1.5,
	});
	assert.deepEqual(family("qwen4").sampling.on, {
		temperature: 1,
		topP: 0.95,
		topK: 20,
		minP: 0,
		presencePenalty: 0,
	});
	// Muse Glimmer 1.5
	assert.deepEqual(family("muse-glimmer-1.5").capabilities, {
		image: true,
		audio: false,
		tools: true,
		contextWindow: 262144,
	});
	assert.deepEqual(family("muse-glimmer-1.5").thinking, {
		toggle: false,
		efforts: ["low", "medium", "high", "xhigh"],
		readsPreserve: false,
		sendPreserve: false,
		defaultOn: true,
	});
	assert.deepEqual(family("muse-glimmer-1.5").sampling, {
		off: { temperature: 1, topP: 0.95, topK: 64 },
		on: { temperature: 1, topP: 0.95, topK: 64 },
	});
	// Mistral 5 (NemoChonk)
	assert.deepEqual(family("mistral5-nemochonk").capabilities, {
		image: true,
		audio: false,
		tools: true,
		contextWindow: 262144,
	});
	assert.deepEqual(family("mistral5-nemochonk").thinking, {
		toggle: false,
		efforts: ["low", "high", "max"],
		readsPreserve: false,
		sendPreserve: false,
		defaultOn: true,
	});
	assert.deepEqual(family("mistral5-nemochonk").sampling, {
		off: { temperature: 1, topP: 1, minP: 0.005 },
		on: { temperature: 1, topP: 1, minP: 0.005 },
	});
	// Nemotron-Labs Cascade 3
	assert.deepEqual(family("nemotron-cascade-3").capabilities, {
		image: false,
		audio: false,
		tools: true,
		contextWindow: 262144,
	});
	assert.deepEqual(family("nemotron-cascade-3").thinking, {
		toggle: true,
		efforts: [],
		readsPreserve: false,
		sendPreserve: false,
		defaultOn: true,
	});
	assert.deepEqual(family("nemotron-cascade-3").sampling, {
		off: { temperature: 1, topP: 0.95, topK: 0 },
		on: { temperature: 1, topP: 0.95, topK: 0 },
	});
	for (const entry of registry.families) assert.equal(entry.capabilities.tools, true, entry.id);
});

test("validateFamily refuses bad data", () => {
	const good = family("qwen3.8");
	const bad: [string, unknown][] = [
		["not an object", []],
		["unknown key", { ...good, extra: 1 }],
		["empty id", { ...good, id: "" }],
		["empty match", { ...good, match: [] }],
		["regex that does not compile", { ...good, match: ["("] }],
		["regex too long", { ...good, match: ["a".repeat(201)] }],
		["unknown effort", { ...good, thinking: { ...good.thinking, efforts: ["ultra"] } }],
		["bad sampling", { ...good, sampling: { on: { temperature: "hot" } } }],
		["unknown sampling key", { ...good, sampling: { on: { top_p: 1 } } }],
		["bad preset slug", { ...good, extraPresets: [{ slug: "no spaces", thinking: "on", sampling: {} }] }],
		["bad preset thinking", { ...good, extraPresets: [{ slug: "x", thinking: "maybe", sampling: {} }] }],
		["context not an integer", { ...good, capabilities: { contextWindow: 1.5 } }],
		["context not positive", { ...good, capabilities: { contextWindow: 0 } }],
		["variant with no match", { ...good, variants: [{ capabilities: { audio: true } }] }],
		["missing sampling", { ...good, sampling: undefined }],
	];
	for (const [label, value] of bad) assert.equal(typeof validateFamily(value), "string", label);
});

test("validateFamilyIndex refuses bad data", () => {
	const good = registry.index;
	const bad: [string, unknown][] = [
		["unknown schemaVersion", { ...good, schemaVersion: 2 }],
		["revision not an integer", { ...good, revision: 1.5 }],
		["bad date", { ...good, updated: "today" }],
		["file with a path", { ...good, files: ["../qwen3.json"] }],
		["file with a directory", { ...good, files: ["a/qwen3.json"] }],
		["file that is not JSON", { ...good, files: ["qwen3.txt"] }],
		["unknown key", { ...good, extra: true }],
		["bad server value", { ...good, servers: { Ollama: { thinking: "other" } } }],
	];
	for (const [label, value] of bad) assert.equal(typeof validateFamilyIndex(value), "string", label);
});

// ---------------------------------------------------------------------------
// Thinking profile
// ---------------------------------------------------------------------------

const QWEN38_TEMPLATE = `
{%- if enable_thinking is defined and enable_thinking is false %}<think></think>{%- endif %}
{%- if reasoning_effort is defined and reasoning_effort not in ['low', 'medium', 'xhigh'] %}
{{- raise_exception("bad effort") }}
{%- endif %}
{%- if preserve_thinking %}{{ message.reasoning_content }}{%- endif %}`;

const INKLING2_TEMPLATE = `
{%- set effort_map = {"none": 0.0, "minimal": 0.1, "low": 0.25, "medium": 0.5, "high": 0.75, "xhigh": 0.9, "max": 0.99} %}
{%- if reasoning_effort is string %}{%- set effort = effort_map[reasoning_effort] %}{%- endif %}`;

test("parseTemplateThinking reads the controls from the template text", () => {
	assert.deepEqual(parseTemplateThinking(QWEN38_TEMPLATE), {
		toggle: true,
		readsPreserve: true,
		efforts: ["low", "medium", "xhigh"],
	});
	assert.deepEqual(parseTemplateThinking(INKLING2_TEMPLATE), {
		toggle: false,
		readsPreserve: false,
		efforts: [...EFFORT_SCALE],
	});
	assert.deepEqual(parseTemplateThinking("{%- if enable_thinking %}{{ 'low' }}{%- endif %}"), {
		toggle: true,
		readsPreserve: false,
		efforts: null,
	});
	assert.deepEqual(parseTemplateThinking("{%- set effort = reasoning_effort | float %}").efforts, []);
	// Templates that read preserve_reasoning directly (e.g. llama.cpp / Basalt Jinja templates).
	assert.deepEqual(
		parseTemplateThinking(
			"{%- if enable_thinking %}{%- if preserve_reasoning %}{{ message.reasoning_content }}{%- endif %}{%- endif %}",
		),
		{
			toggle: true,
			readsPreserve: true,
			efforts: null,
		},
	);
});

test("resolveThinkingProfile respects preserve_reasoning in raw templates and family sendPreserve", () => {
	const template = "{%- if enable_thinking %}{%- if preserve_reasoning %}{{ message.reasoning_content }}{%- endif %}{%- endif %}";
	assert.deepEqual(resolveThinkingProfile({ chatTemplate: template }, undefined), {
		toggle: true,
		efforts: [],
		preserveThinking: true,
		defaultOn: true,
		source: "template",
	});
	// Gemma 4 family disables sendPreserve even when the template reads preserve_reasoning.
	assert.deepEqual(resolveThinkingProfile({ chatTemplate: template }, family("gemma4")), {
		toggle: true,
		efforts: [],
		preserveThinking: false,
		defaultOn: false,
		source: "template",
	});
});

test("the server report makes the profile of each live model", () => {
	// Qwen3.8-27B
	assert.deepEqual(
		resolveThinkingProfile(
			{ thinkingDefault: true, preserveThinkingDefault: true, reasoningEfforts: ["low", "medium", "xhigh"] },
			family("qwen3.8"),
		),
		{ toggle: true, efforts: ["low", "medium", "xhigh"], preserveThinking: true, defaultOn: true, source: "server" },
	);
	// qwen3.8-flash: the server efforts win over the family efforts
	assert.deepEqual(
		resolveThinkingProfile(
			{ thinkingDefault: true, preserveThinkingDefault: true, reasoningEfforts: ["xhigh", "low", "high", "medium"] },
			family("qwen3.8"),
		)?.efforts,
		["low", "medium", "high", "xhigh"],
	);
	// gemma-4-e4b: the template reads preserve_thinking, but the family does not send it
	assert.deepEqual(
		resolveThinkingProfile(
			{ thinkingDefault: false, preserveThinkingDefault: true, reasoningEfforts: null },
			family("gemma4"),
		),
		{ toggle: true, efforts: [], preserveThinking: false, defaultOn: false, source: "server" },
	);
	// Inkling-2-Mini: an empty effort list uses the family efforts
	assert.deepEqual(
		resolveThinkingProfile(
			{ thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: [] },
			family("inkling2-mini"),
		),
		{ toggle: false, efforts: [...EFFORT_SCALE], preserveThinking: false, defaultOn: true, source: "server" },
	);
	// Qwen4-35B-A3B on oMLX after the template fix: the report names the three efforts.
	assert.deepEqual(
		resolveThinkingProfile(
			{ thinkingDefault: true, preserveThinkingDefault: true, reasoningEfforts: ["low", "high", "xhigh"] },
			family("qwen4"),
		),
		{ toggle: true, efforts: ["low", "high", "xhigh"], preserveThinking: true, defaultOn: true, source: "server" },
	);
	// Qwen4 with no server report: the family decides
	assert.deepEqual(resolveThinkingProfile(undefined, family("qwen4")), {
		toggle: true,
		efforts: ["low", "high", "xhigh"],
		preserveThinking: true,
		defaultOn: true,
		source: "family",
	});
});

test("the server report without a family", () => {
	assert.deepEqual(
		resolveThinkingProfile({ thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: [] }, undefined),
		{ toggle: false, efforts: ["low", "medium", "high"], preserveThinking: false, defaultOn: true, source: "server" },
	);
	assert.equal(
		resolveThinkingProfile({ thinkingDefault: true, preserveThinkingDefault: true }, undefined)?.preserveThinking,
		true,
	);
	assert.equal(
		resolveThinkingProfile({ thinkingDefault: true, preserveThinkingDefault: false }, undefined)?.preserveThinking,
		false,
	);
	assert.deepEqual(resolveThinkingProfile({ thinkingDefault: true, reasoningEfforts: ["ultra", "low"] }, undefined)?.efforts, [
		"low",
	]);
});

test("a server report with no control: no profile, or the no-control profile for an engine that lists capabilities; the family is never used", () => {
	const report = { thinkingDefault: null, preserveThinkingDefault: null, reasoningEfforts: null };
	assert.equal(resolveThinkingProfile(report, undefined), undefined);
	assert.equal(resolveThinkingProfile(report, family("qwen3.8")), undefined);
	const noControl = { toggle: false, efforts: [], preserveThinking: false, defaultOn: true, source: "server" };
	const options = { engineListsCapabilities: true };
	assert.deepEqual(resolveThinkingProfile(report, undefined, options), noControl);
	// The family has efforts and a switch. The server report wins: no control.
	assert.deepEqual(resolveThinkingProfile(report, family("qwen3.8"), options), noControl);
	assert.deepEqual(resolveThinkingProfile(report, family("inkling2-mini"), options), noControl);
	// The default state comes from the family when the report has none.
	assert.equal(resolveThinkingProfile(report, family("qwen3.5-small"), options)?.defaultOn, false);
	assert.equal(hasThinkingControl(noControl), false);
	// A report with a control is not changed by the option.
	assert.equal(resolveThinkingProfile({ ...report, thinkingDefault: true }, undefined, options)?.toggle, true);
	// No report: the option has no effect, and the family decides.
	assert.equal(resolveThinkingProfile(undefined, family("inkling2-mini"), options)?.source, "family");
});

test("the chat template makes the profile when the server has no status fields", () => {
	assert.deepEqual(resolveThinkingProfile({ chatTemplate: QWEN38_TEMPLATE }, undefined), {
		toggle: true,
		efforts: ["low", "medium", "xhigh"],
		preserveThinking: true,
		defaultOn: true,
		source: "template",
	});
	const gemma = resolveThinkingProfile(
		{ chatTemplate: "{% if enable_thinking %}{% endif %}{% if preserve_thinking %}{% endif %}" },
		family("gemma4"),
	);
	assert.deepEqual(gemma, { toggle: true, efforts: [], preserveThinking: false, defaultOn: false, source: "template" });
	assert.equal(resolveThinkingProfile({ chatTemplate: "{{ messages }}" }, family("qwen3.8")), undefined);
});

test("the family makes the profile when the server reports nothing", () => {
	assert.deepEqual(resolveThinkingProfile(undefined, family("qwen3.6")), {
		toggle: true,
		efforts: [],
		preserveThinking: true,
		defaultOn: true,
		source: "family",
	});
	assert.equal(resolveThinkingProfile({}, family("gemma4"))?.preserveThinking, false);
	assert.equal(resolveThinkingProfile({}, family("qwen3.5-small"))?.defaultOn, false);
	assert.equal(resolveThinkingProfile(undefined, undefined), undefined);
	assert.equal(resolveThinkingProfile({}, { ...family("qwen3"), thinking: undefined }), undefined);
});

// ---------------------------------------------------------------------------
// Level map
// ---------------------------------------------------------------------------

function profile(toggle: boolean, efforts: string[], preserveThinking = false): ThinkingProfile {
	return { toggle, efforts, preserveThinking, defaultOn: true, source: "family" };
}

function effortOf(map: ReturnType<typeof mapLevels>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(map.controls).map(([level, control]) => [
			level,
			control.enableThinking === false ? "off" : (control.effort ?? "on"),
		]),
	);
}

test("nearestEffort: a tie goes to the higher effort", () => {
	assert.equal(nearestEffort("high", ["low", "medium", "xhigh"]), "xhigh");
	assert.equal(nearestEffort("minimal", ["low", "medium", "xhigh"]), "low");
	assert.equal(nearestEffort("xhigh", ["none", "minimal", "low", "medium", "high", "max"]), "max");
	assert.equal(nearestEffort("medium", ["medium"]), "medium");
	assert.equal(nearestEffort("medium", []), undefined);
	assert.equal(nearestEffort("ultra", ["low"]), undefined);
});

test("mapLevels: Qwen 3.8 (toggle and low, medium, xhigh)", () => {
	const map = mapLevels(profile(true, ["low", "medium", "xhigh"]));
	assert.deepEqual(effortOf(map), {
		off: "off",
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "xhigh",
		xhigh: "xhigh",
		max: "xhigh",
	});
	assert.deepEqual(map.controls.off, { enableThinking: false });
	assert.deepEqual(map.controls.high, { enableThinking: true, effort: "xhigh" });
	assert.deepEqual(map.thinkingLevelMap, {
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "xhigh",
		xhigh: "xhigh",
		max: "xhigh",
	});
	assert.deepEqual(map.offered, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("mapLevels: Qwen 3.8 Flash (toggle and low, medium, high, xhigh)", () => {
	const map = effortOf(mapLevels(profile(true, ["low", "medium", "high", "xhigh"])));
	assert.equal(map.high, "high");
	assert.equal(map.max, "xhigh");
	assert.equal(map.minimal, "low");
});

test("mapLevels: Qwen 4 (toggle and low, high, xhigh — no medium)", () => {
	const map = mapLevels(profile(true, ["low", "high", "xhigh"]));
	assert.deepEqual(effortOf(map), {
		off: "off",
		minimal: "low",
		low: "low",
		medium: "high",
		high: "high",
		xhigh: "xhigh",
		max: "xhigh",
	});
	assert.deepEqual(map.controls.off, { enableThinking: false });
	assert.deepEqual(map.controls.medium, { enableThinking: true, effort: "high" });
	// The wire never carries "medium": the Qwen4 template rejects it.
	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		const effort = map.thinkingLevelMap[level];
		assert.ok(effort !== "medium" && effort !== undefined, `level ${level}`);
	}
});

test("mapLevels: Inkling (efforts only, no toggle)", () => {
	const map = mapLevels(profile(false, ["none", "minimal", "low", "medium", "high", "max"]));
	assert.deepEqual(effortOf(map), {
		off: "none",
		minimal: "minimal",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "max",
		max: "max",
	});
	assert.deepEqual(map.controls.off, { effort: "none" });
	assert.equal("off" in map.thinkingLevelMap, false);
});

test("mapLevels: Inkling 2 (all seven efforts, no toggle)", () => {
	const map = effortOf(mapLevels(profile(false, [...EFFORT_SCALE])));
	assert.deepEqual(map, {
		off: "none",
		minimal: "minimal",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "max",
	});
});

test("mapLevels: toggle only", () => {
	const map = mapLevels(profile(true, []));
	assert.deepEqual(map.controls.off, { enableThinking: false });
	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		assert.deepEqual(map.controls[level], { enableThinking: true }, level);
	}
	assert.deepEqual(map.offered, ["off", "high"]);
	assert.deepEqual(map.thinkingLevelMap, { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null });
});

// ---------------------------------------------------------------------------
// Presets and routing
// ---------------------------------------------------------------------------

test("levelKwargs and controlSlug", () => {
	const qwen = profile(true, ["low", "medium", "xhigh"], true);
	assert.deepEqual(levelKwargs({ enableThinking: false }, qwen), { enable_thinking: false, preserve_thinking: true });
	assert.deepEqual(levelKwargs({ enableThinking: true, effort: "xhigh" }, qwen), {
		enable_thinking: true,
		reasoning_effort: "xhigh",
		preserve_thinking: true,
	});
	assert.deepEqual(levelKwargs({ effort: "none" }, profile(false, ["none"])), { reasoning_effort: "none" });
	assert.equal(controlSlug({ enableThinking: false }), "instruct");
	assert.equal(controlSlug({ enableThinking: true, effort: "low" }), "thinking-low");
	assert.equal(controlSlug({ effort: "none" }), "thinking-none");
	assert.equal(controlSlug({ enableThinking: true }), "thinking");
});

test("buildFamilyPresets: Qwen 3.8 gives the four known presets", () => {
	const qwen = family("qwen3.8");
	const thinking = resolveThinkingProfile(undefined, qwen);
	assert.ok(thinking);
	const { presets, routing, levelSlugs } = buildFamilyPresets(qwen, thinking, "Qwen3.8-27B");
	assert.deepEqual(
		presets.map((preset) => preset.slug),
		["instruct", "thinking-low", "thinking-medium", "thinking-xhigh"],
	);
	assert.deepEqual(presets[0], {
		slug: "instruct",
		chatTemplateKwargs: { enable_thinking: false, preserve_thinking: true },
		sampling: qwen.sampling.off,
		exposeAsModel: false,
	});
	assert.deepEqual(presets[3], {
		slug: "thinking-xhigh",
		chatTemplateKwargs: { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true },
		sampling: qwen.sampling.on,
		exposeAsModel: false,
	});
	assert.deepEqual(routing, { enabled: true, aliasSlug: "adaptive", levels: levelSlugs });
	assert.deepEqual(levelSlugs, {
		off: "instruct",
		minimal: "thinking-low",
		low: "thinking-low",
		medium: "thinking-medium",
		high: "thinking-xhigh",
		xhigh: "thinking-xhigh",
		max: "thinking-xhigh",
	});
});

test("buildFamilyPresets: a toggle family with an extra preset", () => {
	const qwen = family("qwen3.6");
	const thinking = resolveThinkingProfile(undefined, qwen);
	assert.ok(thinking);
	const { presets, levelSlugs } = buildFamilyPresets(qwen, thinking, "qwen3.6-35b");
	assert.deepEqual(
		presets.map((preset) => preset.slug),
		["instruct", "thinking", "thinking-general"],
	);
	assert.deepEqual(presets[2], {
		slug: "thinking-general",
		chatTemplateKwargs: { enable_thinking: true, preserve_thinking: true },
		sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 0 },
		exposeAsModel: false,
	});
	assert.equal(levelSlugs.off, "instruct");
	assert.equal(levelSlugs.max, "thinking");
});

test("buildFamilyPresets: Inkling has no toggle and one sampling set", () => {
	const inkling = family("inkling");
	const thinking = resolveThinkingProfile(undefined, inkling);
	assert.ok(thinking);
	const { presets, levelSlugs } = buildFamilyPresets(inkling, thinking, "Inkling");
	assert.deepEqual(
		presets.map((preset) => preset.slug),
		["thinking-none", "thinking-minimal", "thinking-low", "thinking-medium", "thinking-high", "thinking-max"],
	);
	assert.deepEqual(presets[0].chatTemplateKwargs, { reasoning_effort: "none" });
	assert.deepEqual(presets[0].sampling, inkling.sampling.on);
	assert.equal(levelSlugs.off, "thinking-none");
	assert.equal(levelSlugs.xhigh, "thinking-max");
});

test("no thinking control: every level has no value, pi offers off only, and the one preset is 'default'", () => {
	const none: ThinkingProfile = { toggle: false, efforts: [], preserveThinking: false, defaultOn: true, source: "server" };
	const map = mapLevels(none);
	assert.deepEqual(map.offered, ["off"]);
	assert.deepEqual(map.thinkingLevelMap, {});
	for (const control of Object.values(map.controls)) assert.deepEqual(control, {});
	assert.equal(controlSlug({}), "default");
	assert.deepEqual(levelKwargs({}, none), {});

	const inkling = family("inkling2-mini");
	const built = buildFamilyPresets(inkling, none, "ggml-org/inkling-2-mini");
	assert.deepEqual(built.presets, [{ slug: "default", sampling: { temperature: 1 }, exposeAsModel: false }]);
	assert.deepEqual(Object.values(built.levelSlugs), Array(7).fill("default"));
	assert.deepEqual(built.routing, { enabled: true, aliasSlug: "adaptive", levels: built.levelSlugs });

	// The sampling of the default state: off for a family with defaultOn false. Each extra preset keeps its sampling only.
	const qwen36 = family("qwen3.6");
	const off = buildFamilyPresets(qwen36, { ...none, defaultOn: false }, "qwen3.6-35b");
	assert.deepEqual(off.presets.map((p) => [p.slug, p.sampling, p.chatTemplateKwargs]), [
		["default", qwen36.sampling.off, undefined],
		["thinking-general", qwen36.extraPresets?.[0].sampling, undefined],
	]);
	assert.deepEqual(buildFamilyPresets(qwen36, none, "qwen3.6-35b").presets[0].sampling, qwen36.sampling.on);

	// No family, or no sampling on the side of the default state: no preset.
	assert.deepEqual(buildFamilyPresets(undefined, none, "unknown").presets, []);
	const offOnly: ModelFamily = { ...inkling, sampling: { off: { temperature: 0.5 } } };
	assert.deepEqual(buildFamilyPresets(offOnly, none, "inkling-2-mini").presets, []);
});

test("buildFamilyPresets: no family gives presets with no sampling", () => {
	const { presets } = buildFamilyPresets(undefined, profile(true, []), "unknown-model");
	assert.deepEqual(presets, [
		{ slug: "instruct", chatTemplateKwargs: { enable_thinking: false }, exposeAsModel: false },
		{ slug: "thinking", chatTemplateKwargs: { enable_thinking: true }, exposeAsModel: false },
	]);
});

test("muse-glimmer-1.5: mapLevels, buildFamilyPresets, and buildLevelParams across all 5 servers", () => {
	const muse = family("muse-glimmer-1.5");
	const thinking = resolveThinkingProfile(undefined, muse);
	assert.ok(thinking);
	const map = mapLevels(thinking);
	assert.deepEqual(effortOf(map), {
		off: "low",
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "xhigh",
	});
	assert.deepEqual(map.offered, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

	const { presets, levelSlugs } = buildFamilyPresets(muse, thinking, "Muse-Glimmer-1.5-30B");
	assert.deepEqual(
		presets.map((p) => p.slug),
		["thinking-low", "thinking-medium", "thinking-high", "thinking-xhigh"],
	);
	assert.equal(levelSlugs.off, "thinking-low");
	assert.equal(levelSlugs.max, "thinking-xhigh");

	const bySlug = Object.fromEntries(presets.map((p) => [p.slug, p]));
	for (const serverType of ["oMLX", "llama.cpp", "Basalt"]) {
		const opts = { serverType, thinkingTransport: "chat-template" as const, repetitionPenaltyKey: repetitionPenaltyKeyForServer(serverType) };
		assert.deepEqual(buildLevelParams(bySlug["thinking-low"], thinking, opts), {
			temperature: 1,
			top_p: 0.95,
			top_k: 64,
			chat_template_kwargs: { reasoning_effort: "low" },
		}, `${serverType} low`);
		assert.deepEqual(buildLevelParams(bySlug["thinking-xhigh"], thinking, opts), {
			temperature: 1,
			top_p: 0.95,
			top_k: 64,
			chat_template_kwargs: { reasoning_effort: "xhigh" },
		}, `${serverType} xhigh`);
	}
	// Ollama: top-level transport clamps xhigh -> high and strips top_k.
	assert.deepEqual(
		buildLevelParams(bySlug["thinking-xhigh"], thinking, { serverType: "Ollama", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 0.95, reasoning_effort: "high" },
	);
	assert.deepEqual(
		buildLevelParams(bySlug["thinking-low"], thinking, { serverType: "Ollama", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 0.95, reasoning_effort: "low" },
	);
	// LM Studio: top-level transport keeps xhigh and top_k.
	assert.deepEqual(
		buildLevelParams(bySlug["thinking-xhigh"], thinking, { serverType: "LM Studio", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 0.95, top_k: 64, reasoning_effort: "xhigh" },
	);
});

test("mistral5-nemochonk: mapLevels, oMLX empty-efforts fallback, buildFamilyPresets, and buildLevelParams across all 5 servers", () => {
	const chonk = family("mistral5-nemochonk");
	const thinking = resolveThinkingProfile(undefined, chonk);
	assert.ok(thinking);
	const map = mapLevels(thinking);
	assert.deepEqual(effortOf(map), {
		off: "low",
		minimal: "low",
		low: "low",
		medium: "high",
		high: "high",
		xhigh: "max",
		max: "max",
	});
	assert.deepEqual(map.offered, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

	// oMLX synthetic template reports thinking_default=true + reasoning_efforts=[] -> family fills ["low", "high", "max"].
	assert.deepEqual(
		resolveThinkingProfile({ thinkingDefault: true, preserveThinkingDefault: null, reasoningEfforts: [] }, chonk),
		{ toggle: true, efforts: ["low", "high", "max"], preserveThinking: false, defaultOn: true, source: "server" },
	);

	const { presets, levelSlugs } = buildFamilyPresets(chonk, thinking, "NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp");
	assert.deepEqual(
		presets.map((p) => p.slug),
		["thinking-low", "thinking-high", "thinking-max"],
	);
	assert.equal(levelSlugs.off, "thinking-low");
	assert.equal(levelSlugs.medium, "thinking-high");
	assert.equal(levelSlugs.xhigh, "thinking-max");
	assert.equal(levelSlugs.max, "thinking-max");

	const bySlug = Object.fromEntries(presets.map((p) => [p.slug, p]));
	for (const serverType of ["oMLX", "llama.cpp", "Basalt"]) {
		const opts = { serverType, thinkingTransport: "chat-template" as const, repetitionPenaltyKey: repetitionPenaltyKeyForServer(serverType) };
		assert.deepEqual(buildLevelParams(bySlug["thinking-low"], thinking, opts), {
			temperature: 1,
			top_p: 1,
			min_p: 0.005,
			chat_template_kwargs: { reasoning_effort: "low" },
		}, `${serverType} low`);
		assert.deepEqual(buildLevelParams(bySlug["thinking-max"], thinking, opts), {
			temperature: 1,
			top_p: 1,
			min_p: 0.005,
			chat_template_kwargs: { reasoning_effort: "max" },
		}, `${serverType} max`);
	}
	// Ollama: top-level transport clamps max -> high and strips min_p.
	assert.deepEqual(
		buildLevelParams(bySlug["thinking-max"], thinking, { serverType: "Ollama", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 1, reasoning_effort: "high" },
	);
	// LM Studio: top-level transport clamps max -> xhigh and keeps min_p.
	assert.deepEqual(
		buildLevelParams(bySlug["thinking-max"], thinking, { serverType: "LM Studio", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 1, min_p: 0.005, reasoning_effort: "xhigh" },
	);
});

test("nemotron-cascade-3: mapLevels, buildFamilyPresets, and buildLevelParams across all 5 servers", () => {
	const cascade = family("nemotron-cascade-3");
	const thinking = resolveThinkingProfile(undefined, cascade);
	assert.ok(thinking);
	const map = mapLevels(thinking);
	assert.deepEqual(map.offered, ["off", "high"]);
	assert.deepEqual(map.controls.off, { enableThinking: false });
	assert.deepEqual(map.controls.high, { enableThinking: true });

	const { presets, levelSlugs } = buildFamilyPresets(cascade, thinking, "nvidia/Nemotron-Labs-Cascade-3-30B-A3B");
	assert.deepEqual(
		presets.map((p) => p.slug),
		["instruct", "thinking"],
	);
	assert.equal(levelSlugs.off, "instruct");
	assert.equal(levelSlugs.high, "thinking");
	assert.equal(levelSlugs.max, "thinking");

	const bySlug = Object.fromEntries(presets.map((p) => [p.slug, p]));
	for (const serverType of ["oMLX", "llama.cpp", "Basalt"]) {
		const opts = { serverType, thinkingTransport: "chat-template" as const, repetitionPenaltyKey: repetitionPenaltyKeyForServer(serverType) };
		assert.deepEqual(buildLevelParams(bySlug.instruct, thinking, opts), {
			temperature: 1,
			top_p: 0.95,
			top_k: 0,
			chat_template_kwargs: { enable_thinking: false },
		}, `${serverType} instruct`);
		assert.deepEqual(buildLevelParams(bySlug.thinking, thinking, opts), {
			temperature: 1,
			top_p: 0.95,
			top_k: 0,
			chat_template_kwargs: { enable_thinking: true },
		}, `${serverType} thinking`);
	}
	// Ollama: top-level transport maps off -> none, on -> medium, and strips top_k.
	assert.deepEqual(
		buildLevelParams(bySlug.instruct, thinking, { serverType: "Ollama", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 0.95, reasoning_effort: "none" },
	);
	assert.deepEqual(
		buildLevelParams(bySlug.thinking, thinking, { serverType: "Ollama", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 0.95, reasoning_effort: "medium" },
	);
	// LM Studio: top-level transport maps off -> none, on -> medium, and keeps top_k: 0.
	assert.deepEqual(
		buildLevelParams(bySlug.instruct, thinking, { serverType: "LM Studio", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 0.95, top_k: 0, reasoning_effort: "none" },
	);
	assert.deepEqual(
		buildLevelParams(bySlug.thinking, thinking, { serverType: "LM Studio", thinkingTransport: "top-level" }),
		{ temperature: 1, top_p: 0.95, top_k: 0, reasoning_effort: "medium" },
	);
});

test("DeepSeek families: variants, mapLevels, presets, and vLLM/SGLang transport", () => {
	// V4.1: toggle + low/high/max, image=true, conservative 262144 fallback
	const v41 = family("deepseek-v4.1");
	const t41 = resolveThinkingProfile(undefined, v41);
	assert.ok(t41);
	assert.deepEqual(effortOf(mapLevels(t41)), {
		off: "off",
		minimal: "low",
		low: "low",
		medium: "high",
		high: "high",
		xhigh: "max",
		max: "max",
	});
	const p41 = buildFamilyPresets(v41, t41, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
	assert.deepEqual(
		p41.presets.map((p) => p.slug),
		["instruct", "thinking-low", "thinking-high", "thinking-max"],
	);
	for (const serverType of ["vLLM", "SGLang", "oMLX"]) {
		assert.deepEqual(
			buildLevelParams(p41.presets[3], t41, { serverType, thinkingTransport: "chat-template" }),
			{
				temperature: 1,
				top_p: 1,
				top_k: 0,
				min_p: 0,
				chat_template_kwargs: { enable_thinking: true, reasoning_effort: "max" },
			},
			`${serverType} deepseek-v4.1 max`,
		);
	}
	// V4: vision variant + thinking-agentic extra preset
	const v4 = family("deepseek-v4");
	assert.equal(familyCapabilities(v4, "DeepSeek-V4-Flash-0731").image, false);
	assert.equal(familyCapabilities(v4, "DeepSeek-V4-Vision").image, true);
	const t4 = resolveThinkingProfile(undefined, v4);
	assert.ok(t4);
	assert.deepEqual(
		buildFamilyPresets(v4, t4, "DeepSeek-V4-Flash-0731").presets.map((p) => p.slug),
		["instruct", "thinking-low", "thinking-high", "thinking-max", "thinking-agentic"],
	);
	// V3.2: Speciale disables tools; defaultOn=false
	const v32 = family("deepseek-v3.2");
	assert.equal(familyCapabilities(v32, "DeepSeek-V3.2").tools, true);
	assert.equal(familyCapabilities(v32, "DeepSeek-V3.2-Speciale").tools, false);
	assert.equal(v32.thinking?.defaultOn, false);
	// R1: always-thinking (no thinking control) and 131072 context on distill/qwen/llama variants
	const r1 = family("deepseek-r1");
	assert.equal(r1.thinking, undefined);
	assert.equal(familyCapabilities(r1, "DeepSeek-R1-0528").contextWindow, 163840);
	assert.equal(familyCapabilities(r1, "DeepSeek-R1-0528-Qwen3-8B").contextWindow, 131072);
	assert.equal(familyCapabilities(r1, "DeepSeek-R1-Distill-Llama-70B").contextWindow, 131072);
});

test("GLM families: variants, clear_thinking (no sendPreserve), efforts, and extra presets", () => {
	// GLM 5.3: no toggle, low/high/max (off -> low), Flash has vision, agentic extra preset
	const g53 = family("glm-5.3");
	assert.equal(familyCapabilities(g53, "zai-org/GLM-5.3").image, false);
	assert.equal(familyCapabilities(g53, "zai-org/GLM-5.3-Flash").image, true);
	const t53 = resolveThinkingProfile(undefined, g53);
	assert.ok(t53);
	assert.equal(t53.preserveThinking, false);
	assert.deepEqual(effortOf(mapLevels(t53)), {
		off: "low",
		minimal: "low",
		low: "low",
		medium: "high",
		high: "high",
		xhigh: "max",
		max: "max",
	});
	assert.deepEqual(
		buildFamilyPresets(g53, t53, "GLM-5.3").presets.map((p) => p.slug),
		["thinking-low", "thinking-high", "thinking-max", "thinking-agentic"],
	);
	// GLM 5.2: toggle + high/max
	const g52 = family("glm-5.2");
	const t52 = resolveThinkingProfile(undefined, g52);
	assert.ok(t52);
	assert.deepEqual(
		buildFamilyPresets(g52, t52, "GLM-5.2").presets.map((p) => p.slug),
		["instruct", "thinking-high", "thinking-max", "thinking-agentic"],
	);
	// GLM 5 & 4.7: toggle only + thinking-coding extra preset with repetitionPenalty=1
	for (const id of ["glm-5", "glm-4.7"]) {
		const fam = family(id);
		const t = resolveThinkingProfile(undefined, fam);
		assert.ok(t);
		const { presets } = buildFamilyPresets(fam, t, id);
		assert.deepEqual(
			presets.map((p) => p.slug),
			["instruct", "thinking", "thinking-coding"],
		);
		assert.equal(presets[2].sampling?.temperature, 0.7);
		assert.equal(presets[2].sampling?.repetitionPenalty, 1);
	}
	// GLM 4.6: 4.6V variant changes image, contextWindow, and sampling
	const g46 = family("glm-4.6");
	assert.equal(familyCapabilities(g46, "GLM-4.6").image, false);
	assert.equal(familyCapabilities(g46, "GLM-4.6").contextWindow, 202752);
	assert.equal(familyCapabilities(g46, "GLM-4.6V-Flash").image, true);
	assert.equal(familyCapabilities(g46, "GLM-4.6V-Flash").contextWindow, 131072);
	assert.deepEqual(familySampling(g46, "GLM-4.6V").on, {
		temperature: 0.8,
		topP: 0.6,
		topK: 2,
		repetitionPenalty: 1.1,
	});
});

test("GPT-OSS and MiniMax families: efforts, variants, and presets", () => {
	// GPT-OSS: no toggle, low/medium/high (off -> low)
	const oss = family("gpt-oss");
	const tOss = resolveThinkingProfile(undefined, oss);
	assert.ok(tOss);
	assert.deepEqual(effortOf(mapLevels(tOss)), {
		off: "low",
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "high",
		max: "high",
	});
	assert.deepEqual(
		buildFamilyPresets(oss, tOss, "openai/gpt-oss-120b").presets.map((p) => p.slug),
		["thinking-low", "thinking-medium", "thinking-high"],
	);
	// MiniMax M3.1: no toggle, low..max (5 efforts, off -> low)
	const m31 = family("minimax-m3.1");
	const t31 = resolveThinkingProfile(undefined, m31);
	assert.ok(t31);
	assert.deepEqual(
		buildFamilyPresets(m31, t31, "MiniMax-M3.1-Flash").presets.map((p) => p.slug),
		["thinking-low", "thinking-medium", "thinking-high", "thinking-xhigh", "thinking-max"],
	);
	// MiniMax M3: toggle only, topK=40
	const m3 = family("minimax-m3");
	const t3 = resolveThinkingProfile(undefined, m3);
	assert.ok(t3);
	assert.deepEqual(
		buildFamilyPresets(m3, t3, "MiniMax-M3").presets.map((p) => p.slug),
		["instruct", "thinking"],
	);
	// MiniMax M2: always-thinking (no control), M2.7 context 204800
	const m2 = family("minimax-m2");
	assert.equal(m2.thinking, undefined);
	assert.equal(familyCapabilities(m2, "MiniMax-M2.5").contextWindow, 196608);
	assert.equal(familyCapabilities(m2, "MiniMax-M2.7").contextWindow, 204800);
});

test("K2 Horizon (IFM) and Kimi families: thinking controls, preserve_thinking, and variants", () => {
	// K2 Horizon: no toggle, low/medium/high
	const kh = family("k2-horizon");
	const tKh = resolveThinkingProfile(undefined, kh);
	assert.ok(tKh);
	assert.deepEqual(
		buildFamilyPresets(kh, tKh, "IFM/K2-Horizon-32B").presets.map((p) => p.slug),
		["thinking-low", "thinking-medium", "thinking-high"],
	);
	// Kimi K3: no toggle, low/high/max + thinking-agentic
	const k3 = family("kimi-k3");
	const tK3 = resolveThinkingProfile(undefined, k3);
	assert.ok(tK3);
	assert.deepEqual(
		buildFamilyPresets(k3, tK3, "moonshotai/Kimi-K3.1-Pro").presets.map((p) => p.slug),
		["thinking-low", "thinking-high", "thinking-max", "thinking-agentic"],
	);
	// Kimi K2.6: reads & sends preserve_thinking, off T=0.6 vs on T=1
	const k26 = family("kimi-k2.6");
	const tK26 = resolveThinkingProfile(undefined, k26);
	assert.ok(tK26);
	assert.equal(tK26.preserveThinking, true);
	const p26 = buildFamilyPresets(k26, tK26, "moonshotai/Kimi-K2.6");
	assert.deepEqual(p26.presets[0].chatTemplateKwargs, { enable_thinking: false, preserve_thinking: true });
	assert.equal(p26.presets[0].sampling?.temperature, 0.6);
	assert.equal(p26.presets[1].sampling?.temperature, 1);
	// Kimi K2.5: toggle only, no preserve_thinking, minP=0.01
	const k25 = family("kimi-k2.5");
	assert.equal(resolveThinkingProfile(undefined, k25)?.preserveThinking, false);
	assert.equal(k25.sampling.on?.minP, 0.01);
	// Kimi K2.7 Code, K2 Thinking, K2 Instruct: no thinking control; K2-0905 bumps context to 262144
	assert.equal(family("kimi-k2.7-code").thinking, undefined);
	assert.equal(family("kimi-k2-thinking").thinking, undefined);
	const k2 = family("kimi-k2");
	assert.equal(k2.thinking, undefined);
	assert.equal(familyCapabilities(k2, "Kimi-K2-Instruct").contextWindow, 131072);
	assert.equal(familyCapabilities(k2, "Kimi-K2-Instruct-0905").contextWindow, 262144);
});

test("Mistral Small 4 and Devstral families: none/high efforts and vision/context variants", () => {
	// Mistral Small 4: no toggle, efforts=["none", "high"], defaultOn=false
	const ms4 = family("mistral-small-4");
	const tMs4 = resolveThinkingProfile(undefined, ms4);
	assert.ok(tMs4);
	assert.equal(tMs4.defaultOn, false);
	const map = mapLevels(tMs4);
	// On scale none(0)..high(4), low(2) ties between none and high -> tie goes to higher effort ("high").
	assert.deepEqual(effortOf(map), {
		off: "none",
		minimal: "none",
		low: "high",
		medium: "high",
		high: "high",
		xhigh: "high",
		max: "high",
	});
	const { presets } = buildFamilyPresets(ms4, tMs4, "Mistral-Small-4-119B-2603");
	assert.deepEqual(
		presets.map((p) => p.slug),
		["thinking-none", "thinking-high"],
	);
	assert.deepEqual(presets[0].chatTemplateKwargs, { reasoning_effort: "none" });
	assert.deepEqual(presets[1].chatTemplateKwargs, { reasoning_effort: "high" });
	// Devstral: non-reasoning, Small-2-24B-2512 has vision + 262144, Devstral-2-123B-2512 is text-only + 262144, Small-2507 is text-only + 131072
	const dev = family("devstral");
	assert.equal(dev.thinking, undefined);
	assert.deepEqual(familyCapabilities(dev, "Devstral-Small-2-24B-Instruct-2512"), {
		image: true,
		audio: false,
		tools: true,
		contextWindow: 262144,
	});
	assert.deepEqual(familyCapabilities(dev, "Devstral-2-123B-Instruct-2512"), {
		image: false,
		audio: false,
		tools: true,
		contextWindow: 262144,
	});
	assert.deepEqual(familyCapabilities(dev, "Devstral-Small-2507"), {
		image: false,
		audio: false,
		tools: true,
		contextWindow: 131072,
	});
});

test("Flint and Nemotron 3.5 families: matching, exclusions, variants, and sampling", () => {
	// Flint: always-thinking coding agent MoE (no toggle/efforts), T=1.0, topP=0.95, topK=20
	assert.equal(matchFamily(registry, "RecursiveSI/flint")?.id, "flint");
	assert.equal(matchFamily(registry, "unsloth/flint-v1.1-GGUF")?.id, "flint");
	assert.equal(matchFamily(registry, "flintstone-7b"), undefined);
	const fl = family("flint");
	assert.equal(fl.thinking, undefined);
	assert.deepEqual(familyCapabilities(fl, "RecursiveSI/flint-v1.1"), {
		image: false,
		audio: false,
		tools: true,
		contextWindow: 262144,
	});
	assert.deepEqual(fl.sampling.on, { temperature: 1, topP: 0.95, topK: 20 });

	// Nemotron 3.5: matches Lightning (text-only), Super-VL (+vision), Bolt (+vision); excludes Cascade 3 & non-chat models
	assert.equal(matchFamily(registry, "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16")?.id, "nemotron-3.5");
	assert.equal(matchFamily(registry, "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4")?.id, "nemotron-3.5");
	assert.equal(matchFamily(registry, "nvidia/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-GGUF")?.id, "nemotron-3.5");
	assert.equal(matchFamily(registry, "nvidia/Nemotron-Labs-Cascade-3-30B-A3B")?.id, "nemotron-cascade-3");
	assert.equal(matchFamily(registry, "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16"), undefined);
	assert.equal(matchFamily(registry, "nvidia/Nemotron-3.5-Parse"), undefined);
	assert.equal(matchFamily(registry, "nvidia/Nemotron-3.5-Content-Safety"), undefined);

	const n35 = family("nemotron-3.5");
	const tN35 = resolveThinkingProfile(undefined, n35);
	assert.ok(tN35);
	assert.equal(tN35.toggle, true);
	assert.deepEqual(tN35.efforts, []);
	assert.equal(tN35.preserveThinking, false);
	assert.equal(tN35.defaultOn, true);
	assert.equal(familyCapabilities(n35, "NVIDIA-Nemotron-3.5-Lightning-30B-A3B").image, false);
	assert.equal(familyCapabilities(n35, "NVIDIA-Nemotron-3.5-Super-VL-120B-A12B").image, true);
	assert.equal(familyCapabilities(n35, "NVIDIA-Nemotron-3.5-Bolt-74B-A9B").image, true);
	assert.deepEqual(n35.sampling.on, { temperature: 1, topP: 0.95 });
});
