# Local Inference Provider API Reference

Research reference for the `/discover` extension: how each major local inference server
exposes its API, what metadata it reports, and where the plugin's current detection logic
has gaps. Researched 2026-08-28 from official docs, upstream READMEs, and (for oMLX /
mlx-lm / MTPLX) the server source code.

> **Not in the npm package.** `package.json` `files` does not list this directory. It is in
> the git repo, next to the code.
>
> The Ollama and LM Studio pages were written again on 2026-11-27 from the answers of live
> servers. The Basalt page was written on 2026-12-17 from live captures on Basalt 0.8.0.
> The Splash page was written on 2026-12-19 from Splash 1.8.2 server source.
> The vLLM and SGLang pages were updated on 2026-12-19 for native enrichment and Prometheus telemetry.
> The other pages have the research of 2026-08-28.

## Providers covered

| Provider | Default port | Doc | Plugin status today |
| --- | --- | --- | --- |
| llama.cpp (`llama-server`) | 8080 | [llama-cpp.md](llama-cpp.md) | ✅ detected + `/props` & router `/models` enrichment |
| Basalt (`jesdga95/basalt`) | 8084 | [basalt.md](basalt.md) | ✅ detected (direct and behind mixed `llama-swap`) + `/props` & `reasoning.supported_efforts` enrichment + `repetition_penalty` & `preserve_reasoning` wire keys |
| Splash (`splash serve`) | 8000 | [splash.md](splash.md) | ✅ detected (direct and behind mixed `llama-swap`) + `/status` & `reasoning`/`vision`/`input_modalities` enrichment + `later_system`-gated `compat`, `repetition_penalty`, `llguidance` schema repair & live doctor telemetry |
| vLLM | 8000 | [vllm.md](vllm.md) | ✅ detected (`Server`, `owned_by`, `root` + `max_model_len`, or `uvicorn` + `/version`) + `/version` enrichment + Prometheus `/metrics` doctor telemetry |
| Ollama | 11434 | [ollama.md](ollama.md) | ✅ detected (also through a proxy) + `/api/tags`, `/api/ps`, `/api/show` enrichment; OpenAI sampling fields only |
| LM Studio | 1234 | [lm-studio.md](lm-studio.md) | ✅ detected (also through a proxy) + `/api/v0/models`, `/api/v1/models` enrichment |
| oMLX | 8000 | [omlx.md](omlx.md) | ✅ best-supported (own server + status enrichment) |
| MTPLX | 8000 | [mtplx.md](mtplx.md) | ✅ detected via `capability` field (0.7.0) |
| SGLang | 30000 | [sglang.md](sglang.md) | ✅ detected (`Server`, `owned_by`, or `uvicorn` + `/get_server_info`) + `/get_server_info` enrichment (`context_length`, `disable_radix_cache` warning) + Prometheus `/metrics` doctor telemetry |
| mlx-lm (official MLX) | 8080 | [mlx-lm.md](mlx-lm.md) | ⚠️ undetected, no metadata |
| LocalAI / KoboldCpp / Jan / TGI / mlx-openai-server | — | [other.md](other.md) | ⚠️ generic only |

## How the plugin works today (baseline for tuning)

1. **Probe** `GET {baseUrl}/v1/models` with optional `Authorization: Bearer` — hard failure
   on anything but a 200 with a `data: [{ id, ... }]` array.
2. **Detect server type** (`detectServerType`):
   - `Server` header containing `llama-cpp`/`llama.cpp`, `basalt`, `splash`, `ollama`, `vllm`, `sglang`,
     `lm-studio`/`lmstudio`, `omlx`; `X-Powered-By: omlx`
   - `owned_by` fallbacks: `omlx`, `basalt`, `splash`, `vllm`, `sglang`, `llamacpp`, `llama-swap`, `organization_owner` (LM Studio), `library` (Ollama)
   - body fingerprints: `basalt` object -> Basalt; `meta.llamaswap` -> llama-swap; **`capability` field on `/v1/models` entries → MTPLX** (0.7.0); `root` + `max_model_len` -> vLLM
   - generic `Server: uvicorn` fallback: `GET /version` confirms vLLM; else `GET /get_server_info` confirms SGLang
   - model ids containing `:` → Ollama
   - else `OpenAI-compatible`
