# SGLang (`sglang.launch_server`)

- **Source:** Official SGLang OpenAI API and runtime documentation (`docs.sglang.io`, updated `2026-12-19`).
- **Default port:** `30000` (`python -m sglang.launch_server --model-path <model>`, configurable with `--port`).
- **Purpose:** GPU-first serving engine with RadixAttention prefix caching, structured outputs, tool calling, speculative decoding, and Prometheus observability.

## Detection

- `Server` header containing `sglang` -> `"SGLang"`.
- `/v1/models` body fingerprint (works behind proxies that strip `Server` headers):
  - `owned_by: "sglang"` (case-insensitive) -> `"SGLang"`.
- **Generic `Server: uvicorn` fallback:** when `/v1/models` returns `Server: uvicorn` without an explicit engine marker and `GET /version` does not confirm vLLM, `enrichModels()` probes read-only `GET /get_server_info`. A valid SGLang server-info payload confirms `"SGLang"` and updates the scan `serverType`.
- **Behind a mixed `llama-swap` source:**
  - `GET /running` is checked first (fail closed; idle members receive zero requests).
  - Ready `SGLang` members are probed via `/upstream/<member>/v1/models` and `/upstream/<member>/get_server_info`.
  - Unloaded members use `meta.llamaswap` cold metadata (`server_type: "sglang"` normalizes to `"SGLang"`) or member-name inference without waking the engine.

## Model discovery

### `GET /v1/models` (OpenAI layer)

Standard OpenAI list (`id`, `object`, `created`, `owned_by`). SGLang often omits context length on `/v1/models`; runtime context is read from `GET /get_server_info`.

### `GET /get_server_info` (native enrichment endpoint)

Read-only endpoint exposing runtime server configuration:

```json
{
  "version": "0.4.6",
  "context_length": 131072,
  "disable_radix_cache": false,
  "max_total_num_tokens": 262144,
  "model_path": "Qwen/Qwen3-32B"
}
```

- Reads `sglang_version` or `version` -> `cache.engineVersion`.
- Reads positive `context_length` -> runtime `contextWindow` (preferred over catalog fallback).
- Reads `disable_radix_cache === true` -> `cache.sglangRadixCacheDisabled = true`.
- Reads positive `max_total_num_tokens` -> `cache.sglangMaxTotalTokens`.
- Confirms `serverType: "SGLang"`.
- A missing endpoint (`404` / `405` / `501`) returns enrichment `"none"`, not `"failed"`, and never throws.

## Inference (`POST /v1/chat/completions`)

### Sampling fields

| Field | Wire behavior on SGLang |
| --- | --- |
| `temperature`, `top_p`, `presence_penalty`, `frequency_penalty` | Standard OpenAI sampling fields. |
| `top_k`, `min_p` | Accepted directly on the OpenAI endpoint. |
| `repetition_penalty` | **Accepted.** Selected by `repetitionPenaltyKeyForServer("SGLang")`. |
| `store`, `prompt_cache_key`, `prompt_cache_retention` | Cloud-only fields; disabled by `localModelCompat("SGLang")`. |

### Thinking controls

- Server flag `--reasoning-parser <name>` (for example `qwen3`, `deepseek-r1`, `gemma4`) splits reasoning tokens into `message.reasoning_content` / `delta.reasoning_content`.
- Thinking controls are sent through `chat_template_kwargs` (`enable_thinking`, `reasoning_effort`, `preserve_thinking`).
- `preserveThinkingKeyForServer("SGLang")` returns `"preserve_thinking"`.

### Adapter `compat`

`localModelCompat("SGLang", userCompat)` disables cloud-only fields and session affinity headers:

- `supportsStore: false`
- `supportsLongCacheRetention: false`
- `promptCacheKeyMode: "disabled"`
- `sendSessionAffinityHeaders: false`
- `supportsMidConvoSystemMessages: false`
- `supportsMidConvoToolAdditions: false`

Explicit user `compat` overrides always take precedence.

## KV caching and `/discover doctor` telemetry

### Passive scan metadata and warnings

- Records `engineVersion`, `sglangMaxTotalTokens`, and `sglangRadixCacheDisabled` from `GET /get_server_info`.
- When `disable_radix_cache` is `true`, `/discover doctor` prints an explicit cache warning (`disable_radix_cache=true (RadixAttention prefix caching disabled)`).

### Live Prometheus telemetry (`GET /metrics`)

`/discover doctor` queries read-only `GET /metrics` (2 s timeout, optional `Authorization: Bearer <key>`, zero external parser dependencies, never throws, strict fail-closed `GET /running` check behind `/upstream/<member>` and mixed `llama-swap`):

| Prometheus metric | Doctor field | Notes |
| --- | --- | --- |
| `sglang:cache_hit_rate` | `cacheHitPct` | Normalized from `[0, 1]` ratio to `%` (averaged across ranks/series). |
| `sglang:token_usage` | `kvUsagePct` | Normalized from `[0, 1]` ratio to `%` (averaged across ranks/series). |
| `sglang:num_running_reqs` | `runningRequests` | Summed across series. |

## Support status

- **Direct SGLang (`http://host:30000` or `/upstream/<member>`):** detected as `"SGLang"`, enriched via `GET /get_server_info`, and monitored via Prometheus `GET /metrics`.
- **Generic `Server: uvicorn` proxy:** confirmed automatically via `GET /get_server_info`.
- **Mixed `llama-swap` root:** detected and probed only when `/running` reports the member as `ready`.
- **Wire contract:** `repetition_penalty`, `chat_template_kwargs`, cloud-leak-free `localModelCompat`, passive `disable_radix_cache` warnings, and live doctor telemetry.
