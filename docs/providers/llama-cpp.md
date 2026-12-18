# llama.cpp (`llama-server`)

- **Source:** ggml-org/llama.cpp — `tools/server/README.md` (master, researched 2026-08-28)
- **Default port:** 8080 · single-binary, single or multi-model (router) server
- **Best local-LLM backend on every OS** — the baseline for the plugin

## Detection

- `Server` header contains `llama-cpp` / `llama.cpp` → `"llama.cpp"` (works today)
- `owned_by: "llamacpp"` fallback on `/v1/models` entries (works today)
- MTPLX/Jan are also llama.cpp-based but don't set the header (see [mtplx.md](mtplx.md), [other.md](other.md))

## Model discovery

### `GET /v1/models` (OpenAI layer — what the plugin probes)

```json
{ "object": "list", "data": [{
  "id": "../models/Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf",   // file path unless --alias
  "object": "model", "created": 1735142223, "owned_by": "llamacpp",
  "meta": { "vocab_type": 2, "n_vocab": 128256, "n_ctx_train": 131072,
            "n_embd": 4096, "n_params": 8030261312, "size": 4912898304 }
}]}
```

- Always **one element** on a single-model server. `meta` can be `null` while loading.
- `meta.n_ctx_train` is the *training* context, not the server's `--ctx-size` — the plugin does not read `meta.n_ctx_train`. Since `0.7.0` single-model servers get the real runtime context from `GET /props` (`default_generation_settings.n_ctx`), and since `0.15.0` runtime `--ctx-size` / `-c`, preset `ctx-size`, `meta.n_ctx`, and `/props` beat `context_length` (while `--ctx-size 0` falls through to `context_length`).

### `GET /props` (native, read-only by default — probed since `0.7.0`)

Single-model servers expose runtime state via `GET /props`, which the plugin probes during enrichment:

```json
{
  "default_generation_settings": {
    "n_ctx": 1024,
    "params": { "n_predict": -1, "temperature": 0.8, "top_k": 40, "top_p": 0.95,
                "min_p": 0.05, "typical_p": 1.0, "repeat_penalty": 1.0,
                "presence_penalty": 0.0, "frequency_penalty": 0.0,
                "mirostat": 0, "dynatemp_range": 0.0, "xtc_probability": 0.0,
                "samplers": ["dry","top_k","typ_p","top_p","min_p","xtc","temperature"] }
  },
  "model_path": "...gguf",
  "chat_template": "...",            // the model's Jinja2 template
  "chat_template_caps": {},
  "modalities": { "vision": false }, // authoritative VLM flag
  "total_slots": 1, "is_sleeping": false
}
```

- `n_ctx` here is the **real** runtime context (matched only to the single model, or by `model_alias` / `model_path` basename; ignored when `role: "router"`).
- `modalities.vision` is the authoritative VLM flag.
- `chat_template` is read for thinking-control detection.

### `GET /models` (native, multi-model router — probed since `0.15.0`)

```json
{ "data": [{
  "id": "ggml-org/gemma-3-4b-it-GGUF:Q4_K_M",
  "path": "/.../gemma.gguf",
  "status": { "value": "loaded|unloaded|loading|sleeping",
              "args": ["llama-server", "--ctx-size", "4096"], "failed": false, "exit_code": 0 },
  "architecture": { "input_modalities": ["text","image"], "output_modalities": ["text"] }
}]}
```

- When `GET /props` returns `{ "role": "router" }`, the plugin probes `GET /models` (strictly read-only; never loads models) to append any unloaded models omitted by `/v1/models` and merge per-model `status` (`value`, `args` incl. `--ctx-size` / `-c` / `--mmproj` / `--reasoning-budget`, `preset`) and `architecture`. Behind a mixed `llama-swap` source, a ready `llama.cpp` router member falls back to `GET /upstream/<member>/models` whenever `/upstream/<member>/v1/models` omits unloaded aliases or `status`.
- `?reload=1` refreshes from sources; `POST /models/load`, `POST /models/unload`,
  `GET /models/sse` (events), `POST /models` (download from source), `DELETE /models`.

### Other native endpoints

`/health`, `/completion`, `/tokenize`, `/detokenize`, `/apply-template`, `/embedding`,
`/reranking`, `/infill`, `/embeddings`, `GET /slots` (per-slot state & metrics),
`/slots/{id}?action=save|restore|erase`, `/metrics` (Prometheus),
`/lora-adapters` (GET/POST), `POST /props` (writes; needs `--props` flag).

## Inference

### `POST /v1/chat/completions`

Standard OpenAI params **plus llama.cpp extensions**:

| Field | Notes |
| --- | --- |
| `chat_template_kwargs` | Extra jinja vars, e.g. `{"enable_thinking": false}` — **thinking on/off knob** |
| `reasoning_effort` | `"none"` disables reasoning; otherwise the value is exposed to the jinja template |
| `reasoning_format` | `"none"` → raw generated text (no parse) |
| `reasoning_control` | Arm realtime early-termination via `/v1/chat/completions/control` |
| `parse_tool_calls` / `parallel_tool_calls` | jinja-template-driven tool call parsing |
| `mirostat`, `mirostat_tau`, `mirostat_eta`, `dynatemp_*`, `typical_p`, `xtc_*` | native samplers beyond OpenAI's set |
| `image_url` | remote URL, base64 (raw or `data:` URI), or **local file path** |
| `input_audio` | `data` or `url`; mp3/wav/flac |
| `response_format` | plain JSON + **schema-constrained JSON** (`json_schema`) |

### `POST /v1/completions` — same sampler extras; `POST /v1/responses` (OpenAI Responses)
and **`POST /v1/messages` (Anthropic-compatible)** + `/v1/messages/count_tokens` also exist.

Token counting: `POST /v1/chat/completions/input_tokens`, `POST /v1/responses/input_tokens`.

## Thinking & sampling surface (for profiles)

- Sampling params available beyond the plugin's current set: `typical_p`, `xtc_probability`,
  `xtc_threshold`, `mirostat*`, `dynatemp_*` — all accepted by `/completion` and the
  OpenAI layer forwards native names.
- Thinking: `chat_template_kwargs.enable_thinking` + `reasoning_effort` (template-dependent).
  The plugin's generic `chatTemplateKwargs` storage already supports this; the opportunity is
  **auto-detecting** which templates accept it via `chat_template_caps` from `/props`.

## Gaps / tuning work

> **Status 0.7.0:** `/props` is probed during enrichment — runtime `n_ctx`, `modalities.vision`, and `chat_template` feed context, vision, and thinking detection.
>
> **Status 0.15.0:** Multi-model router mode (`GET /props` returning `role: "router"`) now probes `GET /models` (direct and ready `llama-swap` members) so unloaded models and per-model `status.args` / `status.preset` / `architecture` are discovered without loading models; positive runtime `--ctx-size` / `-c` / preset `ctx-size` / `meta.n_ctx` / `/props` beat training `context_length`.

1. Consider `GET /health` for the re-scan "last success" UX and `/metrics` for a future
   "is it actually busy" indicator.
2. Keep the existing `repeat_penalty` wire key (llama.cpp expects `repeat_penalty`).
