# Splash (`splash serve`)

- **Source:** Verified from Splash `1.8.2` server source (`server.py`, `frontend.py`, `chat_templates.py`, `request_fields.py`, `tool_schema.py`, `constraints.py`, `metrics.py`, `serve_options.py`) and oMLX `0.8.6rc2` `SplashEngine` delegation (`2026-12-19`).
- **Default port:** `8000` (configurable with `--port`, `SPLASH_PORT`, or `unix:PATH`; standalone single-model server, behind `llama-swap`, or delegated inside oMLX).
- **Purpose:** Apple Silicon native inference engine with radix/SSD prefix caching, quantized KV cache (`int8`, `bf16`, `nvfp4` on supported models), speculative drafting, vision and PDF input, `llguidance` constrained generation, and OpenAI / Anthropic-compatible endpoints.

## Detection

- `Server` header: direct `splash serve` sends `Server: Splash`.
- `/v1/models` body fingerprint (works both direct and behind proxies that strip `Server` headers):
  - `owned_by: "splash"` -> `"Splash"`.
- **Priority over the Ollama `:` heuristic:** Splash GGUF model IDs contain a colon (for example `unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL`). `detectServerType()` checks `Server: Splash` and `owned_by: "splash"` before the `id.includes(":")` Ollama fallback so GGUF tags are never misdetected as Ollama.
- **Behind a mixed `llama-swap` source:**
  - The extension reads `GET /running` first (fail closed; never wakes idle members).
  - For each ready Splash member, it probes `/upstream/<member>/v1/models` and `/upstream/<member>/status` and tags the member's models with `serverType: "Splash"`.
  - Unloaded members get zero `/upstream/*` calls. Static cold `meta.llamaswap` entries with `server_type: "splash"` normalize to `"Splash"`.
- **Authentication (`--api-key` / `SPLASH_API_KEY`):** accepts `Authorization: Bearer <key>` or `x-api-key: <key>` on every route except WebUI assets, `GET /health`, and `GET /ready`.
- **Host header validation:** Splash accepts its bind address, `localhost`, `127.0.0.1`, `::1`, or explicit `--allowed-host` entries; unknown `Host` headers receive HTTP `403`.

## Model discovery

### `GET /v1/models` (OpenAI layer)

Verified response shape on Splash `1.8.2`:

```json
{
  "object": "list",
  "data": [
    {
      "id": "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
      "object": "model",
      "created": 0,
      "owned_by": "splash",
      "max_model_len": 1048576,
      "context_length": 1048576,
      "vision": true,
      "input_modalities": ["text", "image", "pdf"],
      "limits": {
        "request_bytes": 134217728,
        "images": 16
      },
      "reasoning": {
        "thinks": true,
        "efforts": ["low", "high", "xhigh"],
        "default": "high"
      }
    }
  ]
}
```

- `context_length` and `max_model_len` report the active context window.
- `vision` (top-level boolean) and `input_modalities` (top-level string array) report image support. Non-Pi modalities such as `"pdf"` are filtered out so registered Pi models declare only `"text"` or `["text", "image"]`.
- `reasoning` (`{ thinks: boolean | null, efforts: string[], default: string | null }`) has three modes:
  - **No client reasoning control (`NO_REASONING`):** `{ "thinks": null, "efforts": [], "default": null }` (non-reasoning models, or servers locked with `--reasoning-effort`). `"Splash"` is in `ENGINES_WITH_CAPABILITY_LIST`, so this resolves cleanly to no thinking control (`reasoning: false`) without falling back to the family file.
  - **Toggle-only:** `{ "thinks": true | false, "efforts": [], "default": null }` (for example Qwen 3.6). Maps to `enable_thinking` toggle with `defaultOn = thinks`.
  - **Multi-effort:** `{ "thinks": true | false, "efforts": ["low", "high", "xhigh"], "default": "high" }`. Note that `efforts` excludes `"none"`. Combined with `reasoning_switch` from `GET /status`:
    - When `reasoning_switch` is `true` (or omitted): keeps `enable_thinking` toggle plus the listed efforts.
    - When `reasoning_switch` is `false` (for example Inkling 2 Mini on Splash): disables `enable_thinking` toggle (`thinkingDefault: null`) and prepends `"none"` to `reasoningEfforts` so Pi `off` sends `reasoning_effort: "none"`.

