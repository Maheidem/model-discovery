# LM Studio

- **Source of the facts:** the answers of an LM Studio server (2.83.0), read on 2026-11-27 and 2026-11-28, and the LM Studio developer documentation.
- **Default port:** 1234.
- **Test setup:** the server ran behind a llama-swap proxy at `/upstream/lmstudio`. The catalogue had 38 ids on 2026-11-27 and 41 ids on 2026-11-28. The test fixtures keep the 38 ids.

## Detection

`detectServerType` uses the first sign that matches:

1. The `Server` header contains `lm-studio`, `lm studio` or `lmstudio`.
2. A `/v1/models` entry has `owned_by: "organization_owner"`. This sign also works through a proxy.

Through the proxy the only engine header was `X-Powered-By: Express`. That value is too general to name LM Studio, so the extension does not use it.

## What the server reports

### `GET /v1/models` (OpenAI layer)

The list has each downloaded model, also the models that are not loaded. Each entry has `id`, `object` and `owned_by`. It has no context window, no model type and no capability.

### Native endpoints

| Endpoint | Key of a model | Fields that the extension reads |
| --- | --- | --- |
| `GET /api/v0/models` | `data[].id` | `type` (`llm`, `vlm`, `embeddings`), `arch`, `state` (`loaded`, `not-loaded`), `max_context_length`, and `loaded_context_length` of a loaded model |
| `GET /api/v1/models` | `models[].key` | `type` (`llm`, `embedding`), `architecture`, `format`, `max_context_length`, `capabilities.vision`, `capabilities.reasoning` (`allowed_options`, `default`), and `loaded_instances[].config.context_length` |

- The ids of `/v1/models` and `/api/v0/models` are the same.
- `/api/v1/models` listed 33 of the 38 ids on 2026-11-27, and 34 of the 41 ids on 2026-11-28. The 7 ids that it does not list are 5 Gemma 4 assistant files (`arch: "gemma4-assistant"`) and 2 Inkling draft files (`arch: "dflash"`): `inkling-2-mini-dflash2` and `unsloth/inkling-2-mini`.
- An older LM Studio does not have these endpoints. A missing endpoint is not an error: the extension then has no native data for the source.

## How the extension uses the data

### Context window

- **Loaded context** = `loaded_context_length` of `/api/v0/models`, else `loaded_instances[].config.context_length` of `/api/v1/models`. This is the registered window.
- **Maximum context** = `max_context_length`. It is never the registered window.

On 2026-11-27 the server loaded `qwen3.8-27b` with 8192 tokens. The maximum of that model is 262144. Later that day, with a different load setting, the loaded context was 65536.

A model that is not loaded has no loaded context. The extension then uses, in this order:

1. The value of the last load of that model, from the cached catalogue.
2. The value of another loaded model of the same source, but not more than the maximum of this model.
3. No server value. Then the usual order applies: source default, family, 128000.

When the loaded context is lower than the maximum, `/discover doctor` and the model panel show one line with the two values. To raise the loaded context, change the context length in the load settings of the model, or the default context length of LM Studio.

### Model type

The extension hides a model that is not a chat model. The rules are:

| Sign | Kind |
| --- | --- |
| `type` is `embedding` or `embeddings` | embedding |
| `arch` contains `tts` | text to speech |
| `arch` is `eagle3`, `gemma4-assistant` or `dflash` | helper file |
| `format` is `torch_safetensors` | helper file |
| `/api/v1/models` answers and does not list the id | helper file |
| The id contains `asr` (the name rule of all servers) | speech to text |

Result for the catalogue of 2026-11-27: 38 ids, 20 visible. The 20 visible ids are 19 chat models and the id `mtp`.

The catalogue of 2026-11-28 adds 3 ids: `ggml-org/inkling-2-mini` (a chat model) and the two `dflash` draft files. Thus 41 ids and 21 visible. The `dflash` rule hides the draft files also when `/api/v1/models` does not answer. The key `unsloth/inkling-2-mini` looks like the name of a chat model, but it is a draft file.

Known limit: `mtp` is a draft file for speculative decoding. LM Studio reports it as a usual `llm` in GGUF format with the architecture of its main model. No rule above matches it, so it stays visible. Hide it with `/discover model mtp hidden on`.

### Image input

- `capabilities.vision` of `/api/v1/models`, when it is given.
- Else `type` of `/api/v0/models`: `vlm` means image input, `llm` means no image input.

