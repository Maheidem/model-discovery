# @maheidem/model-discovery

Local model discovery **and** wire/caching adapter for the Pi coding agent. It scans self-hosted OpenAI-compatible servers, registers models with accurate context windows and vision/reasoning capabilities, and configures per-level thinking controls, recommended sampling, tool/JSON schema repair, and engine-specific KV-cache compatibility automatically across TUI, RPC, JSON, and print modes.

## Install & Quick Start

Requires Pi **1.6.0+** and Node **22.19+**.

```bash
pi install npm:@maheidem/model-discovery
# or from git:
pi install git:github.com/Maheidem/model-discovery
```

In Pi:

```text
/discover                                 # open the interactive dashboard
/discover scan-local                      # auto-discover running localhost servers
/discover http://localhost:8080           # add a server directly (shorthand for source add)
/discover http://192.168.1.50:8080        # LAN host (or authenticated oMLX at http://localhost:8123)
/discover model <id> test                 # smoke-test tool calling, thinking control & KV cache
/model                                    # pick any registered model and cycle thinking levels
```

Agents can also enroll sources via the LLM-callable tool:

```text
discover_models(url="http://localhost:8080", providerName="local-llama")
```

Prefer the masked `/discover` UI or `--key-from-env` for API keys so credentials never enter session transcripts.

## Supported Local Engines

| Engine | Native Enrichment & Doctor Telemetry | Wire Transport & Sampling | Caching & Compat Adaptation |
| --- | --- | --- | --- |
| **oMLX** ([doc](docs/providers/omlx.md)) | `/v1/models/status` (ctx, load, `model_type`, thinking & `reasoning_levels`); `/api/status` in `doctor` | `chat_template_kwargs` + `repetition_penalty` | `supportsMidConvoSystemMessages: true`, cloud cache keys off |
| **Splash** ([doc](docs/providers/splash.md)) | `splash serve` `/v1/models` (`vision`, `input_modalities`, `reasoning`) + `/status` (`later_system`, `later_tools`, `weights.released`, SSD/thermal telemetry in `doctor`) | `chat_template_kwargs` + `repetition_penalty` | `later_system`-gated `supportsMidConvoSystemMessages`, `llguidance` schema repair, cloud cache keys off |
| **Basalt** ([doc](docs/providers/basalt.md)) | `/props` (`/props?model=<id>`), `/v1/models` `reasoning.supported_efforts`; `/v1/status` in `doctor` | `chat_template_kwargs` (`preserve_reasoning`) + `repetition_penalty` | `x-session-id` affinity (`openrouter`), cloud cache keys off |
| **llama.cpp** ([doc](docs/providers/llama-cpp.md)) | `/props` + router `/models` (`status`, args, presets); `/slots` in `doctor` (when enabled) | `chat_template_kwargs` + `repeat_penalty` | Deterministic schema repair, cloud cache keys off |
| **llama-swap** ([doc](docs/providers/README.md)) | `/running` (fail-closed), ready `/upstream/<member>/*`, cold `meta.llamaswap` | Underlying engine keys per model (supports mixed Basalt + llama.cpp) | Per-model engine compat; never wakes idle members in background |
| **Ollama** ([doc](docs/providers/ollama.md)) | `/api/ps` (loaded ctx), `/api/tags` (`capabilities`), `/api/show` fallback | Top-level `reasoning_effort` (`none`–`high`); OpenAI sampling only | Cloud cache keys off; loaded-vs-max context warnings |
| **LM Studio** ([doc](docs/providers/lm-studio.md)) | `/api/v0/models` + `/api/v1/models` (loaded ctx, `capabilities.reasoning`, hides helpers) | Top-level `reasoning_effort` (`none`–`xhigh`) + `repeat_penalty` | Cloud cache keys off (stops `prompt_cache_retention` warnings) |
| **vLLM** ([doc](docs/providers/vllm.md)) | `/version` (`engineVersion`), `/v1/models` (`max_model_len`, `root`); `/metrics` Prometheus prefix-cache & KV telemetry in `doctor` | `chat_template_kwargs` + `repetition_penalty` | Cloud cache keys off + deterministic schema repair |
| **SGLang** ([doc](docs/providers/sglang.md)) | `/get_server_info` (`engineVersion`, `context_length`, RadixAttention status); `/metrics` Prometheus cache telemetry in `doctor` | `chat_template_kwargs` + `repetition_penalty` | Cloud cache keys off + schema repair; warns if `disable_radix_cache=true` |
| **Generic OpenAI** ([other](docs/providers/other.md)) | `/v1/models` (`max_model_len`, `architecture`, MTPLX `capability`) | `chat_template_kwargs` + `repetition_penalty` | Cloud cache keys off + schema repair on local/private hosts |