### `GET /status` (native enrichment and doctor telemetry endpoint)

Splash does not implement `/props` (HTTP `404`). Read-only `GET /status` provides both passive scan metadata and live `/discover doctor` telemetry:

```json
{
  "ready": true,
  "capabilities": { "max_context_tokens": 1048576 },
  "vision": true,
  "input_modalities": ["text", "image", "pdf"],
  "reasoning_switch": true,
  "chat_template": {
    "later_system": "patched",
    "later_tools": "in_place"
  },
  "weights": { "released": false, "restoring": false },
  "frontend": { "preparation_capacity": 4, "active": 0, "waiting": 0 },
  "scheduler": { "prefilling": 0, "decoding": 0, "queued": 0 },
  "disk": {
    "used_bytes": 4831838208,
    "capacity_bytes": 34359738368,
    "writes_gated": "no"
  },
  "cache": {
    "reused_tokens": 14200,
    "prompt_tokens": 16000,
    "reused_disk_tokens": 3100,
    "token_hit_rate": 0.8875
  },
  "metrics": {
    "prefill_tokens_per_second": 720.4,
    "decode_tokens_per_second": 84.2,
    "draft_acceptance_rate": 0.764
  },
  "gpu_share": { "percent": 100 },
  "memory_pressure": "normal",
  "thermal_state": "nominal"
}
```

- `capabilities.max_context_tokens` (or `maximum_context_tokens`) reports the runtime context limit.
- `chat_template.later_system` is `"native"`, `"patched"`, `"unsupported"`, or a `{ template_name: status }` object. When every reported template is `"native"` or `"patched"`, mid-conversation system messages are safe.
- `weights.released: true` (with `restoring !== true`) marks `loaded: false` while idle.
- A missing `/status` endpoint (`404` / `405` / `501`) returns enrichment `"none"`, not `"failed"`, and keeps all metadata extracted from `/v1/models`.

### `GET /health` and `GET /ready`

- `GET /health` (unauthenticated): `200 {"status": "ok"}` or `503 {"status": "engine_exit_overdue"}`.
- `GET /ready` (unauthenticated): `200 {"status": "ready"}` or `503 {"status": "unavailable"}`.

## Inference (`POST /v1/chat/completions`)

### Sampling fields

| Field | Wire behavior on Splash `1.8.2` |
| --- | --- |
| `temperature`, `top_p`, `top_k`, `min_p`, `presence_penalty`, `frequency_penalty` | Validated and applied (`temperature` in `[0, 2]`; `top_p` in `(0, 1]`; `top_k` `-1`/`0`/positive int; `min_p` in `[0, 1]`; penalties in `[-2, 2]`). |
| `repetition_penalty` | **Accepted and validated** (`> 0`, `1.0` = off). Selected by `repetitionPenaltyKeyForServer("Splash")`. |
| `repeat_penalty`, `store`, `prompt_cache_key`, `prompt_cache_retention` | **Silently ignored.** Do not send `repeat_penalty` or cloud cache fields. |
| `n != 1`, `logprobs: true`, `top_logprobs != null`, non-empty `logit_bias` | **Rejected with HTTP `400`.** |

### Thinking controls (`chat_template_kwargs`)

Splash accepts thinking controls both inside `chat_template_kwargs` and at top level.

- `families/index.json` configures `"Splash": { "thinking": "chat-template" }` so `buildLevelParams` sends `chat_template_kwargs` (`enable_thinking`, `reasoning_effort`, `preserve_thinking`).
- Keeping `"chat-template"` transport instead of `"top-level"` is required because `"top-level"` omits `preserve_thinking`, which causes Qwen templates to strip prior `<think>` blocks on each turn and invalidate the prefix KV cache.
- Splash reads `preserve_thinking` (not `preserve_reasoning`), so `preserveThinkingKeyForServer("Splash")` returns `"preserve_thinking"`.

### Mid-conversation system messages (`later_system`)