Test of 2026-11-27: `qwen3.8-27b` reports `vision: true`. A chat request with an image of a word got the correct word.

### Thinking

`capabilities.reasoning` of `/api/v1/models` gives the control:

- `allowed_options: ["off", "on"]`: an on/off switch. `default` gives the state with no request field.
- More option names: the names are the levels of the model.
- A `capabilities` object with no `reasoning` key: the model has no thinking control. The family file is not used for thinking. The family sampling still goes out at each level, and pi offers the level `off` only.
- An entry with no `capabilities` object, or an id that `/api/v1/models` does not list, gives no thinking report.

When `/api/v1/models` does not answer, the family file decides.

Gemma 4 and the Qwen models of the test server report `allowed_options: ["off", "on"]` and `default: "on"`.

`ggml-org/inkling-2-mini` (2026-11-28): the key has a slash. pi uses the full key as the model id, and `/discover` takes it as one argument.

- `/api/v0/models`: `type: "vlm"`, `arch: "inkling2_loop"`, `capabilities: ["tool_use"]`, `max_context_length: 1048576`.
- `/api/v1/models`: `type: "llm"`, `capabilities: {"vision": true, "trained_for_tool_use": true}`, with no `reasoning` key.
- `reasoning_effort` `none`, `minimal`, `low`, `medium`, `high` and `xhigh` each got HTTP 200 with the same reasoning text. The effort has no effect. LM Studio logs a WARN: `Reasoning setting '<value>' cannot be converted to any custom KVs`. `max` got HTTP 400.
- The model always returns `reasoning_content`. Loaded context 65536. Chat, image (the word `ZEBRA42`) and tool call passed. LM Studio attached the mmproj file at the load. The mmproj file is not an entry of any list.

`qwen3.5-9b-mtp@q6_k` and `qwen3.6-35b-a3b-mtp` (2026-11-28): with thinking on and `max_tokens: 600`, an image request ended with empty content and `finish_reason: "length"`. The reasoning text had the right word. With `reasoning_effort: "none"` these models do not reason. pi sends `none` at the level `off`, and the extension registers 16384 max tokens.

## What the extension sends

Requests go to `POST /v1/chat/completions`.

### Thinking: top-level `reasoning_effort`

LM Studio takes no `chat_template_kwargs` on this endpoint. The extension sends one top-level field.

| State | Field |
| --- | --- |
| Thinking off | `reasoning_effort: "none"` |
| Thinking on, switch only | `reasoning_effort: "medium"` |
| Thinking on, with a level | the level name, if LM Studio accepts it |

Test of 2026-11-27 with `qwen3.8-27b`:

- `none`, `minimal`, `low`, `medium`, `high` and `xhigh` got HTTP 200.
- `max` got HTTP 400. The error text lists the supported values: `none, minimal, low, medium, high, xhigh`.

The extension sends only a value of the accepted set. A higher value becomes `xhigh`. The accepted set is a constant in `extensions/profiles.ts` (`TOP_LEVEL_EFFORTS`).

The answer has the thinking text in `message.reasoning_content`, and `usage.completion_tokens_details.reasoning_tokens` has the count.

### Sampling

The extension sends all sampling values of a preset. The repetition penalty goes out as `repeat_penalty`.

Test of 2026-11-27: a request with `top_k`, `min_p`, `presence_penalty` and `repeat_penalty` got HTTP 200. This shows only that LM Studio accepts the fields. The LM Studio documentation (read 2026-08-28) lists `top_k` and `repeat_penalty` as supported. It does not list `min_p`.

## Known limits

- Behind llama-swap, LM Studio reports "ready" 1 to 5 seconds before its model index is complete (seen two times on 2026-11-28). In that gap `GET /v1/models` answers HTTP 200 with one id, the bundled embedding model `text-embedding-nomic-embed-text-v1.5`, and `/api/v0/models` lists only the same model. A scan in that gap does not replace a cached catalogue that has a visible model. The cached models stay registered, and the source shows the reason. Rescan some seconds later.
- The `mtp` draft file stays visible (see "Model type").
- Inkling 2 Mini has no thinking control on LM Studio 2.83.0 (see "Thinking"). The extension offers no thinking level for it.
- The loaded context is known only after a load. Before the first load of each model, the registered window comes from another model or from the fallback order.
- The extension cannot change the loaded context.
