# llama.cpp (`llama-server`)

- **Source:** ggml-org/llama.cpp `tools/server/README.md` and live `llama-server b13432` verification (updated 2026-12-18)
- **Default port:** 8080 (single-model or multi-model router server)
- **Role:** Primary local-LLM backend across platforms

## Detection

- `Server` header contains `llama-cpp` or `llama.cpp` -> `"llama.cpp"`.
- `/v1/models` entry has `owned_by: "llamacpp"` -> `"llama.cpp"`.
- MTPLX and Jan also use llama.cpp, but do not set that header (see [mtplx.md](mtplx.md) and [other.md](other.md)).

## Model discovery

### `GET /v1/models` (OpenAI catalogue)

```json
{ "object": "list", "data": [{
  "id": "../models/Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf",
  "object": "model", "created": 1735142223, "owned_by": "llamacpp",
  "meta": { "vocab_type": 2, "n_vocab": 128256, "n_ctx_train": 131072,
            "n_embd": 4096, "n_params": 8030261312, "size": 4912898304 }
}]}
```

- A single-model server returns one item. `meta` can be `null` while the model loads.
- `meta.n_ctx_train` is the training context, not the runtime `--ctx-size`. The extension ignores `meta.n_ctx_train`.
- Runtime context precedence: native `/props` (`default_generation_settings.n_ctx`), positive `--ctx-size` or `-c` in `status.args`, positive `ctx-size` in `status.preset`, and `meta.n_ctx` take priority over `context_length`. `--ctx-size 0` falls through to `context_length`.

### `GET /props` (native single-model metadata — probed since `0.7.0`)

A single-model server reports runtime state on `GET /props`:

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

- `default_generation_settings.n_ctx` gives the runtime context. The extension applies `/props` only to the single model, or to the model that matches `model_alias` or the `model_path` file name. When `/props` returns `role: "router"`, the extension applies `/props` to no model.
- `modalities.vision` gives the authoritative image-input flag.
- `chat_template` gives the Jinja template text for thinking-control detection.

### `GET /models` (native multi-model router — probed since `0.15.0`)

```json
{ "data": [{
  "id": "ggml-org/gemma-3-4b-it-GGUF:Q4_K_M",
  "path": "/.../gemma.gguf",
  "status": { "value": "loaded|unloaded|loading|sleeping",
              "args": ["llama-server", "--ctx-size", "4096"], "failed": false, "exit_code": 0 },
  "architecture": { "input_modalities": ["text","image"], "output_modalities": ["text"] }
}]}
```

- When `GET /props` returns `{ "role": "router" }`, the extension probes `GET /models` (read-only; loads no models). It appends unloaded models that `/v1/models` omits and merges `status` (`value`, `args`, `preset`) and `architecture` onto existing models.
- Supported `status.args` flags: `--ctx-size`, `-c`, `--n-predict`, `--predict`, `--mmproj`, `--vision`, and `--reasoning-budget` (both `--flag value` and `--flag=value` forms), plus `ctx-size`, `n-predict`, `reasoning-budget`, and `mmproj`/`vision` in `status.preset` (`--models-preset`).
- Behind a mixed `llama-swap` source, a ready `llama.cpp` router member falls back to `GET /upstream/<member>/models` when `/upstream/<member>/v1/models` omits unloaded aliases or `status`.
- Router management endpoints (not called by discovery): `?reload=1`, `POST /models/load`, `POST /models/unload`, `GET /models/sse`, `POST /models`, and `DELETE /models`.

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

## Support status and remaining work

- **Single-model server:** `GET /props` supplies runtime `n_ctx`, `modalities.vision`, `chat_template`, and passive cache state (`total_slots`, `endpoint_slots`, `is_sleeping`).
- **Multi-model router (`--models-preset` / `--models-dir`):** `GET /props` (`role: "router"`) triggers read-only `GET /models` probing for unloaded models and per-model `status.args` / `status.preset` / `architecture` (including `--parallel`, `--cache-ram`, `--cache-disk`, and `--sleep-idle-seconds`).
- **Wire keys & adapter `compat`:** sends `repeat_penalty` and `chat_template_kwargs.preserve_thinking`, disables cloud cache fields (`store`, `prompt_cache_key`, `prompt_cache_retention`), sends no session-affinity headers, and repairs both `tools` and `response_format.json_schema.schema`.
- **`/discover doctor` telemetry:** probes read-only `GET /slots` only when `endpoint_slots` is reported as `true` (and fail-closed on `llama-swap` members).
- **Future candidates:** `GET /health` for scan-status UX and `GET /metrics` for server-load display.
