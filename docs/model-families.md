# Model families

A family file holds the facts that a server does not always report: the thinking controls of the chat template, the sampling values and the fallback capabilities.
The files are in `families/`. `families/index.json` lists them in match order. The first family that matches a model wins.

The order of trust for the thinking controls is:

1. The server report (oMLX `/v1/models/status`, Ollama `capabilities` of `/api/tags`, LM Studio `capabilities.reasoning` of `/api/v1/models`).
2. The chat template text (llama.cpp `/props`).
3. The family file.

Ollama and LM Studio list the capabilities of each model. When that list has no thinking capability, the model has no thinking control, and the family file is not used for thinking. The family sampling still applies.

## 1. Live server profiles (read 2026-11-27)

The host names are neutral names: `omlx-host-1` and `omlx-host-2` are oMLX servers, and `swap-host` is a llama-swap server.

### oMLX: `/v1/models/status`

| Model | `model_type` | `thinking_default` | `preserve_thinking_default` | `reasoning_efforts` |
| --- | --- | --- | --- | --- |
| `Qwen3.8-27B` (alias) | `vlm` | `true` | `true` | `["low","medium","xhigh"]` |
| `qwen3.8-flash` (local GGUF template) | `vlm` | `true` | `true` | `["low","medium","high","xhigh"]` |
| `gemma-4-e4b` | `vlm` | `false` | `true` | `null` |
| `Inkling-2-Mini` | `vlm` | `null` | `null` | `[]` |
| `Qwen3-ASR` | `audio_stt` | not applicable | not applicable | not applicable |
| `Qwen3-Reranker` | `reranker` | not applicable | not applicable | not applicable |
| `embeddinggemma-2` | `embedding` | not applicable | not applicable | not applicable |
| `MarkItDown` | `markitdown` | not applicable | not applicable | not applicable |
| `clef-flash` | `decision` | not applicable | not applicable | not applicable |

Meaning of the fields (from the oMLX source):

- `thinking_default` is a boolean: the template has the `enable_thinking` toggle, and the value is its default. `null`: the template has no toggle.
- `preserve_thinking_default` is a boolean: the template reads `preserve_thinking`. `null`: the template does not read it.
- `reasoning_efforts` is `null`: the template does not read `reasoning_effort`.
- `reasoning_efforts` is `[]`: the template reads `reasoning_effort`, but it names none of the standard levels. The local Inkling 2 Mini template maps `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max` to numbers. It also takes a number from 0.0 to 0.99.
- oMLX reports image input through `model_type`: `vlm` is yes, `llm` is no. The `/v1/models` entries have `model_type` too.
- Each status entry has `id` (the real name) and an optional `model_alias` (the id that `/v1/models` shows). The extension matches the two.
- `engine_type` can be `batched` when `model_type` is `llm`. Thus `model_type` is read first.

### LFM3 (oMLX, read 2026-11-29)

Both oMLX servers report the LFM3 models with `model_type: "vlm"` and `engine_type: "vlm"`.

| Model (omlx-host-2 or omlx-host-1) | `max_context_window` | `max_tokens` | `thinking_default` | `preserve_thinking_default` | `reasoning_efforts` |
| --- | --- | --- | --- | --- | --- |
| `LFM3-1.7B-MLX-8bit` (omlx-host-2) | 200000 | 32000 | `true` | `true` | `null` |
| `LFM3-VL-2B-MLX-8bit` (omlx-host-2) | 128000 | 32000 | `true` | `true` | `null` |
| `LFM3-Audio-2B-MLX-8bit` (omlx-host-2) | 200000 | 32000 | `null` | `true` | `null` |
| `LFM3-Omni-2B-MLX-8bit` (omlx-host-2) | 128000 | 32000 | `false` | `true` | `null` |
| `LFM3-Omni` (alias of `LFM3-Omni-2B-MLX-8bit`, omlx-host-1) | 128000 | 32768 | `false` | `true` | `null` |

Only the text and omni models are covered by a family file (see section 2). The vision and audio models are out of scope for this goal and fall back to the server report.

### llama-swap (`swap-host`)

- The server type is `OpenAI-compatible`.
- `/props` gives 404. No chat template is available.
- Thus the family file is the fallback for each model on this server.
- Model ids: `embed-gemma2`, `embeddinggemma-2`, `gemma4-12b`, `gemma4-26b`, `gemma4-31b`, `gemma4-e2b`, `gemma4-e4b`, `llamacpp`, `qwen3-asr-1.7b`, `qwen3-tts-1.7b-customvoice`, `qwen3.5-0.8b`, `qwen3.5-2b`, `qwen3.5-4b`, `qwen3.5-9b`, `qwen3.6-35b`, `qwen3.8-27b`, `stt-qwen3-asr`, `vllm-omni-tts`.

### Ollama and LM Studio (`swap-host` at `/upstream/ollama` and `/upstream/lmstudio`, read 2026-11-28)