- Splash probes and auto-patches Jinja templates at startup so mid-conversation `role: "system"` messages work without breaking prefix KV cache.
- If a template reports `later_system: "unsupported"`, sending a mid-conversation system message returns HTTP `400`.
- `localModelCompat("Splash", userCompat, { laterSystem })` enables `supportsMidConvoSystemMessages: true` **only** when `/status` reports `"native"` or `"patched"`.
- `supportsMidConvoToolAdditions` stays `false` (`later_tools: "in_place"` applies only to Splash's proprietary `{"role": "system", "tools": [...]}` message field, not top-level `tools` mutation).
- Cloud cache keys (`store`, `prompt_cache_key`, `prompt_cache_retention`) and session affinity headers (`sendSessionAffinityHeaders`) stay disabled because Splash uses a unified radix/block prefix cache across unsalted requests.

### Tools and structured output (`response_format`)

- Splash compiles `strict: true` tool schemas and `response_format: { type: "json_schema" }` with `llguidance`.
- `$ref` lookups (`#/$defs/...`) resolve only against the root schema document; nested `$defs` with root-relative `$ref` return HTTP `400`.
- `"Splash"` is included in `LOCAL_ENGINES` in `extensions/index.ts` so `repairRequestToolSchemas` hoists nested `$defs` and inlines `$ref` deterministically for both `tools` and `response_format.json_schema.schema`.

## KV caching, SSD cache, and `/discover doctor` telemetry

- Passive scans record `later_system`, `later_tools`, `weights.released`, `frontend.preparation_capacity`, `gpu_share.percent`, and `disk.{used_bytes, capacity_bytes}` from `GET /status` and display them under each model in `/discover doctor` (with a warning when `later_system` is `"unsupported"`).
- Live `/discover doctor` telemetry queries read-only `GET /status` (2 s timeout, Bearer auth, never throws, strict fail-closed `GET /running` check when behind `/upstream/<member>`) and reports:
  - Token hit rate `%`, reused/prompt tokens (plus disk-reused tokens), prefill and decode `t/s`, draft acceptance `%`, and SSD used/capacity GiB.
  - Explicit warnings when `disk.writes_gated` is active, `memory_pressure` is not `"normal"`, or `thermal_state` is `"serious"` or `"critical"`.

## Standalone Splash vs Splash-behind-oMLX

| Dimension | Standalone `splash serve` | Splash-behind-oMLX (`oMLX` provider) |
| --- | --- | --- |
| Detected server type | `"Splash"` (`Server: Splash` or `owned_by: "splash"`) | `"oMLX"` + `/v1/models/status` `external_engine: "splash"` (while loaded) |
| Thinking transport | `chat_template_kwargs` (`enable_thinking`, `reasoning_effort`, `preserve_thinking`) | Client sends `chat_template_kwargs` to oMLX; oMLX translates to Splash top-level fields |
| Mid-convo system messages | `compat.supportsMidConvoSystemMessages` gated by `/status` `chat_template.later_system` | Handled by oMLX (`supportsMidConvoSystemMessages: true`; oMLX polls Splash `/status`) |
| Telemetry endpoint | `GET /status` | `GET /api/status` (oMLX aggregates Splash stats) |
| Cache header behavior | No `x-session-id` or `X-oMLX-Cache` headers needed | Ignores `X-oMLX-Cache` (`Splash disk cache (ignores X-oMLX-Cache)` in doctor) |

## Support status

- **Direct standalone Splash (`http://host:8000` or `/upstream/<member>`):** detected as `"Splash"`, enriched via `GET /status` and `/v1/models` `reasoning`/`vision`/`input_modalities`.
- **Mixed `llama-swap` root:** detected per ready member via `/running` + `/upstream/<member>/v1/models` and `/status` without waking idle members.
- **Wire contract & adapter `compat`:** `chat_template_kwargs` transport (`families/index.json`), `repetition_penalty`, `preserve_thinking`, `later_system`-gated `supportsMidConvoSystemMessages`, deterministic `llguidance` tool/`response_format` schema repair, and live `/discover doctor` cache/SSD/thermal telemetry.
