# vLLM (`vllm serve`)

- **Source:** Official vLLM OpenAI-Compatible Server documentation (`docs.vllm.ai`, updated `2026-12-19`).
- **Default port:** `8000` (`vllm serve <model>`, configurable with `--port`).
- **Purpose:** GPU-first serving engine (CUDA/ROCm/XPU) with PagedAttention, automatic prefix caching, structured outputs, tool calling, and Prometheus observability.

## Detection

- `Server` header containing `vllm` -> `"vLLM"`.
- `/v1/models` body fingerprints (work behind proxies that strip `Server` headers):
  - `owned_by: "vllm"` (case-insensitive) -> `"vLLM"`.
  - Both `root` (non-empty string) and `max_model_len` (positive number) on a `/v1/models` entry, checked after `oMLX`, `Basalt`, `Splash`, `llama-swap`, and `MTPLX` -> `"vLLM"`.
- **Generic `Server: uvicorn` fallback:** when `/v1/models` returns `Server: uvicorn` without an explicit engine marker, `enrichModels()` probes read-only `GET /version`. A JSON object with a non-empty `version` string confirms `"vLLM"` and updates the scan `serverType`.
- **Behind a mixed `llama-swap` source:**
  - `GET /running` is checked first (fail closed; idle members receive zero requests).
  - Ready `vLLM` members are probed via `/upstream/<member>/v1/models` and `/upstream/<member>/version`.
  - Unloaded members use `meta.llamaswap` cold metadata (`server_type: "vllm"` normalizes to `"vLLM"`) or member-name inference without waking the engine.

## Model discovery

### `GET /v1/models` (OpenAI layer)

Typical response shape:

```json
{
  "object": "list",
  "data": [
    {
      "id": "Qwen/Qwen3-32B",
      "object": "model",
      "created": 1734614400,
      "owned_by": "vllm",
      "root": "Qwen/Qwen3-32B",
      "max_model_len": 131072
    }
  ]
}
```

- `max_model_len` provides the active runtime context window (`--max-model-len`). When omitted, the extension falls back to the source default, the family file, and then `128000`.
- `architecture.input_modalities` is read when present to detect image input.

### `GET /version` (native enrichment endpoint)

Read-only endpoint returning the running vLLM version:

```json
{
  "version": "0.11.0"
}
```

- Stores `cache.engineVersion` and confirms `serverType: "vLLM"`.
- A missing endpoint (`404` / `405` / `501`) returns enrichment `"none"`, not `"failed"`, and never throws.

## Inference (`POST /v1/chat/completions`)

### Sampling fields

| Field | Wire behavior on vLLM |
| --- | --- |
| `temperature`, `top_p`, `presence_penalty`, `frequency_penalty` | Standard OpenAI sampling fields. |
| `top_k`, `min_p` | Accepted directly on the OpenAI endpoint. |
| `repetition_penalty` | **Accepted.** Selected by `repetitionPenaltyKeyForServer("vLLM")`. |
| `store`, `prompt_cache_key`, `prompt_cache_retention` | Cloud-only fields; disabled by `localModelCompat("vLLM")`. |

### Thinking controls

- Server flag `--reasoning-parser <name>` (for example `qwen3`, `deepseek_r1`) splits reasoning tokens into `message.reasoning_content` / `delta.reasoning_content`.
- Thinking controls are sent through `chat_template_kwargs` (`enable_thinking`, `reasoning_effort`, `preserve_thinking`) when the matched model family or user preset specifies them.
- `preserveThinkingKeyForServer("vLLM")` returns `"preserve_thinking"`.

### Adapter `compat`

`localModelCompat("vLLM", userCompat)` disables cloud-only fields and session affinity headers:

- `supportsStore: false`
- `supportsLongCacheRetention: false`
- `promptCacheKeyMode: "disabled"`
- `sendSessionAffinityHeaders: false`
- `supportsMidConvoSystemMessages: false`
- `supportsMidConvoToolAdditions: false`

Explicit user `compat` overrides always take precedence.

## KV caching and `/discover doctor` telemetry

### Passive scan metadata

- Records `cache.engineVersion` from `GET /version` and displays `vLLM <version>` in `/discover doctor`.

### Live Prometheus telemetry (`GET /metrics`)

`/discover doctor` queries read-only `GET /metrics` (2 s timeout, optional `Authorization: Bearer <key>`, zero external parser dependencies, never throws, strict fail-closed `GET /running` check behind `/upstream/<member>` and mixed `llama-swap`):

| Prometheus metric | Doctor field | Notes |
| --- | --- | --- |
| `vllm:prefix_cache_hits_total` / `vllm:gpu_prefix_cache_hits_total` and `vllm:prefix_cache_queries_total` / `vllm:gpu_prefix_cache_queries_total` | `cacheHitPct` | Primary V1 calculation: `(hits / queries) * 100` (summed across label series). |
| `vllm:gpu_prefix_cache_hit_rate` | `cacheHitPct` | V0 fallback when V1 counters are absent or zero queries; ignores negative sentinel values. |
| `vllm:kv_cache_usage_perc` or `vllm:gpu_cache_usage_perc` | `kvUsagePct` | Normalized from `[0, 1]` ratio to `%` (averaged across series). |
| `vllm:num_requests_running` | `runningRequests` | Summed across series. |

## Support status

- **Direct `vllm serve` (`http://host:8000` or `/upstream/<member>`):** detected as `"vLLM"`, enriched via `GET /version`, and monitored via Prometheus `GET /metrics`.
- **Generic `Server: uvicorn` proxy:** confirmed automatically via `GET /version`.
- **Mixed `llama-swap` root:** detected and probed only when `/running` reports the member as `ready`.
- **Wire contract:** `repetition_penalty`, `chat_template_kwargs`, cloud-leak-free `localModelCompat`, and live doctor telemetry.