- The thinking values go out as a top-level `reasoning_effort` (`servers` in `families/index.json`). Ollama 0.40.18 accepts `none` to `high`. LM Studio 2.83.0 accepts `none` to `xhigh`.
- Gemma 4 and the Qwen models of the test server report a thinking control on both engines.
- Inkling 2 Mini reports no thinking capability on both engines. Thus it gets no thinking value, and the `inkling2-mini` efforts do not apply there. Its family sampling (`temperature` 1.0) still goes out.
- `docs/providers/ollama.md` and `docs/providers/lm-studio.md` have the full answers.

### llama.cpp

- `/props` is the answer for one model. The extension applies it when the catalogue has one model, or when a model id is equal to `model_alias` or to the file name of `model_path` (with or without `.gguf`).
- A `/props` answer with `role: "router"` is applied to no model.

### Model kind

The model kind decides before the family. A model that is not a chat model gets no chat family behaviour.

| Server `model_type` | Kind |
| --- | --- |
| `llm`, `vlm` | chat |
| `audio_stt` | speech-to-text |
| `audio_tts`, `tts` | text-to-speech |
| `embedding` | embedding |
| `reranker` | reranker |
| other values | other |

With no server value, the name decides: `asr`, `stt`, `whisper` or `aligner` is speech-to-text, `tts` is text-to-speech, `embed` is embedding, `rerank` is reranker, and helper prefixes/suffixes (`dflash-*`, `mmproj-*`, `*-assistant`) are `other` (hidden by default; chat models with `-dflash` or `-mtp` suffixes remain `chat`). All other names are chat.

## 2. Thinking controls of each family

"Toggle" is `enable_thinking`. "Efforts" are the names that the template reads from `reasoning_effort`.