3. **Native-endpoint enrichment** (`enrichModels`) — one best-effort pass, fills
   only what `/v1/models` omitted, never fails the scan (1 s timeout for each call; 30 s for a
   scan that the user starts for one source). The result is `ok`, `failed` or `none`. After
   `failed`, each model with the same id keeps the native values of the earlier scan:
   - llama.cpp `GET /props` → runtime `n_ctx`, `modalities.vision` and `chat_template` (single-model); when `role: "router"`, probes `GET /models` for unloaded models and per-model `status.args`/`status.preset`/`architecture`
   - Basalt `GET /props` (or `GET /props?model=<id>` on `--config` multi-model servers) + `/v1/models` `reasoning.supported_efforts` → runtime `n_ctx`, `modalities.vision`, `--lazy` load state, thinking controls, and `supports_preserve_reasoning`
   - Splash `GET /status` + `/v1/models` `reasoning`, `vision`, `input_modalities` → runtime `max_context_tokens`, vision, `reasoning_switch`, `chat_template.later_system`, `later_tools`, `weights.released`, `prep_slots`, `gpu_share`, and SSD disk usage
   - vLLM `GET /version` (also probed on generic `Server: uvicorn`) → confirms `"vLLM"` and stores `cache.engineVersion`; `/discover doctor` probes Prometheus `GET /metrics`
   - SGLang `GET /get_server_info` (also probed on generic `Server: uvicorn`) → confirms `"SGLang"` and stores `cache.engineVersion`, runtime `context_length`, `max_total_num_tokens`, and `disable_radix_cache` warning; `/discover doctor` probes Prometheus `GET /metrics`
   - llama-swap `GET /running` (fail closed) → probes `/upstream/<member>/v1/models` and `/props` only for ready members; reads official `meta.llamaswap` cold metadata (`issue #264`) for unloaded members without waking them; keeps per-model `serverType` so mixed sources send the right wire keys
   - oMLX `GET /v1/models/status` → effective `max_context_window`, `max_tokens`,
     `loaded`, `thinking_default` (matched by physical id *and* user alias)
   - Ollama `GET /api/ps` → loaded set and the context of each load; `GET /api/tags` →
     maximum context, `capabilities` (model type, image input, thinking); `POST /api/show`
     only for a card with no `capabilities`
   - LM Studio `GET /api/v0/models` + `GET /api/v1/models` → load state, loaded context,
     maximum context, model type, image input, thinking options
4. **Extract per-model config** (first value found wins):
   - context window: `context_length` → `context_window` → `max_model_len` →
     `max_context_len` → `max_context_length` → `status.args --ctx-size` →
     `status.preset ctx-size` → `meta.n_ctx` → enrichment → source default → family file → 128000.
     For Ollama and LM Studio the enrichment value is the context of the load, never the
     maximum of the model
   - max output: `max_tokens` → `max_output_tokens` → `max_completion_tokens` →
     `status.args --n-predict` → source default → 16384
   - reasoning: `capabilities` incl. `reasoning` → `reasoning` field →
     `--reasoning-budget` ≠ 0 → (oMLX only) Qwen-name heuristic → oMLX status `thinking_default`
   - vision: `architecture.input_modalities` → vision architecture keys
     (`vision_config`, `vision_model`, `mm_proj`, `multi_modal_projector`) →
     `--mmproj`/`--vision` args or preset name → oMLX `capabilities` → enrichment `vision`
   - the context/max-token chains end with **enrichment** before the source default
5. **Register with Pi** with per-model `compat`:
   - llama.cpp / oMLX / Ollama: `supportsDeveloperRole: false`
   - oMLX: `thinkingFormat: "qwen-chat-template"`, `supportsReasoningEffort: true`
6. **Profiles** (0.6.0): named thinking/sampling bundles; wire key for repetition penalty
   is chosen by server type (`repeat_penalty` for llama.cpp/LM Studio,
   `repetition_penalty` for Basalt/oMLX/vLLM/SGLang and generic servers). Ollama gets no `top_k`,
   no `min_p` and no repetition penalty. For Basalt, `preserve_thinking` is sent as
   `chat_template_kwargs.preserve_reasoning`.
7. **llama-swap members**: for a source URL with `/upstream/<member>`, a background scan
   first reads `GET {origin}/running`. The scan runs only when `/running` lists the member as
   ready. A timeout, a network error, HTTP 404, another status or a body that is not a
   llama-swap answer means no scan (fail closed).

## Done in 0.7.0 (native-endpoint enrichment)

