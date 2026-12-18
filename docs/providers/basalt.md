# Basalt (`jesdga95/basalt`)

- **Source:** Live captures and server checks on Basalt `0.8.0` (`Qwen4-35B-A3B-NVFP4.basalt`, RTX 5090 Blackwell, verified `2026-12-17` and `2026-12-18`).
- **Default port:** `8084` (configurable with `--port`; standalone single-model, `--config` multi-model, `--lazy` idle mode, or behind `llama-swap`).
- **Purpose:** Blackwell-native CUDA inference engine with NVFP4/FP16/INT8 KV cache, speculative drafting (DFlash 2), 1M context, vision, video, and OpenAI / Anthropic / llama.cpp-compatible endpoints.

## Detection

- `Server` header: direct Basalt sends `BaseHTTP/0.6 Python/3.12.13` (not engine-specific). Behind `nginx` / `llama-swap`, `Server` is the proxy header. A `Server` header containing `basalt` also detects `"Basalt"`.
- `/v1/models` body fingerprints (works both direct and through proxies):
  - `owned_by: "basalt"` -> `"Basalt"`
  - `basalt` object on a `/v1/models` entry -> `"Basalt"`
- Behind a mixed `llama-swap` root source (`owned_by: "llama-swap"`):
  - The extension reads `GET /running` first (starts no engine, fail closed).
  - For each member listed as `state: "ready"`, it probes `/upstream/<member>/v1/models` and `/upstream/<member>/props` (plus `/upstream/<member>/props?model=<id>` when a Basalt member exposes more than one model).
  - `owned_by: "basalt"` on `/upstream/<member>/v1/models`, or `props.basalt` / `props.build_info` starting with `"basalt"`, identifies the member as `"Basalt"` and tags all aliases of that member with `serverType: "Basalt"`.
  - Unloaded members get zero `/upstream/*` requests. The extension reads static cold metadata from `meta.llamaswap` (`llama-swap` `metadata:` block, issue `#264`: `server_type`, `context_length`, `n_ctx`, `architecture`, `reasoning`, optional `preserve_reasoning` / `chat_template_caps`), keeps any earlier live enrichment on top (without `loaded`), and falls back to name-based engine inference only when `serverType` is still unknown.

## Model discovery

### `GET /v1/models` (OpenAI layer)

Live capture from Basalt `0.8.0` (`2026-12-17`):

```json
{
  "object": "list",
  "data": [
    {
      "id": "qwen4-35b",
      "object": "model",
      "created": 1797542689,
      "owned_by": "basalt",
      "source": "preset",
      "status": { "value": "loaded" },
      "asleep": false,
      "meta": { "n_ctx": 1000000 },
      "architecture": {
        "input_modalities": ["text", "image", "video"],
        "output_modalities": ["text"]
      },
      "reasoning": {
        "supported_efforts": ["max", "high", "low", "none"],
        "default_effort": "high"
      },
      "kv": {
        "supported": ["fp16", "int8", "nvfp4", "k8v4", "k8v5"],
        "default": "fp16",
        "experimental": ["k8v5"]
      },
      "basalt": { "gpus": 1, "gpu_ids": [0], "kv": "int8", "video": true },
      "context_length": 1000000
    }
  ]
}
```

- `context_length` and `meta.n_ctx` report the runtime context window (`1000000`).
- `architecture.input_modalities` includes `"image"` for vision-capable models.
- `reasoning.supported_efforts` lists the exact client effort tiers that the loaded model accepts, plus `"none"` when thinking can turn off:
  - Multi-effort model (for example Qwen 4): `["max", "high", "low", "none"]`, `default_effort: "high"`.
  - Switch-only model: one active tier plus `"none"` (for example `["max", "none"]`).
  - Non-reasoning model: `["none"]`, `default_effort: null` (no thinking control).

### `GET /props` and `GET /props?model=<id>` (native metadata endpoint)

Live capture from Basalt `0.8.0` (`2026-12-18`, identical on `/props` and `/props?model=qwen4-35b`):

```json
{
  "default_generation_settings": {
    "n_ctx": 1000000,
    "params": { "temperature": 1.0, "top_p": 0.95, "top_k": 20, "n_predict": -1 }
  },
  "total_slots": 1,
  "model_alias": "qwen4-35b",
  "chat_template": "qwen4 encoder (serve/models/qwen4_encoding.py)",
  "modalities": { "vision": true, "video": true },
  "models_autoload": true,
  "is_sleeping": false,
  "chat_template_caps": {
    "supports_tool_calls": true,
    "supports_parallel_tool_calls": true,
    "supports_reasoning_effort": true,
    "supports_system_role": true,
    "supports_preserve_reasoning": true
  },
  "model_path": "/models/Qwen4-35B-A3B-NVFP4.basalt",
  "build_info": "basalt 0.8.0",
  "basalt": { "version": "0.8.0", "capabilities": ["answer_now", "logprobs", "documents", "video"] }
}
```