| Family id | Toggle | Efforts | Reads `preserve_thinking` | Default on | Send preserve | Template source |
| --- | --- | --- | --- | --- | --- | --- |
| `qwen4` (35B-A3B) | yes | low, high, xhigh | yes | yes | yes | <https://huggingface.co/Qwen/Qwen4-35B-A3B/raw/main/tokenizer-compat/chat_template.jinja> |
| `qwen3` | yes | none | no | yes | no | <https://huggingface.co/Qwen/Qwen3-8B/raw/main/tokenizer_config.json> |
| `qwen3.5-small` (0.8B, 2B) | yes | none | no | no | no | <https://huggingface.co/Qwen/Qwen3.5-0.8B/raw/main/chat_template.jinja> |
| `qwen3.5` (4B and larger) | yes | none | no | yes | no | <https://huggingface.co/Qwen/Qwen3.5-9B/raw/main/chat_template.jinja> |
| `qwen3.6` | yes | none | yes | yes | yes | <https://huggingface.co/Qwen/Qwen3.6-35B-A3B/raw/main/chat_template.jinja> |
| `qwen3.8` (27B, Flash) | yes | low, medium, xhigh | yes | yes | yes | <https://huggingface.co/Qwen/Qwen3.8-27B/raw/main/chat_template.jinja> |
| `deepseek-v4.1` (Flash) | yes | low, high, max | no | yes | no | <https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/raw/main/chat_template.jinja> |
| `deepseek-v4` (Flash, Pro) | yes | low, high, max | no | yes | no | <https://raw.githubusercontent.com/ggml-org/llama.cpp/master/models/templates/deepseek-ai-DeepSeek-V4-Flash-0731.jinja> |
| `deepseek-v3.2` | yes | none | no | no | no | <https://raw.githubusercontent.com/ggml-org/llama.cpp/master/models/templates/deepseek-ai-DeepSeek-V3.2.jinja> |
| `deepseek-v3.1` | yes | none | no | no | no | <https://raw.githubusercontent.com/ggml-org/llama.cpp/master/models/templates/deepseek-ai-DeepSeek-V3.1.jinja> |
| `deepseek-r1` | no | none | no | n/a | no | <https://huggingface.co/deepseek-ai/DeepSeek-R1-0528> |
| `gemma4` | yes | none | yes | no | no | <https://huggingface.co/google/gemma-4-31B-it/raw/main/chat_template.jinja> |
| `glm-5.3` (5.3, 5.3-Flash) | no | low, high, max | no | yes | no | <https://huggingface.co/zai-org/GLM-5.3/raw/main/chat_template.jinja> |
| `glm-5.2` | yes | high, max | no | yes | no | <https://huggingface.co/zai-org/GLM-5.2/raw/main/chat_template.jinja> |
| `glm-5` (5, 5.1) | yes | none | no | yes | no | <https://huggingface.co/zai-org/GLM-5/raw/main/chat_template.jinja> |
| `glm-4.7` (4.7, 4.7-Flash) | yes | none | no | yes | no | <https://huggingface.co/zai-org/GLM-4.7/raw/main/chat_template.jinja> |
| `glm-4.6` (4.6, 4.6V) | yes | none | no | yes | no | <https://huggingface.co/zai-org/GLM-4.6/raw/main/chat_template.jinja> |
| `gpt-oss` (120B, 20B) | no | low, medium, high | no | yes | no | <https://huggingface.co/openai/gpt-oss-120b/raw/main/chat_template.jinja> |
| `minimax-m3.1` (Flash) | no | low, medium, high, xhigh, max | no | yes | no | <https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash/raw/main/chat_template.jinja> |
| `minimax-m3` | yes | none | no | yes | no | <https://huggingface.co/MiniMaxAI/MiniMax-M3/raw/main/chat_template.jinja> |
| `minimax-m2` (M2–M2.7) | no | none | no | n/a | no | <https://huggingface.co/MiniMaxAI/MiniMax-M2.5/raw/main/chat_template.jinja> |
| `k2-horizon` (IFM) | no | low, medium, high | no | yes | no | <https://huggingface.co/IFM/K2-Horizon-32B/raw/main/chat_template.jinja> |
| `kimi-k3` (K3, K3.1-Pro) | no | low, high, max | no | yes | no | <https://raw.githubusercontent.com/ggml-org/llama.cpp/master/models/templates/Kimi-K3.jinja> |
| `kimi-k2.7-code` | no | none | no | n/a | no | <https://huggingface.co/moonshotai/Kimi-K2.7-Code/raw/main/chat_template.jinja> |
| `kimi-k2.6` | yes | none | yes | yes | yes | <https://huggingface.co/moonshotai/Kimi-K2.6/raw/main/chat_template.jinja> |
| `kimi-k2.5` | yes | none | no | yes | no | <https://huggingface.co/moonshotai/Kimi-K2.5/raw/main/chat_template.jinja> |
| `kimi-k2-thinking` | no | none | no | n/a | no | <https://huggingface.co/moonshotai/Kimi-K2-Thinking/raw/main/chat_template.jinja> |
| `kimi-k2` (Instruct) | no | none | no | n/a | no | <https://huggingface.co/moonshotai/Kimi-K2-Instruct-0905/raw/main/chat_template.jinja> |
| `inkling` (v1) | no | none, minimal, low, medium, high, max | no | yes | no | <https://huggingface.co/thinkingmachines/Inkling/raw/main/chat_template.jinja> |
| `inkling2-small` | no | none, minimal, low, medium, high, xhigh, max | no | yes | no | Model card (no template URL in the source list): <https://huggingface.co/thinkingmachines/Inkling-2-Small> |
| `inkling2-mini` | no | none, minimal, low, medium, high, xhigh, max | no | yes | no | <https://huggingface.co/thinkingmachines/Inkling-2-Mini/raw/main/chat_template.jinja> |
| `lfm3` (text, 1.7B) | no | none | no | n/a | no | <https://huggingface.co/LiquidAI/LFM3-1.7B/raw/main/chat_template.jinja> |
| `lfm3-omni` (Omni-2B) | no | none | no | n/a | no | <https://huggingface.co/LiquidAI/LFM3-Omni-2B/raw/main/chat_template.jinja> |
| `muse-glimmer-1.5` (30B) | no | low, medium, high, xhigh | no | yes | no | <https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/raw/main/chat_template.jinja> |
| `mistral5-nemochonk` (Nano, Flash) | no | low, high, max | no | yes | no | <https://raw.githubusercontent.com/ggml-org/llama.cpp/master/models/templates/mistralai-NemoChonk.jinja> |
| `mistral-small-4` (119B) | no | none, high | no | no | no | <https://huggingface.co/mistralai/Mistral-Small-4-119B-2603/raw/main/chat_template.jinja> |
| `devstral` (Small, Devstral 2) | no | none | no | n/a | no | <https://huggingface.co/mistralai/Devstral-Small-2-24B-Instruct-2512> |
| `flint` (Flint, v1.1) | no | none | no | n/a | no | <https://huggingface.co/RecursiveSI/flint-v1.1/raw/main/chat_template.jinja> |
| `nemotron-3.5` (Lightning, Super-VL, Bolt) | yes | none | no | yes | no | <https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16/raw/main/chat_template.jinja> |
| `nemotron-cascade-3` (30B-A3B) | yes | none | no | yes | no | <https://huggingface.co/nvidia/Nemotron-Labs-Cascade-3-30B-A3B/raw/main/chat_template.jinja> |

Notes:

- `gemma4`: the template reads `preserve_thinking`, but the extension does not send it. Google guidance is to drop old thinking: <https://gemma.ai/get-started/capabilities/thinking/>.
- `lfm3` and `lfm3-omni`: LiquidAI reports the whole LFM3 family as non-reasoning (`enable_thinking=True` is not supported). The chat template reads `enable_thinking` (default true for the text model, default false for the omni) and `preserve_thinking` (default false), and does not read `reasoning_effort`. The family declares no thinking control, so with no server report pi offers off only with the instruct preset. On the oMLX servers, the server report (the template flag) wins and pi offers the off/high toggle: default on for the text model (`thinking_default: true`) and default off for the omni model (`thinking_default: false`). In the `lfm3-omni` family the audio parameters of the speech stream (`audio_temperature=0.4`, `audio_repetition_penalty=1.2`) are not a pi path — pi consumes text only.
- A Qwen name with no known generation (for example `qwen-max` or `Qwen2.5-7B`) matches no family.
- `qwen3` does not match speech, embedding, reranker or Coder models.
- `qwen4`: the template accepts only `low`, `high`, `xhigh` and `off` (no `medium`). `enable_thinking=false` is equivalent to `reasoning_effort="off"`, and conflicting combinations raise. With no controls the model thinks at effort `high` (the family default is on). The official repo has no `chat_template.jinja` at the root; the Jinja template is under `tokenizer-compat/`. The mlx-community quant (`Qwen4-35B-A3B-oQ4e-mtp`) ships the template as Python code (trust remote code), which oMLX discovery does not read: its status reports no thinking values until the official `chat_template.jinja` is copied into the model directory (done 2026-12-06 on omlx-host-1 and omlx-host-2). On omlx-host-2 the model id in `/v1/models` is the alias `main`, which matches no pattern; set the family override to `qwen4` on the model panel there.
- `muse-glimmer-1.5`: the template reads `reasoning_effort` only (no `enable_thinking` switch) and raises on values outside `low`, `medium`, `high`, `xhigh` (default `xhigh`), injecting `Reasoning strength: <8|32|256|512>.` into the token-0 system block. Because there is no `off`/`none` effort, pi `off` maps to `low`. Prior `reasoning_content` is rendered unconditionally into `<|start|>assistant to=self<|message|>` blocks without reading `preserve_thinking`. Muse Glimmer 1.0 (`Muse-Glimmer-30B`, 131K context) uses `reasoning_strength` instead of `reasoning_effort` and is intentionally excluded. Helper repos (`*-assistant`, `dflash-*`, `mmproj-*`) are excluded.
- `mistral5-nemochonk`: official Tekken v15 checkpoints (`NemoChonk-Nano-95B-A7B-Preview`, `NemoChonk-Flash-422B-A24B-Preview`) ship no `chat_template.jinja`; `tekken.json` `model_settings_builder` allows only `low`, `high`, and `max` (default `high`) in the token-0 `[MODEL_SETTINGS]` block, with no `enable_thinking` toggle or `off`/`none` level (pi `off` maps to `low`). Prior reasoning is rendered unconditionally into `[THINK]...[/THINK]` blocks (Basalt exposes `supports_preserve_reasoning` via `/props` and defaults `preserve_thinking` to `true`). On oMLX, the synthetic template causes `/v1/models/status` to report `reasoning_efforts: []`; this family supplies `["low", "high", "max"]` so `max` is not lost. Sidecar `mmproj-*` files are excluded; `-mtp` checkpoints are full chat models and stay matched.
- `nemotron-cascade-3`: the template reads `enable_thinking` (default `true`) and `truncate_history_thinking` (default `false`, preserving prior reasoning by default without `preserve_thinking`), with no `reasoning_effort` or `reasoning_budget`. Older NVIDIA 30B-A3B models (`Nemotron-3-Nano`, `Nemotron-Cascade-2`, `Nemotron-3.5-Lightning`) and non-chat `Nemotron-Labs-*` models (`Audex`, `Image`, `Transcribe`) are intentionally excluded.
- `flint`: always-thinking coding-agent MoE (`RecursiveSI/flint` and `flint-v1.1`, 39.8B-A2.5B). `chat_template.jinja` has no `enable_thinking` or `reasoning_effort` switch and renders prior `reasoning_content` unconditionally inside `<think>...</think>`. Passing `enable_thinking: false` on vLLM can cause `<think>` tokens to leak into `content`.
- `nemotron-3.5`: covers NVIDIA Nemotron 3.5 chat/VLM models (`Lightning-30B-A3B`, `Super-VL-120B-A12B`, `Bolt-74B-A9B`) and excludes non-chat or specialized repos (`asr-streaming`, `Parse`, `Transcribe`, `Rerank`, `Content-Safety`, `Decision`). Templates read `enable_thinking` (default `true`) and `truncate_history_thinking` (default `true`); `Super-VL` and `Bolt` enable native vision and read a custom boolean `medium_effort` kwarg rather than `reasoning_effort`.
- `deepseek-v4.1` and `deepseek-v4`: `enable_thinking` plus `reasoning_effort` in `low`, `high`, `max` (oMLX asserts `low|high|max` strictly on V4.1; effort is injected into the token-0 system prompt). Templates use `drop_thinking` (auto-disabled when tools are present) rather than `preserve_thinking`. `deepseek-v4` sets `image: true` only for `vision` variants.
- `deepseek-v3.2`, `deepseek-v3.1`, and `deepseek-r1`: `deepseek-v3.2` (`Speciale` disables tools) and `deepseek-v3.1` default thinking off; raw HuggingFace `DeepSeek-V3.1` reads `thinking`, while `llama.cpp`, Unsloth, vLLM and SGLang accept `enable_thinking`. `deepseek-r1` is always-thinking with no switch and is listed before `qwen3` in `families/index.json` so `DeepSeek-R1-0528-Qwen3-8B` matches `deepseek-r1`.
- `glm-5.3`, `glm-5.2`, `glm-5`, `glm-4.7`, and `glm-4.6`: GLM templates use `clear_thinking` rather than `preserve_thinking`, so `sendPreserve` is `false` on all GLM families. `glm-5.3` (`5.3-Flash` has native vision; `5.3` is text-only) cannot disable thinking (`efforts: low, high, max`; `off` maps to `low`; token-0 system block). `glm-5.2` combines `enable_thinking` with `high`/`max` (token-0 system block). `glm-4.6` has a `4.6V` variant with vision, 131K context, and distinct sampling. (`GLM-4.5` is omitted because no official or Unsloth sampling values are published.)
- `gpt-oss`: Harmony template injects `Reasoning: low|medium|high` at token 0 (default `medium`, no `enable_thinking` toggle; `off` maps to `low`).
- `minimax-m3.1`, `minimax-m3`, and `minimax-m2`: `minimax-m3.1` injects `<effort>` (`low`..`max`) in the system prompt with no toggle (`off` maps to `low`). `minimax-m3` reads `thinking_mode` (`enabled|disabled|adaptive`) in the raw template; oMLX translates `enable_thinking` to `thinking_mode`. `minimax-m2` (`M2` through `M2.7`, with `M2.7` at 204800 context) is always-thinking with no switch.
- `k2-horizon`: published by IFM (not Moonshot AI). Always-thinking with `reasoning_effort` in `low`, `medium`, `high` injected at the final assistant turn (`<ifm|think*>`), so mid-session effort changes preserve prefix KV cache; `off` maps to `low`.
- `kimi-k3`, `kimi-k2.7-code`, `kimi-k2.6`, `kimi-k2.5`, `kimi-k2-thinking`, and `kimi-k2`: `kimi-k3` (`K3` and `K3.1-Pro`) is thinking-only with `low`, `high`, `max` injected as an internal system message (raw `encoding_k3.py`/`Kimi-K3.jinja` name the kwarg `thinking_effort`; API/Unsloth expose `reasoning_effort`). `kimi-k2.7-code` is thinking-only with preserve baked in. `kimi-k2.6` and `kimi-k2.5` check `thinking` in raw HF templates (Unsloth/`llama.cpp`/vLLM map `enable_thinking`); only `kimi-k2.6` reads and sends `preserve_thinking`. `kimi-k2-thinking` is always-thinking; `kimi-k2` (`Instruct` / `0905`) is non-reasoning.
- `mistral-small-4` and `devstral`: `mistral-small-4` accepts only `reasoning_effort` in `none` or `high` (default `none`, token-0 `[MODEL_SETTINGS]`) and raises on other values. `devstral` is non-reasoning; `Devstral-Small-2` (24B 2512) enables vision and 256K context, `Devstral-2` (123B 2512) enables 256K context (text-only), and earlier Devstral Small checkpoints default to 128K text-only.

