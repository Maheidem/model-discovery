# Ollama

- **Source of the facts:** the answers of an Ollama 0.40.18 server, read on 2026-11-27, and the Ollama API reference.
- **Default port:** 11434. Model ids have the form `name:tag`.
- **Test setup:** the server ran behind a llama-swap proxy at `/upstream/ollama`. A direct server was not tested. Its response headers are different (see "Detection").

## Detection

`detectServerType` uses the first sign that matches:

1. The `Server` header contains `ollama`.
2. A `/v1/models` entry has `owned_by: "library"`. This sign also works through a proxy.
3. A model id contains `:`.

Through the proxy the response had no engine header: `Server: nginx/1.24.0 (Ubuntu)` and nothing more. Thus the body signs are necessary.

## What the server reports

### `GET /v1/models` (OpenAI layer)

Each entry has `id`, `object`, `created` and `owned_by`. It has no context window, no model type and no capability.

### Native endpoints

The base URL has no `/v1`.

| Endpoint | Fields that the extension reads |
| --- | --- |
| `GET /api/tags` | For each model: `name`, `capabilities`, `details.context_length`, and `thinking` if the server gives it. |
| `GET /api/ps` | For each loaded model: `name` and `context_length`. An empty list means that no model is loaded. |
| `POST /api/show` with `{"model": "<name>"}` | `capabilities`, `thinking.values`, `thinking.default` and `model_info["<arch>.context_length"]`. `<arch>` is the value of `model_info["general.architecture"]`. |

The extension calls `/api/show` only for a model whose `/api/tags` entry has no `capabilities` list. On Ollama 0.40.18 each entry has the list, so the scan makes three requests.

## How the extension uses the data

### Context window

Ollama has two different values. The extension keeps them apart.

- **Loaded context** = `context_length` of `/api/ps`. This is the context that the engine uses. It is the registered window.
- **Maximum context** = `details.context_length` of `/api/tags`, else `model_info["<arch>.context_length"]` of `/api/show`. This is the limit of the model. It is never the registered window.

On 2026-11-27 the server loaded `qwen3.8-27b` with 32768 tokens. The maximum of that model is 262144.

A model that is not loaded has no loaded context. The extension then uses, in this order:

1. The value of the last load of that model, from the cached catalogue.
2. The value of another loaded model of the same source, but not more than the maximum of this model.
3. No server value. Then the usual order applies: source default, family, 128000.

When the loaded context is lower than the maximum, `/discover doctor` and the model panel show one line with the two values. To raise the loaded context, set `OLLAMA_CONTEXT_LENGTH` for the server, or make a model from a Modelfile with `PARAMETER num_ctx <size>`. The OpenAI endpoint has no request field for the context.

### Model type

A `capabilities` list with no `completion` means that the model is not a chat model. The extension hides it. A list with `embedding` gives the kind "embedding".

### Image input

- `capabilities` has `vision`: image input is on.
- A `capabilities` list with no `vision`: image input is off.

Ollama shows `vision` only for a model with a projector layer (the mmproj file). On 2026-11-28 (Ollama 0.40.18) the owner imported `gemma4-e4b`, `qwen3.5-9b`, `qwen3.8-27b`, `qwen3.6-35b` and `inkling-2-mini` again from a Modelfile with two `FROM` lines: the model GGUF, then the mmproj file. After the import, `/api/tags` lists `vision` for these 5 models, and a chat request with an image of a word got HTTP 200 and the word for each. The 7 other models have no `vision`.

Before that import (2026-11-27), `qwen3.8-27b` and `gemma4-e4b` had no `vision` capability. A chat request with an image got HTTP 500 for the first model and HTTP 400 for the second model.

`qwen3.5-9b` read the test word as `ZEERA42` one time and as `ZEBRA42` on the retry (2026-11-28). This is variance of a 9B model, not a projector fault.

### Thinking

- `capabilities` has `thinking`: the model has a thinking control.
- `thinking.values` with `false` and `true` (or no `thinking` object): the control is an on/off switch.
- `thinking.values` with names: the names are the levels of the model.
- A `capabilities` list with no `thinking`: the model has no thinking control. The family file is not used for thinking. The family sampling still goes out at each level, and pi offers the level `off` only.

Gemma 4 and the Qwen models of the test server have the `thinking` capability. `gemma4-e4b` reports `thinking.values: [false, true]` and `default: true`.

`inkling-2-mini:latest` (2026-11-28) reports `capabilities: ["tools", "completion", "vision"]` and `thinking: null`. It has no `thinking` capability:

- `reasoning_effort` `minimal`, `low`, `medium`, `high`, `xhigh` and `max` each got HTTP 400 `"inkling-2-mini:latest" does not support thinking`.
- `none` got HTTP 200. The reasoning text was the same as with no effort, so `none` has no effect.
- The model always returns a `reasoning` field. Its chat template uses the effort 0.9 when no effort reaches it.
- Thus the extension sends no `reasoning_effort` for this model. Loaded context 65536, maximum 1048576. Chat, image and tool call passed.

## What the extension sends

Requests go to `POST /v1/chat/completions`.

### Thinking: top-level `reasoning_effort`

Ollama takes no `chat_template_kwargs`. The extension sends one top-level field.

| State | Field |
| --- | --- |
| Thinking off | `reasoning_effort: "none"` |
| Thinking on, switch only | `reasoning_effort: "medium"` |
| Thinking on, with a level | the level name, if Ollama accepts it |

Test of 2026-11-27 with `qwen3.8-27b`:

- `none`, `minimal`, `low`, `medium` and `high` got HTTP 200.
- `xhigh` and `max` got HTTP 500.

The extension sends only a value of the accepted set. A higher value becomes `high`. The accepted set is a constant in `extensions/profiles.ts` (`TOP_LEVEL_EFFORTS`).

The answer has the thinking text in `message.reasoning`.

### Sampling

The OpenAI endpoint of Ollama maps only `temperature`, `top_p`, `presence_penalty` and `frequency_penalty`. For an Ollama source the extension does not send `top_k`, `min_p` or a repetition penalty.

Test of 2026-11-27: a request with `top_k`, `min_p`, `presence_penalty` and `repetition_penalty` got HTTP 200. This shows only that Ollama accepts the fields. It does not show that Ollama uses them.

The native `POST /api/chat` accepts all sampling values in `options`. The extension does not use that endpoint.

## Known limits

- A model needs its vision projector in the import for image input (see "Image input").
- Inkling 2 Mini has no thinking control on Ollama 0.40.18 (see "Thinking"). The extension offers no thinking level for it.
- When `/api/tags` fails and the source has no cached catalogue, the scan has no thinking report. The family file then applies. For a model with no thinking capability, such as Inkling 2 Mini, a level other than `off` then sends an effort that Ollama refuses with HTTP 400.
- The loaded context is known only after a load. Before the first load of each model, the registered window comes from another model or from the fallback order.
- The extension cannot change the loaded context.