Per-model fields resolve in strict priority order: **user override → server report → source default** (context/max tokens) **→ family file → fallback** (`128000` ctx / `16384` max tokens). Non-chat models (embeddings, STT/TTS, rerankers, draft/assistant helpers) stay hidden from `/model` unless explicitly unhidden.

## Zero-Click Adaptive Base Models & Bundled Families

Every registered base model (`<model>`) is **already adaptive** across Pi's seven thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). The extension maps each level to the nearest effort the model actually accepts (or `off`/`high` for toggle-only templates) and merges recommended sampling automatically via `samplingParamsByThinkingLevel` — **no `@adaptive` alias is needed** unless you want custom overrides.

- **Server truth wins:** When Ollama, LM Studio, Basalt, or Splash reports no thinking capability, the model stays `off`-only with family sampling and never sends thinking fields.
- **Auto-healing stored presets:** If a model's family changes or a stored preset sends a thinking value the server now rejects, stored presets and routing are rewritten safely on registration while preserving valid custom presets.
- **Customize anytime:** Open **Custom presets & aliases…** (or run `/discover preset defaults`) to copy family presets into your config, create 1-click coding-agent presets from **Create from recipe…** (`Strict JSON / Deterministic`, `Fast Subagent`, `Deep Coding / Architect`), create fixed `<model>@<slug>` aliases, or map a custom `<model>@adaptive` router. Toggle **Adaptive defaults** off (`defaults off`) to revert a base model to switch-only behavior.

**40 bundled families** (`families/index.json`, rev 7 — see [docs/model-families.md](docs/model-families.md) for the complete 40-family table, sampling defaults, and template sources):

| Series | Bundled Family IDs | Thinking Controls | Vision |
| --- | --- | --- | --- |
| **Qwen** (6) | `qwen4`, `qwen3.8`, `qwen3.6`, `qwen3.5`, `qwen3.5-small`, `qwen3` | Toggle (`preserve_thinking` on 3.6/3.8/4) + efforts on 3.8 & 4 | Yes (3.5–4) |
| **DeepSeek** (5) | `deepseek-v4.1`, `deepseek-v4`, `deepseek-v3.2`, `deepseek-v3.1`, `deepseek-r1` | Efforts (`low`–`high`) on V4/V4.1; toggle on V3.1/V3.2; R1 always-on | No |
| **GLM** (5) | `glm-5.3`, `glm-5.2`, `glm-5`, `glm-4.7`, `glm-4.6` | Toggle + efforts (`low`–`high`) on 5.2/5.3; toggle (`preserve_thinking`) on 4.6–5 | No |
| **Kimi** (6) | `kimi-k3`, `kimi-k2.7-code`, `kimi-k2.6`, `kimi-k2.5`, `kimi-k2-thinking`, `kimi-k2` | Efforts on K3; toggle on K2.5–K2.7; K2-Thinking always-on; K2 non-reasoning | K2.5–K3 |
| **MiniMax** (3) | `minimax-m3.1`, `minimax-m3`, `minimax-m2` | Toggle + efforts on M3.1; toggle on M3; always-on on M2 | No |
| **Mistral / Devstral** (3) | `mistral5-nemochonk`, `mistral-small-4`, `devstral` | Efforts (`low`/`high`/`max`) on NemoChonk, (`none`/`high`) on Small 4; Devstral non-reasoning | NemoChonk & Small 4 |
| **Inkling** (3) | `inkling2-small`, `inkling2-mini`, `inkling` | Efforts (`none`–`max`, 6–7 levels) | v2 Small & Mini |
| **Gemma, LFM3 & Others** (9) | `gemma4`, `lfm3`, `lfm3-omni`, `gpt-oss`, `muse-glimmer-1.5`, `flint`, `nemotron-3.5`, `nemotron-cascade-3`, `k2-horizon` | Toggle on Gemma 4 / Nemotron 3.5 / Cascade 3; efforts on GPT-OSS / Muse 1.5 / K2-Horizon; Flint always-on; LFM3 server-driven | Gemma 4, LFM3 Omni, Muse 1.5, Nemotron 3.5 Super-VL/Bolt |