### Fallback capabilities

Each context value is a fallback only. The server value wins.

| Family id | Image | Audio | Tools | Fallback context |
| --- | --- | --- | --- | --- |
| `qwen4` | yes | no | yes | 262144 |
| `qwen3` | no | no | yes | 32768 |
| `qwen3.5-small` | yes | no | yes | 262144 |
| `qwen3.5` | yes | no | yes | 262144 |
| `qwen3.6` | yes | no | yes | 262144 |
| `qwen3.8` | yes | no | yes | 262144 |
| `deepseek-v4.1` | yes | no | yes | 262144 (native 1048576) |
| `deepseek-v4` | `vision` variant: yes. Others: no | no | yes | 262144 (native 1048576) |
| `deepseek-v3.2` | no | no | `Speciale`: no. Others: yes | 163840 |
| `deepseek-v3.1` | no | no | yes | 163840 |
| `deepseek-r1` | no | no | yes | Distill/Qwen/Llama: 131072. Others: 163840 |
| `gemma4` | yes | E2B and E4B: yes. Other sizes: no | yes | E2B and E4B: 131072. 12B, 26B and 31B: 262144 |
| `glm-5.3` | `Flash`: yes. Base: no | no | yes | 262144 (native 1048576) |
| `glm-5.2` | no | no | yes | 262144 (native 1048576) |
| `glm-5` (5, 5.1) | no | no | yes | 202752 |
| `glm-4.7` | no | no | yes | 202752 |
| `glm-4.6` | `4.6V`: yes. Base: no | no | yes | `4.6V`: 131072. Base: 202752 |
| `gpt-oss` | no | no | yes | 131072 |
| `minimax-m3.1` | yes | no | yes | 262144 (native 1048576) |
| `minimax-m3` | yes | no | yes | 262144 (native 1048576) |
| `minimax-m2` | no | no | yes | `M2.7`: 204800. Others: 196608 |
| `k2-horizon` (IFM) | no | no | yes | 262144 (native 524288) |
| `kimi-k3` | yes | no | yes | 262144 (native 1048576) |
| `kimi-k2.7-code` | yes | no | yes | 262144 |
| `kimi-k2.6` | yes | no | yes | 262144 |
| `kimi-k2.5` | yes | no | yes | 262144 |
| `kimi-k2-thinking` | no | no | yes | 262144 |
| `kimi-k2` | no | no | yes | `0905`: 262144. Others: 131072 |
| `inkling` | no (not known) | not set | yes | 131072 |
| `inkling2-small` | yes | not set | yes | 1000000 |
| `inkling2-mini` | yes | not set | yes | 1000000 |
| `lfm3` (text, 1.7B) | no | no | yes | 200000 |
| `lfm3-omni` (Omni-2B) | yes | yes | yes | 128000 |
| `muse-glimmer-1.5` (30B) | yes | no | yes | 262144 (native 1048576) |
| `mistral5-nemochonk` (Nano, Flash) | yes | no | yes | 262144 (native 1048576) |
| `mistral-small-4` (119B) | yes | no | yes | 262144 (native 1048576) |
| `devstral` | `Small-2` (24B 2512): yes. Others: no | no | yes | Devstral 2 / 2512: 262144. Earlier: 131072 |
| `flint` (Flint, v1.1) | no | no | yes | 262144 |
| `nemotron-3.5` (Lightning, Super-VL, Bolt) | `Super-VL` and `Bolt`: yes. `Lightning`: no | no | yes | 262144 |
| `nemotron-cascade-3` (30B-A3B) | no | no | yes | 262144 (native 1048576) |