- `default_generation_settings.n_ctx` reports the runtime context (`1000000`).
- `modalities.vision` reports the authoritative VLM flag (`true`). Behind `llama-swap`, this overrides the synthetic `architecture.input_modalities: ["text"]` on the proxy's root `/v1/models` response.
- `chat_template` can be a human-readable Python encoder description rather than Jinja text. The extension reads `reasoning.supported_efforts` and `chat_template_caps` first, and parses `chat_template` only when it contains Jinja syntax (`{%`).
- `chat_template_caps.supports_preserve_reasoning` shows whether Basalt honors `chat_template_kwargs.preserve_reasoning`.
- **Multi-model mode (`--config`):** plain `GET /props` returns only the active model (`router.shown()`). When `/v1/models` lists more than one model, the extension probes `GET /props?model=<id>` for each model in parallel and falls back to plain `/props` only if every `/props?model=<id>` request returns 404.
- **Lazy mode (`--lazy`, 0 VRAM when idle):**
  - While idle, `/v1/models` reports `status.value: "unloaded"` with `context_length`, `meta.n_ctx`, `architecture.input_modalities`, and `reasoning.supported_efforts`; `GET /props` returns `HTTP 200` with `is_sleeping: true` and uses 0 VRAM. The extension records `loaded: false` and keeps full context, vision, and thinking metadata.
  - During the initial boot window (`~3.5 s` `--gpu-plan`), `/v1/models` can report `status.value: "starting"` while `/props` returns `HTTP 503`. The extension keeps all `/v1/models` fields, marks enrichment as `"failed"`, and restores missing `/props` fields (such as `preserveThinkingDefault`) from the earlier cache without overwriting good cached data.

### `GET /health`

```json
{
  "status": "ok",
  "max_context": 1000000,
  "model": "qwen4-35b",
  "images": true,
  "api_key": false,
  "loaded": true,
  "loading": false,
  "service": "basalt",
  "percent": null,
  "swap": null
}
```

## Inference (`POST /v1/chat/completions`)

Verified live against Basalt `0.8.0` (`qwen4-35b`) on `2026-12-17`:

### Sampling fields

| Field | Wire behavior on Basalt `0.8.0` |
| --- | --- |
| `temperature`, `top_p`, `top_k`, `min_p`, `presence_penalty`, `frequency_penalty` | Validated and applied (`top_k: -5` -> HTTP 400; `min_p: 2` -> HTTP 400; `presence_penalty: "bad"` -> HTTP 400). |
| `repetition_penalty` | **Accepted and validated** (`repetition_penalty: -1` -> HTTP 400 `repetition_penalty: expected a number > 0 (1 = off), not -1`). |
| `repeat_penalty` | **Silently ignored** (`repeat_penalty: -1` -> HTTP 200). Do not send `repeat_penalty` to Basalt. |

### Thinking controls (`chat_template_kwargs`)

| Field | Wire behavior on Basalt `0.8.0` |
| --- | --- |
| `chat_template_kwargs.enable_thinking` | `false` turns thinking off (`reasoning_tokens: 0`). |
| `chat_template_kwargs.reasoning_effort` | Accepts `off`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Unknown strings return HTTP 400 (`unknown reasoning effort`). Top-level `reasoning_effort` is also accepted. |
| `chat_template_kwargs.preserve_reasoning` | **Accepted and validated** (`preserve_reasoning: "bad"` -> HTTP 400 `preserve_reasoning: expected true or false`). Basalt maps it to each model dialect's native switch (for example `preserve_thinking` on Qwen 4, `clear_thinking` on GLM5-Next, `drop_thinking` on DeepSeek 4.1). |
| `chat_template_kwargs.preserve_thinking` | **Silently ignored** (`preserve_thinking: "bad"` -> HTTP 200). The extension translates stored `preserve_thinking` to `preserve_reasoning` on the wire for Basalt models. |

### Tools and structured output (`response_format`)

Verified live on `2026-12-17`:

- Standard `response_format: { type: "json_schema", ... }` returns valid JSON (HTTP 200).
- `tools` with nested `$defs` / root-relative `$ref` and `maxLength: 2000` (with `tool_choice: "required"`) returned a valid tool call (HTTP 200).
- `response_format` `json_schema` with nested `$defs` / root-relative `$ref` and `maxLength: 2000` returned HTTP 400 (`grammar: schema: JSON schema conversion failed:`).
- `"Basalt"` is included in `LOCAL_ENGINES` for local schema repair so nested `$defs`/`$ref` and `maxLength: 2000` in both `tools` and `response_format.json_schema.schema` are normalized deterministically before reaching the server.

## Support status (`0.17.x`)

- **Direct Basalt standalone (`http://host:8084` or `/upstream/<member>`):** detected as `"Basalt"`, enriched via `GET /props` (single-model) or `GET /props?model=<id>` (`--config` multi-model) plus `/v1/models` `reasoning.supported_efforts`. Supports `--lazy` (`unloaded` / `is_sleeping: true`) and boot `starting`/`503` without corrupting cached metadata.
- **Mixed `llama-swap` root (`http://host`):** detected as `"llama-swap"`, reads `GET /running` fail-closed, probes only ready members, reads official `meta.llamaswap` cold metadata (`server_type`, `context_length`, `n_ctx`, `architecture`, `reasoning`) for unloaded members without waking them, and tags each model with its engine so Basalt models send `repetition_penalty`, `preserve_reasoning`, and the `x-session-id` header while `llama.cpp` models on the same source send `repeat_penalty`, `preserve_thinking`, and no session-affinity header.
- **Adapter `compat` and `/discover doctor` telemetry:** Basalt models disable cloud cache fields (`store`, `prompt_cache_key`, `prompt_cache_retention`) and enable `x-session-id` session affinity (`sessionAffinityFormat: "openrouter"`). Passive scans record `kv`, `total_slots`, and `basalt.version`; `/discover doctor` probes read-only `GET /v1/status` (only for direct or ready `llama-swap` members) for elastic KV ceiling, concurrency, and `last_timings.cache_n`.