Family definitions refresh automatically in the background at most once every 24 hours without requiring a package update, or immediately via `/discover families update`. Set `PI_MODEL_DISCOVERY_NO_FAMILY_UPDATE=1` to disable auto-refresh or `PI_MODEL_DISCOVERY_FAMILIES_URL` to mirror from a custom base URL.

## Local Caching Adapter & `/discover doctor`

Every registered model receives engine-specific `compat` flags (explicit `provider.compat` keys always take precedence) plus runtime safeguards:

- **Cloud cache-key leak suppression:** Sets `supportsStore: false`, `supportsLongCacheRetention: false`, and `promptCacheKeyMode: "disabled"` across all local engines so Pi never leaks `store`, `prompt_cache_key`, or `prompt_cache_retention` even when `PI_CACHE_RETENTION=long` is active.
- **oMLX & Splash mid-conversation system preservation:** Enables `supportsMidConvoSystemMessages: true` on oMLX models and on Splash models whose `/status` reports `later_system` as `"native"` or `"patched"`, preserving token-0 KV prefix caches across mid-conversation system updates.
- **Basalt session affinity:** Enables `sendSessionAffinityHeaders: true` (`sessionAffinityFormat: "openrouter"`, sending `x-session-id` and auto-suppressing on compaction) per Basalt model, even inside mixed `llama-swap` sources.
- **Deterministic schema repair (`tools` + `response_format`):** Normalizes outgoing tool schemas and `response_format.json_schema.schema` for local endpoints (including llama.cpp and Splash `llguidance` strict schemas) — hoisting/inlining nested `$defs`/`$ref` and working around the llama.cpp nested-array `maxLength: 2000 → 2001` grammar failure — while leaving clean and cloud payloads untouched. Opt out per source (`"repairToolSchemas": false`) or globally (`PI_MODEL_DISCOVERY_NO_SCHEMA_REPAIR=1`).
- **Live fail-closed cache telemetry in `/discover doctor`:** Performs read-only 2 s probes against `/api/status` (oMLX), `/status` (Splash), `/v1/status` (Basalt), `/slots` (llama.cpp), and Prometheus `/metrics` (vLLM & SGLang), alongside passive cache health warnings (slot contention, CPU spill, GPU KV offload/flash-attn, SGLang `disable_radix_cache=true`, loaded-vs-max and `<= 16,384` coding-agent context warnings, and token-0 effort-switch notes).
- **Soft token-0 KV-prefix switch notice:** In interactive sessions, shows a single non-blocking `info` notification per session and model when you first switch thinking levels on a model whose template injects thinking effort/mode at token 0 (re-prefilling the prefix KV cache).
- **Agent Readiness Smoke-Test Probe (`/discover model <id> test`):** Explicitly verifies three coding-agent essentials against the live server — nested `$defs`/`$ref` tool calling, `off`/`on` thinking control & `<think>` leak detection, and 2-turn KV prefix cache reuse + tok/s metrics — with secret redaction and two-press confirmation on idle `llama-swap` members.
- **Strict `llama-swap` fail-closed standby:** For `/upstream/<member>` URLs, startup scans, `rescan-all`, `scan-local`, panel opens, `doctor`, and `discover_models` read `GET /running` first and never wake an idle or unknown engine — serving the cached catalogue as `engine not running` or `engine state unknown`. Only explicit user actions (`source add`, `source rescan`, API-key check, `model test`) start the member, with two-press confirmation in TUI.

## Terminal UI (`/discover`) & Headless CLI

`/discover` renders fixed **23-row** panels (`@maheidem/pi-panel-kit`) one surface at a time so the composer never moves or smears. Every panel action has an exact headless `/discover` CLI equivalent.

| Surface | How to Open | What It Provides |
| --- | --- | --- |
| **Home dashboard** | `/discover` | Paginated per-source health (`ready`, `standby`, `degraded`, `unavailable`), scan status, **Scan localhost…** (`s`), add / re-scan all / doctor / maintenance |
| **Local server scanner** | `Scan localhost…` / `/discover scan-local` | Read-only 400 ms parallel scan of 7 standard localhost ports (detects 401/403 auth-required servers); 1-click handoff to Add source |
| **Source panel & settings** | Pick a source | Opens instantly from cache (models-first, paginated), explicit Re-scan (`r`), and **Source settings…** (rename, masked API key, fallback ctx/max, armed remove) |
| **Model panel** | Pick a model | `Adaptive defaults` at top, effective engine tag, value + origin per field, tight-context warnings, **Test for agents** (`t`), reasoning/vision/family overrides, `Visible in /model` |
| **Custom presets & aliases** | Model → presets | **Create from recipe…** (`c`: Strict JSON, Fast Subagent, Deep Architect), copy family defaults, engine-aware preset editor (`preserve_reasoning`, `repeat_penalty`), optional 7-level `@adaptive` router |
| **Maintenance & Help** | `Maintenance & Help…` | Re-scan all, family data update, diagnostics (`doctor`), storage path, command reference |
| **Tool cards** | `discover_models` | Neutral per-state status cards (`✓ registered`, `⊘ online · no models`, `✗ failed`) with suggested next step |