## 3. Bundled sampling

The Unsloth value wins when the Unsloth guide and the model card are different.
"Off" is the set for the preset with thinking off. "On" is the set for each preset with thinking on.

### `qwen4`

Sources: <https://unsloth.ai/docs/models/qwen4>, <https://huggingface.co/Qwen/Qwen4-35B-A3B>. The two agree.

| Value | Off | On |
| --- | --- | --- |
| temperature | 0.7 | 1.0 |
| topP | 0.80 | 0.95 |
| topK | 20 | 20 |
| minP | 0 | 0 |
| presencePenalty | 1.5 | 0 |

Unsloth: the small quants (UD-IQ1_S, UD-IQ1_M, UD-IQ2_XXS) can loop; use `min_p` 0.01 and `presence_penalty` 1.5 there. Quant-specific, not a family value.

### `qwen3.8`

Sources: <https://unsloth.ai/docs/models/qwen3.8>, <https://huggingface.co/Qwen/Qwen3.8-27B>.

| Value | Off | On |
| --- | --- | --- |
| temperature | 0.7 | 1.0 |
| topP | 0.80 | 0.95 |
| topK | 20 | 20 |
| minP | 0 | 0 |
| presencePenalty | 1.5 | 0 |

### `qwen3.6`

Source of the template: <https://huggingface.co/Qwen/Qwen3.6-35B-A3B/raw/main/chat_template.jinja>. The sampling values come from the Unsloth guide and the model card of Qwen 3.6.

| Value | Off | On | `thinking-general` (thinking on) |
| --- | --- | --- | --- |
| temperature | 0.7 | 0.6 | 1.0 |
| topP | 0.80 | 0.95 | 0.95 |
| topK | 20 | 20 | 20 |
| presencePenalty | 1.5 | 0 | 0.0 (Unsloth). The card value is 1.5 |

### `qwen3.5`

Source: <https://unsloth.ai/docs/models/qwen3.5.md>.

| Value | Off | On | `thinking-general` (thinking on) |
| --- | --- | --- | --- |
| temperature | 0.7 | 0.6 | 1.0 |
| topP | 0.80 | 0.95 | 0.95 |
| topK | 20 | 20 | 20 |
| presencePenalty | 1.5 | 0 | 1.5 |

### `qwen3.5-small`

Source: <https://unsloth.ai/docs/models/qwen3.5.md>.

| Value | Off | On | `thinking-general` (thinking on) |
| --- | --- | --- | --- |
| temperature | 1.0 | 0.6 | 1.0 |
| topP | 1.0 | 0.95 | 0.95 |
| topK | 20 | 20 | 20 |
| presencePenalty | 2.0 | 0 | 1.5 |

### `qwen3`

Source: <https://unsloth.ai/docs/models/qwen3.md>.

| Value | Off | On |
| --- | --- | --- |
| temperature | 0.7 | 0.6 |
| topP | 0.8 | 0.95 |
| topK | 20 | 20 |
| minP | 0 | 0 |

### `gemma4`

Sources: <https://unsloth.ai/docs/models/gemma-4>, <https://huggingface.co/google/gemma-4-31B-it>.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |
| topP | 0.95 |
| topK | 64 |

### `inkling`

Sources: <https://unsloth.ai/docs/models/inkling>, <https://huggingface.co/thinkingmachines/Inkling>.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |
| topP | 1.0 |
| minP | 0 |

### `inkling2-small`

Sources: <https://unsloth.ai/docs/models/inkling-2>, <https://huggingface.co/thinkingmachines/Inkling-2-Small>.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |
| topP | 1.0 |
| topK | 0 |
| minP | 0 |

### `inkling2-mini`

Source: <https://unsloth.ai/docs/models/inkling-2>.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |

### `lfm3` (text, 1.7B)

Source: <https://huggingface.co/LiquidAI/LFM3-1.7B>. No Unsloth guide exists for LFM3, so the model card wins.

| Value | Off and on |
| --- | --- |
| temperature | 0.1 |
| topK | 50 |
| repetitionPenalty | 1.1 |

The Math & STEM set (`temperature` 1.0, `top_p` 0.95, `top_k` 20) is not the chat default.

### `lfm3-omni` (Omni-2B)

Source: <https://huggingface.co/LiquidAI/LFM3-Omni-2B>. No Unsloth guide exists for LFM3, so the model card wins.

| Value | Off and on |
| --- | --- |
| temperature | 0 |