| # | Provider | What changed |
| --- | --- | --- |
| 1 | llama.cpp | `/props` probed: real runtime `n_ctx` (no more 128000 fallback on single-model servers) + authoritative `modalities.vision` VLM flag |
| 3 | oMLX | `/v1/models/status` probed: effective per-model context + max tokens, `[loaded]` flag, `thinking_default` → reasoning detection (alias-aware matching) |
| 4 | Ollama | `/api/tags` + `/api/ps` probed: `[loaded]` flag. (0.7.0 registered the maximum context of the model card as the window. That was a defect. The window is now the context of the load.) |
| 6 | MTPLX | Detected via the `capability` field on `/v1/models` entries (still generic if a build omits it on chat entries) |

## Done in 0.12.0 (Ollama and LM Studio, also behind llama-swap)

| # | Provider | What changed |
| --- | --- | --- |
| 4 | Ollama | The window is the context of the load (`/api/ps`). `capabilities` of `/api/tags` give the model type, image input and the thinking control. The OpenAI sampling fields only. |
| 5 | LM Studio | `/api/v0/models` and `/api/v1/models` give the load state, the loaded context, the maximum context, the model type, image input and the thinking options. Helper files are hidden. |
| 11 | llama-swap | A background scan of `/upstream/<member>` runs only when `GET /running` lists the member as ready. |

## Done in 0.15.0 (Basalt and mixed llama-swap)

| # | Provider | What changed |
| --- | --- | --- |
| 12 | Basalt | Detected via `owned_by: "basalt"`, `basalt` object, or `Server` header. Enriched via `/props` (`n_ctx`, `modalities.vision`, `chat_template_caps.supports_preserve_reasoning`) and `/v1/models` `reasoning.supported_efforts`. Sends `repetition_penalty` and `chat_template_kwargs.preserve_reasoning`. |
| 13 | llama-swap (mixed) | Detected via `owned_by: "llama-swap"` or `meta.llamaswap`. Reads `GET /running` fail-closed and probes `/upstream/<member>/v1/models` + `/props` (plus router `/models` fallback) only for ready members, assigning per-model `serverType` so Basalt and llama.cpp models on the same source use their own wire keys without waking unloaded members. |
| 14 | llama.cpp (router) | When `GET /props` reports `role: "router"`, probes `GET /models` (read-only) to list unloaded models omitted by `/v1/models` and merge per-model `status.value`, `status.args` (`--ctx-size`, `-c`, `--mmproj`, `--reasoning-budget`), `status.preset`, and `architecture`. |

All enrichment is silent best-effort. A missing endpoint (HTTP 404, 405 or 501) adds no
data. A failed call (a timeout, a connection error, another status) keeps the native values
of the earlier scan for each model with the same id. `tests/enrichment.test.ts` and
`tests/engines.test.ts` cover it with local HTTP fixtures.

## Done in 0.19.0 (vLLM and SGLang)

| # | Provider | What changed |
| --- | --- | --- |
| 15 | vLLM | Detected via `Server` header, `owned_by: "vllm"`, `root` + `max_model_len`, or `Server: uvicorn` + `GET /version`. Enriched via read-only `GET /version` (`cache.engineVersion`). `/discover doctor` parses Prometheus `GET /metrics` (`prefix_cache_hits_total`/`prefix_cache_queries_total`, `gpu_prefix_cache_hit_rate`, `kv_cache_usage_perc`/`gpu_cache_usage_perc`, `num_requests_running`) with Bearer auth and L019 fail-closed protection. |
| 16 | SGLang | Detected via `Server` header, `owned_by: "sglang"`, or `Server: uvicorn` + `GET /get_server_info`. Enriched via read-only `GET /get_server_info` (`engineVersion`, runtime `context_length`, `max_total_num_tokens`, and `disable_radix_cache` warning). `/discover doctor` parses Prometheus `GET /metrics` (`cache_hit_rate`, `token_usage`, `num_running_reqs`) with Bearer auth and L019 fail-closed protection. |

## Remaining gaps (next tuning candidates, ranked)

| # | Provider | Gap | What's available but unused |
| --- | --- | --- | --- |
| 7 | mlx-lm | No detection signal, zero metadata | needs a **manual server-type field** in the TUI (would also help Jan/LocalAI/KoboldCpp/TGI) |
| 9 | Ollama | The OpenAI layer maps only `temperature`, `top_p`, `presence_penalty`, `frequency_penalty` | **native `/api/chat`** accepts all sampling values in `options` — a backend migration, not a config flip |

## Conventions used in the per-provider docs

- **Detection** — how the plugin identifies the server today and what to add
- **Model discovery** — every endpoint that reports models/metadata, with the exact JSON
  shapes the plugin can consume
- **Inference** — supported request fields for chat completions, with the plugin-relevant
  subset called out (sampling, thinking, vision, tools)
- **Gaps** — concrete, verifiable tuning work items