### Headless CLI Reference

Outside TUI mode, bare `/discover` prints status instead of opening a panel.

```text
/discover                                         open dashboard (prints status outside TUI)
/discover <url>                                   add source shorthand
/discover status | doctor | scan-local | rescan-all | paths | help
/discover families update                         refresh family data + re-register sources

/discover source list                             list configured sources
/discover source add <url> [--name <name>]        probe + register source
/discover source open <name>                      open source panel (TUI)
/discover source rename <old> <new>               rename provider in /model
/discover source auth <name> [--key-from-env ENV] set bearer key (masked TUI if flag omitted)
/discover source defaults <name> ctx <n> [max <n>]
/discover source rescan <name>                    refetch + re-register one source
/discover source remove <name> [--yes]            unregister + delete source

/discover model <id> vision|reasoning on|off|auto [--source <name>]
/discover model <id> ctx|max <n> [--source <name>]
/discover model <id> defaults|hidden on|off [--source <name>]
/discover model <id> family <family>|auto|none [--source <name>]
/discover model <id> test [--source <name>]       run 3-check agent readiness probe

/discover preset defaults <source> <modelId> [--yes]
/discover preset set <source> <modelId> <slug> <field> <value>
/discover preset remove <source> <modelId> <slug> [--yes]
/discover routing set <source> <modelId> <level> <slug>
/discover routing conventional <source> <modelId>
/discover routing remove <source> <modelId> [--yes]
```

Supported `preset set` fields: `enable_thinking`, `reasoning_effort`, `preserve_thinking`, `temperature`, `top_p`, `top_k`, `min_p`, `repetition_penalty`, `presence_penalty`, `frequency_penalty`. Add `--source <name>` to `model` commands when an ID exists on multiple sources; `auto` clears a stored `vision` or `reasoning` override.

```text
/discover source add http://localhost:8123 --name local-omlx
/discover source auth local-omlx --key-from-env OMLX_API_KEY
/discover source defaults local-omlx ctx 131072 max 16384
/discover model qwen4-35b-a3b family qwen4 --source local-omlx
/discover preset defaults local-omlx qwen4-35b-a3b
```

**Safety rules:** API keys are accepted **only** through masked TUI input or `--key-from-env ENV` — never as inline CLI arguments. Destructive operations require two presses in TUI (arm-then-confirm) and explicit `--yes` in headless commands.

## Storage, Migrations & Further Docs

- **Config & offline cache:** Stored atomically with `0600` permissions in `~/.pi/agent/model-discovery.json` (follows `PI_CODING_AGENT_DIR`; inspect with `/discover paths`), with downloaded family data cached beside it in `model-discovery-families.json`. Failed scans and incomplete scans with zero visible chat models never overwrite a healthy cached catalogue. Corrupt JSON is preserved as `model-discovery.json.corrupt-<timestamp>` instead of being overwritten.
- **Automatic migrations:** Startup upgrades redundant default `@adaptive` copies to zero-click base models and updates matching Pi `settings.json` references while preserving all custom presets, custom slugs, and fixed aliases (creating `0600` `.bak-*` backups before modifying files).
- **Wire debugging:** Set `PI_MODEL_DISCOVERY_WIRE_LOG=<file>` to append one JSONL record per request containing provider, model, thinking level, counts, and effective sampling/thinking parameters — never message text or API keys.
- **Further reading:**
  - [docs/model-families.md](docs/model-families.md) — family match rules, template sources, level mapping, and sampling tables
  - [docs/providers/README.md](docs/providers/README.md) — per-engine API detection, native enrichment, and wire quirks
  - [CHANGELOG.md](CHANGELOG.md) — release history
  - [LICENSE](LICENSE) — MIT License