Text output is greedy per the card (`greedy decoding for text output`). The speech stream's `audio_temperature` 0.4 and `audio_repetition_penalty` 1.2 are not a pi path.

### `muse-glimmer-1.5`

Sources: <https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/raw/main/GETTING_STARTED.md>, <https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/raw/main/generation_config.json>, <https://unsloth.ai/docs/models/muse-glimmer>. Meta and Unsloth agree across all reasoning efforts.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |
| topP | 0.95 |
| topK | 64 |

### `mistral5-nemochonk`

Sources: <https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview>, <https://huggingface.co/mistralai/NemoChonk-Flash-422B-A24B-Preview>, <https://github.com/mistral/Mistral5-NemoChonk-Preview>. No Unsloth docs page exists yet; the official cards and vLLM fork README agree across all reasoning efforts.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |
| topP | 1.0 |
| minP | 0.005 |

Mistral explicitly warns that lower `top_p` values such as `0.95` increase the chance of endless generations, and notes that `min_p` must be sent per request.

### `nemotron-cascade-3`

Source: <https://huggingface.co/nvidia/Nemotron-Labs-Cascade-3-30B-A3B>. No Unsloth guide exists yet; the official model card wins.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |
| topP | 0.95 |
| topK | 0 |

The card specifies `top_k: -1` (disabled) in vLLM `--override-generation-config`, encoded as `topK: 0` in the family schema (`topK >= 0`). No separate non-thinking sampling or `min_p`/penalties are published.

### DeepSeek (`deepseek-v4.1`, `deepseek-v4`, `deepseek-v3.2`, `deepseek-v3.1`, `deepseek-r1`)

Sources: official HuggingFace `deepseek-ai/*` cards and `generation_config.json`, plus Unsloth guides (`deepseek-v4.1-flash`, `deepseek-v4`, `deepseek-v3.1`, `deepseek-r1-0528`).

| Family | Off / On sampling | Extra preset |
| --- | --- | --- |
| `deepseek-v4.1` | `temperature` 1.0, `topP` 1.0, `topK` 0, `minP` 0 | — |
| `deepseek-v4` | `temperature` 1.0, `topP` 1.0 | `thinking-agentic`: `temperature` 1.0, `topP` 0.95 |
| `deepseek-v3.2` | `temperature` 1.0, `topP` 0.95 | — |
| `deepseek-v3.1` | `temperature` 0.6, `topP` 0.95 | — |
| `deepseek-r1` | `temperature` 0.6, `topP` 0.95 | — |

### GLM (`glm-5.3`, `glm-5.2`, `glm-5`, `glm-4.7`, `glm-4.6`)

Sources: official HuggingFace `zai-org/GLM-*` cards and `generation_config.json`, plus Unsloth guides (`glm-5.3`, `glm-5.2`, `glm-5`, `glm-5.1`, `glm-4.7`, `glm-4.6`).

| Family | Off / On sampling | Extra preset / variant |
| --- | --- | --- |
| `glm-5.3` | `temperature` 1.0, `topP` 0.95 | `thinking-agentic`: `temperature` 1.0, `topP` 1.0 |
| `glm-5.2` | `temperature` 1.0, `topP` 0.95 | `thinking-agentic`: `temperature` 1.0, `topP` 1.0 |
| `glm-5` (5, 5.1) | `temperature` 1.0, `topP` 0.95, `repetitionPenalty` 1.0 | `thinking-coding`: `temperature` 0.7, `topP` 1.0, `repetitionPenalty` 1.0 |
| `glm-4.7` | `temperature` 1.0, `topP` 0.95, `repetitionPenalty` 1.0 | `thinking-coding`: `temperature` 0.7, `topP` 1.0, `repetitionPenalty` 1.0 |
| `glm-4.6` | `temperature` 1.0, `topP` 0.95, `topK` 40 | `4.6V` variant: `temperature` 0.8, `topP` 0.6, `topK` 2, `repetitionPenalty` 1.1 |

### `gpt-oss`

Sources: <https://huggingface.co/openai/gpt-oss-120b>, <https://unsloth.ai/docs/models/gpt-oss-how-to-run-and-fine-tune.md>.

| Value | Off and on |
| --- | --- |
| temperature | 1.0 |
| topP | 1.0 |
| topK | 0 |
| minP | 0 |

### MiniMax (`minimax-m3.1`, `minimax-m3`, `minimax-m2`)

Sources: official HuggingFace `MiniMaxAI/*` cards and `generation_config.json`, plus Unsloth guides (`minimax-m3.1-flash`, `minimax-m3`, `minimax-m25`, `minimax-m27`).

| Family | Off / On sampling |
| --- | --- |
| `minimax-m3.1` | `temperature` 1.0, `topP` 0.95, `topK` 0, `minP` 0 |
| `minimax-m3` | `temperature` 1.0, `topP` 0.95, `topK` 40 (Unsloth wins over card) |
| `minimax-m2` | `temperature` 1.0, `topP` 0.95, `topK` 40 |

### K2 Horizon (IFM) and Kimi (`moonshotai`)

Sources: <https://huggingface.co/IFM/K2-Horizon-32B>, official `moonshotai/Kimi-*` cards, and Unsloth guides (`kimi-k3`, `kimi-k2.7-code`, `kimi-k2.6`, `kimi-k2.5`, `kimi-k2-thinking`).

| Family | Off sampling | On sampling | Extra preset |
| --- | --- | --- | --- |
| `k2-horizon` | `temperature` 1.0, `topP` 0.95 | `temperature` 1.0, `topP` 0.95 | — |
| `kimi-k3` | `temperature` 1.0, `topP` 0.95 | `temperature` 1.0, `topP` 0.95 | `thinking-agentic`: `temperature` 1.0, `topP` 1.0 |
| `kimi-k2.7-code` | `temperature` 1.0, `topP` 0.95 | `temperature` 1.0, `topP` 0.95 | — |
| `kimi-k2.6` | `temperature` 0.6, `topP` 0.95 | `temperature` 1.0, `topP` 0.95 | — |
| `kimi-k2.5` | `temperature` 0.6, `topP` 0.95, `minP` 0.01 | `temperature` 1.0, `topP` 0.95, `minP` 0.01 | — |
| `kimi-k2-thinking` | `temperature` 1.0, `minP` 0.01 | `temperature` 1.0, `minP` 0.01 | — |
| `kimi-k2` | `temperature` 0.6 | `temperature` 0.6 | — |

### `mistral-small-4` and `devstral`

Sources: <https://huggingface.co/mistralai/Mistral-Small-4-119B-2603>, <https://huggingface.co/mistralai/Devstral-Small-2-24B-Instruct-2512>, <https://huggingface.co/mistralai/Devstral-2-123B-Instruct-2512>, and Unsloth Devstral guides.

| Family | Off sampling | On sampling |
| --- | --- | --- |
| `mistral-small-4` | `temperature` 0.1 | `temperature` 0.7 |
| `devstral` | `temperature` 0.15 | `temperature` 0.15 |

### `flint` and `nemotron-3.5`

Sources: <https://huggingface.co/RecursiveSI/flint-v1.1>, <https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16>, <https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16>, <https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-BF16>, and Unsloth guides.

| Family | Off / On sampling |
| --- | --- |
| `flint` | `temperature` 1.0, `topP` 0.95, `topK` 20 |
| `nemotron-3.5` | `temperature` 1.0, `topP` 0.95 |

## 4. Level map

pi has seven thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
The effort scale is `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.

Rules:

- A model with efforts: each pi level that is not `off` uses the nearest effort on the scale. A tie goes to the higher effort. All seven levels are offered.
- `off` with a toggle sends `enable_thinking: false`.
- `off` with no toggle sends the lowest effort.
- A model with a toggle only: `off` sends `enable_thinking: false`. Each other level sends `enable_thinking: true`. pi offers `off` and `high` only.
- A model with no thinking control (an Ollama or LM Studio report with no thinking capability): no level sends a thinking value. pi offers `off` only.
- `enable_thinking` is always sent when the template has the toggle.
- `preserve_thinking: true` is sent only when the template reads it and the family permits it.

Worked examples:

| pi level | Qwen 3.8 (toggle; low, medium, xhigh) | Qwen 3.8 Flash (toggle; low, medium, high, xhigh) | Inkling v1 (no toggle; 6 efforts) | Inkling 2 (no toggle; 7 efforts) | Toggle only (Qwen 3.6, Gemma 4) |
| --- | --- | --- | --- | --- | --- |
| `off` | thinking off | thinking off | `none` | `none` | thinking off |
| `minimal` | `low` | `low` | `minimal` | `minimal` | thinking on (not offered) |
| `low` | `low` | `low` | `low` | `low` | thinking on (not offered) |
| `medium` | `medium` | `medium` | `medium` | `medium` | thinking on (not offered) |
| `high` | `xhigh` | `high` | `high` | `high` | thinking on |
| `xhigh` | `xhigh` | `xhigh` | `max` | `xhigh` | thinking on (not offered) |
| `max` | `xhigh` | `xhigh` | `max` | `max` | thinking on (not offered) |

Bundled presets: there is one preset for each different control in the map.
The preset names are `instruct` (thinking off), `thinking-<effort>` and `thinking` (thinking on, no effort).
Qwen 3.8 gets `instruct`, `thinking-low`, `thinking-medium` and `thinking-xhigh`. The adaptive alias sends each pi level to the preset of its control.

## 5. How to change a value

1. Edit the JSON file of the family in `families/`.
2. Increase `revision` in `families/index.json` by 1. Set `updated` to the date of the change.
3. Run `npm test`. The tests refuse a data file that is not valid.
4. Push to `main`.

Each install reads the new data in 24 hours or less. A new package version is not necessary.

- An install uses the downloaded data only when its `revision` is higher than the `revision` of the package.
- A downloaded family file that is not valid is rejected. The family file of the package replaces it.
- An index with an unknown `schemaVersion` is refused. The install keeps its data.
- Set `PI_MODEL_DISCOVERY_NO_FAMILY_UPDATE=1` to stop the download.
- Set `PI_MODEL_DISCOVERY_FAMILIES_URL` to read the data from a different base URL.
- A new family file must be in the `files` list of `index.json`. Put a specific family before a general family, because the first match wins.
