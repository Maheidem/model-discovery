# Changelog

## [0.19.1] - 2026-12-21

### Added

- **Two new bundled model families (`families/index.json` rev `6` → `7`, 40 total families):**
  - **`flint`** (`families/flint.json`): `RecursiveSI/flint` & `flint-v1.1` (39.8B-A2.5B coding-agent MoE, `262144` context, always-thinking without toggle/effort switch, `temperature: 1.0`, `topP: 0.95`, `topK: 20`).
  - **`nemotron-3.5`** (`families/nemotron-3.5.json`): NVIDIA Nemotron 3.5 `Lightning-30B-A3B`, `Super-VL-120B-A12B` (+vision), and `Bolt-74B-A9B` (+vision) (`262144` fallback context, `enable_thinking` toggle default on, `temperature: 1.0`, `topP: 0.95`; excludes non-chat/specialized variants such as `asr-streaming`, `Parse`, `Transcribe`, `Rerank`, `Content-Safety`, `Decision`).
- **vLLM Prometheus `gpu_prefix_cache_*_total` counter fallback (`extensions/providers.ts`):** `parseVllmMetricsTelemetry` now also accepts `vllm:gpu_prefix_cache_hits_total` / `vllm:gpu_prefix_cache_queries_total` before falling back to the V0 `vllm:gpu_prefix_cache_hit_rate` gauge.

## [0.19.0] - 2026-12-20

### Added

- **Zero-Config Localhost Auto-Discovery (`extensions/local-scan.ts`, `extensions/commands.ts`, `extensions/ui/home.ts`, `extensions/ui/add-panel.ts`, `extensions/index.ts`):**
  - Added `/discover scan-local` and the 23-row `Scan localhost…` picker from Home and Add Source.
  - Concurrently probes standard local ports (`8123`, `8000`, `8080`, `8081`, `11434`, `1234`, `30000`), detects authenticated engines (`401`/`403`, e.g., oMLX/Splash), deduplicates `localhost`/`127.0.0.1`/`[::1]`, and strictly skips `llama-swap` `/upstream/*` paths so standby engines are never woken.
- **Agent Readiness Smoke Test (`extensions/agent-probe.ts`, `extensions/commands.ts`, `extensions/ui/endpoint-panel.ts`, `extensions/index.ts`):**
  - Added `/discover model <id> test [--source <name>]` and the `Test for agents` action on the Model panel (with two-press confirmation for idle `llama-swap` members).
  - Runs 3 micro-probes against the selected model: **tool calling** (including `$defs`/`$ref` schema repair), **thinking control** (detecting `<think>`/`[THINK]` or `delta.reasoning` leaks into `content` and off-level leaks), and **2-turn KV cache + tok/s** (`cached_tokens` / `timings.cache_n`), with full secret redaction.
- **First-class `vLLM` and `SGLang` provider support (`extensions/providers.ts`, `extensions/profiles.ts`, `extensions/model-plan.ts`, `extensions/ui-model.ts`, `families/index.json`, `docs/providers/vllm.md`, `docs/providers/sglang.md`):**
  - Native engine detection via `/version`, `/get_server_info`, and `/v1/models` body signatures; `vLLM` and `SGLang` added to `LOCAL_ENGINES` for deterministic `$defs`/`$ref` schema repair and to `families/index.json` `servers`.
  - Passive cache enrichment (including SGLang `disable_radix_cache` warning) and live Prometheus `/metrics` telemetry parsing in `/discover doctor` (prefix cache hit ratio, radix cache hit rate, KV cache usage, running/waiting requests).
- **1-Click Preset Recipes & Agent Guardrails (`extensions/profiles.ts`, `extensions/model-plan.ts`, `extensions/ui/endpoint-panel.ts`, `extensions/ui-model.ts`, `extensions/index.ts`):**
  - Added `PRESET_RECIPES` (`strict-json`, `fast-subagent`, `deep-architect`), `buildRecipePreset`, and the 23-row `Create from recipe…` picker in the Presets panel.
  - Added `agentContextWarning` (`<= 16,384` tokens) in the Model panel and `/discover doctor`.
  - Added a once-per-session soft notification (`notifiedToken0Switch`) on `thinking_level_select` when switching thinking levels mid-conversation on token-0 effort-injection families (`isToken0EffortFamily`).
- **Community Open-Weight Model Families Pack (`families/*.json`, `families/index.json` rev `5` → `6`, 38 total families):**
  - Added 23 primary-source-verified families across DeepSeek (`deepseek-r1`, `deepseek-v3.1`, `deepseek-v3.2`, `deepseek-v4`, `deepseek-v4.1`), GLM (`glm-4.6`, `glm-4.7`, `glm-5`, `glm-5.2`, `glm-5.3`), GPT-OSS (`gpt-oss`), MiniMax (`minimax-m2`, `minimax-m3`, `minimax-m3.1`), Kimi (`kimi-k2`, `kimi-k2-thinking`, `kimi-k2.5`, `kimi-k2.6`, `kimi-k2.7-code`, `kimi-k3`), K2-Horizon (`k2-horizon`), Mistral Small 4 (`mistral-small-4`), and Devstral (`devstral`), including 9 newly verified token-0 effort families in `isToken0EffortFamily`.

### Changed

- Updated [README.md](README.md) and [docs/model-families.md](docs/model-families.md) for `vLLM`, `SGLang`, localhost scanning, agent readiness testing, preset recipes, and all 38 bundled model families; replaced a legacy LAN IP example comment in `extensions/providers.ts`.

## [0.18.0] - 2026-12-19

### Added

- **First-class native Splash (`splash serve`) provider support (`extensions/providers.ts`, `extensions/profiles.ts`, `extensions/model-plan.ts`, `extensions/index.ts`, `extensions/ui-model.ts`, `families/index.json` rev `5`, `docs/providers/splash.md`):**
  - Detection via `Server: Splash` header or `/v1/models` `owned_by: "splash"` (runs before the `id.includes(":")` Ollama heuristic so Splash GGUF tags like `unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL` are never misdetected as Ollama behind proxies).
  - Native `/v1/models` extraction for top-level `vision`, `input_modalities` (filtering non-Pi modalities such as `"pdf"`), and `reasoning` (`{ thinks, efforts, default }`, accurately recognizing `NO_REASONING` `{ thinks: null, efforts: [], default: null }` via `ENGINES_WITH_CAPABILITY_LIST` without false family fallback).
  - Read-only `GET /status` enrichment (direct and ready `llama-swap` members) capturing runtime context, `reasoning_switch`, `chat_template.later_system` (`"native" | "patched" | "unsupported"`), `later_tools`, `weights.released`, `prep_slots`, `gpu_share`, and SSD disk usage.
  - Wire & caching adapter: `chat_template_kwargs` transport (`families/index.json`), `repetition_penalty`, `llguidance` deterministic `$defs`/`$ref` + `maxLength` schema repair (`LOCAL_ENGINES`), and `later_system`-gated `supportsMidConvoSystemMessages` (`true` only when `"native"` or `"patched"`).
  - Live `/discover doctor` Splash telemetry (`GET /status`, strict L019 fail-closed): hit rate %, reused / disk-reused tokens, prefill/decode t/s, draft acceptance %, SSD used/capacity GiB, and warnings for gated disk writes, memory pressure, and thermal state.
- **Revamped `README.md` (627 → 154 lines) & scrubbed personal hostnames/paths** across public docs (`README.md`, `docs/model-families.md`, `docs/providers/splash.md`).

### Fixed

- **oMLX `reasoning_levels` thinking report (fixes #1):** when oMLX `/v1/models/status` returns `null` for template-probed fields (`thinking_default`, `preserve_thinking_default`, `reasoning_efforts`) on Python-rendered checkpoints (such as `qwen4_moe`, `mistral_large5`, `deepseek_v4*`, and Splash-backed models without a Jinja file), `applyOmlxThinking` now parses authoritative `reasoning_levels` (`"off"`/`"on"` as toggle stops, effort names as efforts, `[]` as non-thinking), leaves `hasThinkingReport` unset when all four fields are `null`/absent, and falls back to `family.thinking.readsPreserve` when `preserveThinkingDefault === undefined`.

## [0.17.1] - 2026-12-18

### Added

- **Three new bundled model families (`families/index.json` revision `3` → `4`, 15 total families):**
  - **`muse-glimmer-1.5`** (`families/muse-glimmer-1.5.json`): Meta `Muse-Glimmer-1.5-30B` (1M native context / `262144` fallback, vision + tools, `toggle: false`, `efforts: ["low","medium","high","xhigh"]`, `temperature: 1`, `topP: 0.95`, `topK: 64`; intentionally excludes v1.0 `Muse-Glimmer-30B`).
  - **`mistral5-nemochonk`** (`families/mistral5-nemochonk.json`): Mistral 5 NemoChonk Nano `95B-A7B` & Flash `422B-A24B` (1M native context / `262144` fallback, vision + tools, Tekken v15 `toggle: false`, `efforts: ["low","high","max"]`, `temperature: 1`, `topP: 1`, `minP: 0.005`; matches `nemochonk`/`nanochonk`/`mistral-5` while keeping `-mtp` chat models visible).
  - **`nemotron-cascade-3`** (`families/nemotron-cascade-3.json`): NVIDIA `Nemotron-Labs-Cascade-3-30B-A3B` (1M native context / `262144` fallback, text-only + tools, `toggle: true`, `efforts: []`, `truncate_history_thinking: false` by default, `temperature: 1`, `topP: 0.95`, `topK: 0`).
- Added `muse-glimmer-1.5` and `mistral5-nemochonk` to the `/discover doctor` token-0 effort-injection cache note (`extensions/ui-model.ts`).
- Added `HELPER_MODEL_NAME` rules in `detectModelKind()` (`extensions/families.ts`) to hide prefix `dflash-*`/`mmproj-*` and suffix `*-assistant` helper models by default while keeping `-dflash` and `-mtp` chat models visible.

## [0.17.0] - 2026-12-18

### Added

- **Per-model local caching & compatibility adapter (`localModelCompat`, `describeLocalModelCompat` in `extensions/profiles.ts`, wired in `extensions/index.ts`):**
  - Suppresses cloud-only OpenAI fields across all local engines (`supportsStore: false`, `supportsLongCacheRetention: false`, `promptCacheKeyMode: "disabled"`, `sendSessionAffinityHeaders: false`, `supportsMidConvoSystemMessages: false`, `supportsMidConvoToolAdditions: false`) — stops `store: false` noise and prevents `PI_CACHE_RETENTION=long` from leaking `prompt_cache_key` / `prompt_cache_retention: "24h"` (eliminating LM Studio `[WARN]` spam `#3997`).
  - Enables `supportsMidConvoSystemMessages: true` (keeping `supportsMidConvoToolAdditions: false`) exclusively for **oMLX** models to preserve token-0 prefix KV cache on mid-conversation system updates (`preserve_mid_system_cache` + Splash `later_system`).
  - Enables `sendSessionAffinityHeaders: true` + `sessionAffinityFormat: "openrouter"` (sending `x-session-id` only, auto-suppressed on Pi compaction `cacheRetention: "none"`) per model for **Basalt** — isolated cleanly even inside mixed `llama-swap` sources and inherited by fixed/adaptive aliases, while always allowing explicit `provider.compat` overrides.
- **Zero-extra-request passive cache enrichment (`extensions/providers.ts`):**
  - Captures additive optional `ModelCacheInfo` (`cache`) from already-fetched native endpoints across all 5 engines (oMLX `external_engine`/`pinned`; Basalt `basalt.kv`/`kv.supported`/`total_slots`/`basalt.version`; llama.cpp `total_slots`/`endpoint_slots`/`is_sleeping` + router `parallel`/`cacheRam`/`cacheDisk`/`swaFull`/`noContextShift`/`sleepIdleSeconds`; Ollama `size`/`size_vram`/`expires_at`; LM Studio `offload_kv_cache_to_gpu`/`flash_attention`/`parallel`/`context_checkpoints`/`remaining_ttl_seconds`/`engine`), preserved additively by `restoreEnrichment`.
- **On-demand `/discover doctor` live cache telemetry & health diagnostics (`fetchDoctorCacheTelemetry` in `extensions/providers.ts`, `buildDiagnosticsLines` in `extensions/ui-model.ts`):**
  - Strictly fail-closed (`L019`, 2s timeout, never wakes idle `llama-swap` members, never calls `/admin/api/stats`): queries `GET /api/status` on oMLX (live `cache_efficiency` %, cached/prompt tokens, avg prefill t/s), `GET /v1/status` on active Basalt (`elastic_kv_ceiling`, `serving`, `preemptions`, `last cache_n`), and `GET /slots` on active llama.cpp when `endpoint_slots` is enabled.
  - Surfaces active per-engine adapter policy, passive cache health warnings (single-slot contention, Basalt `< 0.9.0`, `cache-ram === 0`, missing `--cache-disk`, Ollama CPU spill, LM Studio GPU offload/flash-attn), and a token-0 thinking-level switch cache note.
- **`response_format.json_schema.schema` deterministic schema repair (`extensions/schema-repair.ts`):** extends `repairRequestToolSchemas` to apply `$defs`/`$ref` hoisting and `maxLength: 2000 → 2001` repair to `response_format.json_schema.schema` on local providers while preserving object identity on clean payloads.

### Fixed

- `filterChatTemplateKwargs` (`extensions/profiles.ts`) now strips `preserve_thinking` and `preserve_reasoning` whenever `controls.preserveThinking === false` (protects Gemma 4 `L011` even on hand-edited presets).
- `parseTemplateThinking` (`extensions/families.ts`) now detects both `preserve_thinking` and `preserve_reasoning` in raw Jinja templates.

## [0.16.0] - 2026-12-18

### Added

- **Base-model-first adaptive UX & automatic v2 → v3 migration** (`extensions/profile-migration.ts`, `extensions/storage.ts`):
  - Every base model `<model>` is now presented and used directly as the adaptive model by default (zero-click, no `@adaptive` alias required unless you customize values).
  - One-time startup migration (`profileSchemaVersion: 2 → 3`) automatically cleans redundant `@adaptive` copies identical to bundled family defaults and prunes orphaned preset sets for models no longer in `cachedModels`, while preserving all customized presets, explicit `preserve_thinking: false`, custom alias slugs, and exposed fixed aliases (`exposeAsModel !== false`).
  - Rewrites matching `@adaptive` references in Pi's `settings.json` (`defaultModel`, `enabledModels`, `modelThinkingLevels`) to their base model id, creating `0600` timestamped `.bak-*` backups of both `model-discovery.json` and `settings.json` before any removal.
- **Redesigned TUI panels (strict 23-row fixed frames across every screen):**
  - **Home (`extensions/ui/home.ts`):** compact 4 global actions, paginated Sources list (up to 10 sources per page), zero-free health status line.
  - **Source panel (`extensions/ui/endpoint-panel.ts`):** opens instantaneously from cache (models-first, up to 10 models per page, explicit `Re-scan source` `r`) with a dedicated **Source settings…** subpanel (`buildSourceSettingsSnapshot`: rename, masked API key, clearable fallback ctx/max, arm-then-confirm remove).
  - **Model panel:** `Adaptive defaults` promoted to top, effective engine tag per model, inverted `Visible in /model` label, unified `Custom presets & aliases…`, disabled `Reset overrides` when clean.
  - **Preset editor:** engine-aware field labels (`preserve_reasoning` on Basalt, `repeat_penalty` on llama.cpp/LM Studio, disabled unsupported Ollama OpenAI-layer fields `top_k`/`min_p`/`repetition_penalty` and disabled `preserve_thinking` when unsupported by the engine).
  - **Maintenance & Help (`extensions/ui/advanced-panel.ts`):** focused global hub (removed duplicated source list; fixed 88-column clipping of `--key-from-env`).

### Fixed

- `Re-scan source` now immediately re-registers the provider and refreshes the footer thinking status after saving the live catalogue.
- Routing panel compacted to fit all 7 Pi thinking levels + 5 actions inside the exact 23-row fixed frame (eliminates 25-row overflow).
- Preset editor now separates immutable `handle` from editable `slug` (no cursor jump on rename) and matches field keys cleanly for Ollama model ids containing `:` (e.g. `qwen3.8-27b:latest`).
- `Create custom preset` allocates a unique free slug (`nextFreePresetSlug`) instead of colliding on repeated creates.
- Opening `Adaptive alias (@adaptive)…` with zero presets auto-copies bundled family defaults when available.
- `Clear API key` armed state renders with error styling (`...armCell`).
- Add-source registration gate no longer blocks hidden or family-covered models.
- Removed dead transitional picker panels and obsolete `"slice 3"` copy.

## [0.15.2] - 2026-12-18

### Added

- **Basalt multi-model (`--config`) enrichment:** probes `GET /props?model=<id>` per model in parallel (direct and behind ready `llama-swap` members) when `/v1/models` exposes more than one model, with fallback to plain `GET /props` if every per-model call returns 404.
- **`llama-swap` official `metadata:` cold discovery (`issue #264`):** reads `meta.llamaswap.{server_type, context_length, n_ctx, architecture, reasoning, preserve_reasoning, chat_template_caps}` on both `type: "model"` and `type: "alias"` entries (aliases inherit missing fields from their parent `type: "model"`) strictly for unloaded members without sending any `/upstream/*` request. Live enrichment for ready members still takes highest priority.
- Live-verified fixtures and regression tests (`tests/engines.test.ts` + `tests/offline.e2e.ts`) for Basalt standalone `--lazy` (`unloaded` + `starting`/`503`), Basalt multi-model (`/props?model=<id>`), and `llama-swap` cold `meta.llamaswap` discovery.

### Fixed

- **Basalt `--lazy` idle and boot (`starting`/`503`) handling:** records `loaded: false` when `status.value === "unloaded"` or `is_sleeping: true` (including behind `llama-swap`), and leaves `preserveThinkingDefault` unset when `/props` returns `503` during `--gpu-plan` boot so `restoreEnrichment()` preserves previously cached `preserve_reasoning` metadata instead of clearing it.
- Refreshed `docs/providers/llama-cpp.md`, `docs/providers/basalt.md`, and `docs/providers/README.md` in ASD-STE100 English.

## [0.15.1] - 2026-12-18

### Notes

- Re-release of `0.15.0` to npm (`0.15.0` hit a `409 Conflict` registry staged-version lock and was never published). No code changes from `v0.15.0`.

## [0.15.0] - 2026-12-18

### Added

- Native **Basalt** (`jesdga95/basalt`) provider support (verified live against Basalt `0.8.0` serving `Qwen4-35B-A3B-NVFP4` on RTX 5090).
  - Detection: `detectServerType()` detects `"Basalt"` via `Server` header containing `basalt`, `/v1/models` `owned_by: "basalt"`, or the entry-level `basalt` object (works both direct and behind proxies).
  - Native enrichment (`enrichModels`): probes `GET /props` for runtime `default_generation_settings.n_ctx` (`1000000`), `modalities.vision`, and `chat_template_caps.supports_preserve_reasoning`, and reads `/v1/models` `reasoning.supported_efforts` + `default_effort` to build the thinking profile (multi-effort, switch-only, and non-reasoning `["none"]` models). `"Basalt"` is included in `ENGINES_WITH_CAPABILITY_LIST` and `LOCAL_ENGINES` (for local tool-schema repair).
  - Wire parameters: sends `repetition_penalty` (Basalt validates `repetition_penalty` and ignores `repeat_penalty`) and translates stored `preserve_thinking` to `chat_template_kwargs.preserve_reasoning` on the wire (Basalt validates `preserve_reasoning` and ignores `preserve_thinking`).
- Mixed **`llama-swap`** source enrichment (`detectServerType` -> `"llama-swap"` via `owned_by: "llama-swap"` or `meta.llamaswap`):
  - Strictly fail-closed (`L019`): reads `GET /running` first (starts no engine) and probes `/upstream/<member>/v1/models` and `/props` **only** for members listed as `state: "ready"`. Unloaded members are never probed and keep earlier cached enrichment (without `loaded`).
  - Tags each model with its underlying engine (`ModelEnrichment.serverType` / `ModelConfig.serverType`), so a single mixed `llama-swap` source serving both Basalt (`qwen4-35b`, `1000000` ctx, `vision: true` overriding llama-swap's synthetic `["text"]`) and `llama.cpp` (`qwen3.8-27b`, `gemma4-*`, `inkling-2-mini`) sends `repetition_penalty` + `preserve_reasoning` to Basalt models and `repeat_penalty` + `preserve_thinking` to `llama.cpp` models (including base models, fixed aliases, and adaptive routers via `ProfileExpansionOptions.levelOptionsByModel`).
- `llama-server` multi-model router `GET /models` probing (`extensions/providers.ts`): when `GET /props` returns `{ role: "router" }`, probes native `GET /models` (strictly read-only, never loads models) to append unloaded models omitted by `/v1/models` and merge per-model `status` (`value`, `args` including `--ctx-size` / `-c` / `--flag=value` / `--mmproj` / `--reasoning-budget`, `preset`) and `architecture`. Ready `llama.cpp` router members behind mixed `llama-swap` also fall back to `/upstream/<member>/models` when `/upstream/<member>/v1/models` omits unloaded aliases or `status`.
- Provider documentation: `docs/providers/basalt.md` with live-verified `2026-12-17` captures, refreshed `docs/providers/llama-cpp.md` (`/props` and router `/models` status), plus updates to `docs/providers/README.md` and `README.md`.
- Regression coverage: trimmed live-captured fixtures in `tests/fixtures/engines/`, unit tests in `tests/enrichment.test.ts`, `tests/engines.test.ts`, `tests/profiles.test.ts`, and offline end-to-end tests in `tests/offline.e2e.ts` (direct Basalt, `/upstream/basalt-qwen4` fail-closed + ready, and mixed `llama-swap`).

### Fixed

- `llama.cpp` runtime context precedence (`b13432` live shakedown): positive runtime `--ctx-size`, preset `ctx-size`, `meta.n_ctx`, and native `/props` / upstream enrichment now take priority over training `context_length` (`--ctx-size 0` still falls through to `context_length`).
- Mixed `llama-swap` per-model load state and cold vision fallback: upstream `llama.cpp` router `status.value` (`loaded` / `unloaded`) overrides the proxy's blanket `loaded` flag; single-model `/props` matching no longer applies to non-matching models; and synthetic text-only `architecture.input_modalities` on unloaded `llama-swap` entries leaves `vision` unknown so family defaults (for example Qwen 4 image input) still apply.
- Updated three `tests/offline.e2e.ts` assertions (`reduced profile`, `Ollama Inkling`, `LM Studio Inkling`) to match the `0.14.0` stored preset auto-rewrite behavior.

## [0.14.0] - 2026-12-06

### Added

- Stored preset auto-rewrite. A stored preset set is a snapshot of the family defaults at save time, and it could go stale without anyone noticing: on mac-m3 the alias `main` swapped from Qwen3.8-Flash-Next to Qwen4-35B-A3B and the stored routing kept sending `reasoning_effort: "medium"`, which the Qwen4 template rejects. Now every registration checks each model with stored data two ways (`profile-rewrite.ts`): (1) the resolved family differs from the new `modelProfileFamily` provenance stamp (an additive optional field in `model-discovery.json`) → full rewrite from the current family defaults; (2) a stored preset sends a thinking value the current controls reject → the same rewrite, from any cause. The rewrite replaces the presets with the bundled ones, drops the rejected presets, keeps custom presets with valid values and their sampling, keeps a custom `aliasSlug`, and rebuilds the routing on the bundled level map. Legacy data without a stamp is validated but not rewritten; a valid stamp is written at the next registration. Without family defaults the rewrite only drops the invalid presets and removes a routing that names a dropped slug. The new set is used by the same registration; the file write reloads the config first (the startup scans run at the same time). Tests: `tests/profile-rewrite.test.ts` covers the control check, both triggers, the rewrite construction and the persistence.

## [0.13.1] - 2026-12-06

### Added

- Model family Qwen 4 (`qwen4.json`, released 2026-12-04 with `Qwen/Qwen4-35B-A3B`). The family covers the 35B-A3B MoE: image input, tools, fallback context 262144 (the native context is 1048576; the servers report their own value), and the thinking control of the official template: `enable_thinking` toggle plus the efforts `low`, `high` and `xhigh` (there is no `medium`), `preserve_thinking` sent, default on at effort `high`. The level map never sends `medium`, which the template rejects. Bundled sampling per the model card and the Unsloth guide, which agree: off `temperature` 0.7, `top_p` 0.80, `top_k` 20, `presence_penalty` 1.5; on `temperature` 1.0, `top_p` 0.95, `top_k` 20, `presence_penalty` 0. Note: the official repo has no `chat_template.jinja` at the root (it is under `tokenizer-compat/`), and the mlx-community quant `Qwen4-35B-A3B-oQ4e-mtp` ships the template as Python code (trust remote code) that oMLX discovery does not read, so oMLX reported no thinking values until the official Jinja template was copied into the model directory (done 2026-12-06 on both oMLX servers; both now report `thinking_default: true` and the three efforts). On mac-m3 the model id in `/v1/models` is the alias `main`, which matches no pattern; set the family override to `qwen4` on the model panel there. Tests: matcher entries, approved values, the server-report and family profiles, and a `mapLevels` test that `medium` never goes out. Verified live on local-mac: every pi level sends only the accepted efforts with the family sampling.

## [0.13.0] - 2026-11-29

### Added

- Model family LFM3 (LiquidAI). Two family files cover the text and omni variants of the first release: `lfm3.json` (text, `LFM3-1.7B`: pure-text chat, tools, no image input, fallback context 200,000, general sampling `temperature` 0.1, `top_k` 50, `repetition_penalty` 1.1 per the model card) and `lfm3-omni.json` (omni `LFM3-Omni-2B`: image and audio input, tools, fallback context 128,000, greedy text output `temperature` 0 per the model card). The family declares no thinking control: LiquidAI reports the whole LFM3 family as non-reasoning (`enable_thinking=True` is not supported), so with no server report pi offers off only with the instruct preset. On the oMLX servers of the home lab the server report (a template flag) wins and pi offers the off/high toggle: default on for the text model (`thinking_default: true`) and default off for the omni (`thinking_default: false`). The vision (`LFM3-VL-2B`) and audio (`LFM3-Audio-2B`) models are out of scope and stay server-truth; the match patterns deliberately exclude them. Tests: `tests/families.test.ts` covers the match, the capability split and the sampling of both families, and the family-store fixtures now expect eleven families. Verified live with the repo extension on both oMLX servers: the text model registers with `temperature` 0.1, `top_k` 50 and `repetition_penalty` 1.1, and the omni with `temperature` 0 at every level, with `enable_thinking` in `chat_template_kwargs`.

## [0.12.1] - 2026-11-28

### Fixed

- The keys n and p change the page of a report screen (`/discover doctor`, `status`, `paths`, `help` and the family data). Before, the screen showed the hint "n / p page", but the keys did nothing. The shortcut line now shows "p prev page · n next page · q back".
- After a page change, the message line shows the page marker of the new page, for example "page 2/3 · nothing here is editable". Before, it showed "next page › updated" until the cursor moved. The marker is a message of the change, so it also stays until the cursor moves.
- The page index stops at the first and the last page. Before, "next page" on the last page increased a hidden index, and "previous page" then had to be pressed more than one time.

### Changed

- README: `/discover doctor` shows the context warning for measured values only.

## [0.12.0] - 2026-11-28

### Added

- Ollama and LM Studio behind a llama-swap proxy. A source URL can be `<origin>/upstream/<member>`, for example `http://host/upstream/ollama`. `normalizeEndpointUrl`, `upstreamMember`, `fetchRunningMembers` and `backgroundScanBlock` are in `providers.ts`.
- Server type detection through a proxy. A proxy removes the engine headers. The `/v1/models` body value `owned_by: "organization_owner"` gives LM Studio, and `owned_by: "library"` gives Ollama.
- LM Studio enrichment from `GET /api/v0/models` and `GET /api/v1/models`: the load state, the loaded context, the maximum context, the model type, image input and the thinking options (`capabilities.reasoning.allowed_options`).
- Ollama enrichment from `capabilities` of `GET /api/tags` (model type, image input, thinking control) and from `GET /api/ps` (the context of each load). `POST /api/show` runs only for a model card with no `capabilities` list.
- The no-swap rule. A background scan sends no request to a llama-swap member that does not run. For a source URL with `/upstream/<member>`, the start of pi, `rescan-all`, the open of a source panel and a registration with no catalogue first read `GET <origin>/running`, which starts no engine. A source with another URL gets no `/running` request. The scan runs only when `/running` lists the member as ready. The rule fails closed: a timeout, a network error, HTTP 404, another status or a body that is not a llama-swap answer gives no scan. The source then uses its cached catalogue.
- The `discover_models` tool never starts a llama-swap engine. For a member URL it reads `/running` first. When the member does not run, or its state is unknown, the tool makes no scan and tells the user to run `/discover source add` or `/discover source rescan <name>`.
- Two source states: `engine not running` and `engine state unknown`. They show on the home panel, in `/discover status` and in `/discover doctor`. They are states, not errors. The new optional field `lastScanSkipped` of a source stores the state.
- Two presses for the row "Re-scan source" of a member whose engine does not run, or whose state is not known. The first press sends no request and says which engine starts and that the running engine stops. The typed verb `/discover source rescan <name>` needs no `--yes`.
- Text that tells the user that a scan starts an engine: the add panel, the source panel, the API-key field, `source add` and `source rescan`. The `/discover` usage text has the rule.
- A 30 s timeout for a scan that the user starts for one source (`EXPLICIT_SCAN_TIMEOUT_MS`): add, rescan of that source and an API-key check. It applies to every server type, to `/v1/models` and to each native call of that scan. In 0.11.0 a native call had 1 s and `/v1/models` had no timeout. An engine start can take many seconds.
- The loaded context as the registered window for Ollama and LM Studio. The maximum context of the model is stored as `maxContextWindow` and is never the registered window. A model that is not loaded keeps the value of its last load. A model that was never seen loaded gets the lowest loaded context of the other loaded chat models of the source, but not more than its own maximum. A loaded embedding, speech or helper model does not give this value. A source default context of the user wins over this estimate.
- A context warning. When the loaded context is lower than the maximum, the model panel and `/discover doctor` show one line with the two values and where to raise the loaded value (`contextLimitWarning` in `model-plan.ts`).
- No thinking control. When Ollama or LM Studio lists the capabilities of a model and the list has no thinking capability (Ollama: no `thinking`; LM Studio: no `reasoning` key), the model gets the profile with no control (`hasThinkingControl` false). The family file is not used for thinking. No request sends `reasoning_effort`, `chat_template_kwargs` or `preserve_thinking`, also from a stored preset and from the adaptive alias. pi offers the level `off` only. The bundled presets are one preset `default` with the family sampling, and the adaptive alias maps each level to it. The model panel shows `thinking: none · from server`.
- The accepted top-level `reasoning_effort` values of each engine (`TOP_LEVEL_EFFORTS` in `profiles.ts`): Ollama `none` to `high`, LM Studio `none` to `xhigh`. A higher effort becomes the highest accepted value. Thinking on with no effort sends `medium`.
- A live harness for the engines. `tests/live/matrix.json` has 17 rows: 7 oMLX rows, 5 Ollama rows and 5 LM Studio rows. `tests/live/engine.mjs` reads `/running`, starts an engine, reads the loaded context and swaps back to llama.cpp. The harness checks that the start of pi starts no engine, that no helper id is registered, and that llama.cpp is the only ready engine member at the end. A run of the 10 engine rows on 2026-11-28 passed 79 of 79 cases.
- Tests: `tests/engines.test.ts` and the fixtures in `tests/fixtures/engines/` (trimmed answers of Ollama, LM Studio and llama-swap of 2026-11-27 and 2026-11-28), and new offline e2e tests that run a real `pi` against fake engines.

### Changed

- LM Studio hides each model that is not a chat model: an embedding model, a model whose `arch` contains `tts`, a helper file (`arch` `eagle3`, `gemma4-assistant` or `dflash`, `format` `torch_safetensors`), and an id that `/api/v1/models` does not list. The `dflash` rule also works when `/api/v1/models` does not answer.
- Ollama hides a model whose `capabilities` list has no `completion`.
- The Ollama sampling filter. For an Ollama source the extension sends only `temperature`, `top_p`, `presence_penalty` and `frequency_penalty`. It does not send `top_k`, `min_p` or a repetition penalty. The preset list of the source panel shows only the fields that go out.
- A scan with ids but no visible chat model does not replace a cached catalogue that has a visible model (`judgeScan` in `model-plan.ts`). The cached models stay registered, and the source shows `degraded` with the reason. A first add with no visible model saves the source, registers no model and tells the user to rescan.
- When a native call of a scan fails, each model with the same id keeps the native values of the earlier scan (`restoreEnrichment`). A missing native endpoint (HTTP 404, 405 or 501) is not a failure. `enrichModels` now returns `ok`, `failed` or `none`.
- A `/v1/models` reasoning flag wins over an engine report with no thinking control.
- `normalizeEndpointUrl` also removes a trailing `/v1` from the source URL. The scan adds `/v1/models`.
- Outside the TUI, `runLoader` runs the work directly. Thus `/discover source rescan` and `/discover rescan-all` print their result in print mode.
- `source add` with no `--name` (command, add panel and `discover_models`) puts the llama-swap member in the generated name, for example `local-10-0-0-3-ollama`. A generated name that a source of another URL uses gets a number (`-2`, `-3`). In 0.11.0 the add merged into, or replaced, that source with its presets, routing, overrides and API key. An add of the same URL again with no name rescans its source, as before.
- `engines.node` in `package.json` is `>=22.19.0`, the same as pi 1.6.1. The scan code uses `AbortSignal.any`, which Node 18 does not have.
- Changes of the stored format are additive. The new field `lastScanSkipped` and the new `__md` fields `maxContextWindow` and `contextWindowFrom` are optional.

### Fixed

- Ollama: 0.11.0 registered the maximum context of the model card (`details.context_length`) as the context window. The window is now the context of the load (`/api/ps` `context_length`).
- A failed native call removed the server values (context, image input, thinking report) from the cached catalogue. The values of the earlier scan now stay. This applies to every server type: oMLX `/v1/models/status`, llama.cpp `/props`, Ollama and LM Studio. It is the one intended change for oMLX and llama.cpp sources. Example: when oMLX `/v1/models/status` answers HTTP 500, 0.11.0 registered the family values, and 0.12.0 registers the server values of the last good scan.
- `upstreamMember` threw `URIError` for a malformed percent escape in the path (for example `/upstream/%zz`). The add panel then failed to render. It now uses the raw path part.
- LM Studio lists only its bundled embedding model for 1 to 5 s after its start behind llama-swap. A scan in that time unregistered the source. The cached models now stay registered.
- Ollama answered HTTP 500 and LM Studio answered HTTP 400 for an effort that the engine does not accept. The extension now sends only an accepted value.

### Known limits

- Inkling 2 Mini has no thinking control on Ollama 0.40.18. Each `reasoning_effort` value other than `none` gives HTTP 400 `does not support thinking`, and `none` has no effect (2026-11-28). The extension offers no thinking level for it there.
- Inkling 2 Mini has no thinking control on LM Studio 2.83.0. Each value from `none` to `xhigh` gets HTTP 200 with no effect, and `max` gets HTTP 400 (2026-11-28). The extension offers no thinking level for it there.
- The LM Studio draft file `mtp` stays visible until the user hides it (`/discover model mtp hidden on`). LM Studio reports it as a usual `llm` with the architecture of its main model (2026-11-28).
- LM Studio lists only its bundled embedding model for 1 to 5 s after a start (seen two times on 2026-11-28). A scan in that time keeps the cached models. A first add in that time registers no model.
- An Ollama model needs a vision projector (the mmproj file) in its import for image input. Without it, `/api/tags` lists no `vision`, and the extension registers no image input (2026-11-28).
- The Ollama OpenAI endpoint gets only `temperature`, `top_p`, `presence_penalty` and `frequency_penalty`. The native `/api/chat` is not used.
- Tested on pi 1.6.1 only.
- The headless `/discover source rescan <name>` of a member that does not run needs no `--yes`. The user types the verb for that one source, and the usage text and the command text say that the scan starts the engine. The TUI row needs two presses because one key press is easy to do by mistake.
- The live preflight (`tests/live/run.sh`) checks each source of the matrix and the desktop `/running`, also for a run of the oMLX rows only. An oMLX-only run thus needs the desktop sources in the config and llama.cpp as the only ready engine member.
- If a server really has no chat model any more, each rescan keeps the cache. To accept the new list, hide each cached chat model and rescan.
- Open points of the peer reviews of 2026-11-28 that are still true in the code:
  - `source add` with the name of an existing source and a new URL compares the scan with the cache of the old URL. If the new URL lists no visible model, the add is refused and the new URL is not saved. The warning does not say that the URL did not change.
  - The open of a source panel and the panel rescan show no warning for a scan with no visible model and no visible model in the cache. The add paths show the warning.
  - The headless `source rescan` prints two warnings for a kept cache: the reason, and `Scan failed; "<name>" re-registered from its cached catalogue.`
  - An LM Studio model with `allowed_options: ["on"]` only, and an Ollama model whose `capabilities` list has no `thinking`, get no thinking control. No probe covers an always-on model.
  - When the `/v1/models` reasoning flag and an engine report with no control disagree, the flag wins, and the model panel does not show the conflict.
  - An Ollama scan whose `/api/tags` call fails, with no cached catalogue, has no thinking report. The family profile then applies. For Inkling 2 Mini a level other than `off` then sends an effort that Ollama refuses with HTTP 400.
  - The Ollama Inkling fixture `tests/fixtures/engines/ollama-api-tags-inkling-reported.json` is built from the reported values, not from a raw capture.
  - No test covers the API-key check of the source panel with a kept cache. The headless path has the same logic and has a test.
  - The headless test of the kept cache runs the scan paths in one sequence. Thus `lastScanError` is already set before steps 2 to 6, and that check does not prove that each path set it.
  - The fake LM Studio of the e2e test lists only the embedding model also on `/api/v1/models` in the gap. Nobody saw the real `/api/v1/models` answer in that gap.
  - The comment of `judgeScan` in `model-plan.ts` says "about 2 s". The measured gap is 1 to 5 s.

## [0.11.0]

### Added

- Model families. A family file in `families/` holds the thinking controls, the sampling values and the fallback capabilities of one model family. Nine families are bundled: Qwen 3, Qwen 3.5 small, Qwen 3.5, Qwen 3.6, Qwen 3.8, Gemma 4, Inkling, Inkling 2 Small and Inkling 2 Mini. `docs/model-families.md` gives each value and its source.
- Server thinking profile. The extension reads the thinking controls that a model accepts from the server: oMLX `/v1/models/status` (`thinking_default`, `preserve_thinking_default`, `reasoning_efforts`) and the llama.cpp `/props` chat template. The family file is the fallback. The extension sends only the values that the model accepts.
- Level map. Each of the seven pi thinking levels maps to the nearest effort that the model accepts. A tie goes to the higher effort. A model with only the on/off switch offers the levels `off` and `high`.
- `/discover preset defaults <source> <modelId> [--yes]` and the row "Customize recommended presets". The action copies the recommended presets into the config and turns on the adaptive alias.
- `/discover families update` and the row "Update model family data". The extension also reads new family data in the background, at most one time each 24 hours. `PI_MODEL_DISCOVERY_NO_FAMILY_UPDATE=1` stops the automatic read. `PI_MODEL_DISCOVERY_FAMILIES_URL` sets a different base URL.
- Model settings `defaults on|off`, `family <family>|auto|none` and `hidden on|off`, as `/discover model` verbs and as rows of the model panel.
- The value `auto` for `/discover model <id> reasoning` and `/discover model <id> vision`. It deletes the stored value. The server value or the family value applies again.
- Hidden models. A model that is not a chat model (embedding, speech-to-text, text-to-speech, reranker, other) is not registered by default. `/discover model <id> hidden off` registers it.
- Three-state image input. The server value is yes, no or unknown. The model panel shows the value in use and its source.
- The debug switch `PI_MODEL_DISCOVERY_WIRE_LOG=<file>`. It appends one JSON line for each request, with no message text and no API key.
- `promptSnippet` on the `discover_models` tool. Each guideline names the tool.
- `/discover doctor` shows the family data in use, each rejected family file and each stored preset that is not valid.

### Changed

- The minimum pi version is 1.6.0. The extension uses `samplingParamsByThinkingLevel`, which pi merges into each request.
- One wire path. The base model, each fixed alias and each adaptive alias carry `samplingParamsByThinkingLevel`. One function (`buildLevelParams`) makes the request fields, so the three model types send the same fields for the same preset. The request hook does not change sampling or thinking fields.
- A base model with a thinking control sends the recommended thinking values and sampling values at each pi level, with no stored preset. Behaviour change: the base Qwen 3.8 model on oMLX now sends `reasoning_effort` and sampling values. In 0.10.0 it sent the on/off switch only. `/discover model <id> defaults off` gives the 0.10.0 behaviour.
- The value order of each model field is: your setting, then the server report, then the family file, then a fixed default.
- A server "no" for image input wins over the family value.
- The llama.cpp `/props` answer applies only to its model: the only model of the catalogue, or the model whose id is equal to `model_alias` or to the file name of `model_path`. A router answer applies to no model.
- The conventional routing ("Map presets by kind") follows the controls of the model. It needs exactly one preset for each kind that the level map of the model uses.
- A preset can use each effort that the model accepts: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.
- Changes of the stored format are additive. The new fields `family`, `familyDefaults` and `hidden` of a model override are optional.
- The packed file list (`files` in `package.json`) includes `families/`.

### Fixed

- A hidden preset became visible in `/model` after a save. `exposeAsModel: false` is now stored.
- `/discover preset set` saved a preset with no validation. It now refuses a preset that is not valid.
- A stored preset that was not valid was deleted on the next save. It now stays in the file, and `/discover doctor` lists it.
- The toggle "Show as fixed model in /model" of the preset editor had no effect.
- The "Adaptive routing" enabled toggle wrote the old state.
- "Clear overrides" did not save.
- The `/discover model` verbs printed nothing in print mode.

### Removed

- The developer-role override (`supportsDeveloperRole: false`). pi 1.6 sends the system role to compatible hosts.
- The `^qwen` name test for reasoning on oMLX. The server report and the family file replace it.
- `applyThinkingProfileRoute`. pi merges the per-level fields.

### Downgrade

- Version 0.10.0 accepts only the effort values `low`, `medium` and `xhigh`. It drops each stored preset that uses `none`, `minimal`, `high` or `max` on its next save. Make a copy of `model-discovery.json` before a downgrade.

## [0.10.0]

- Move the runtime code to `extensions/` and all tests to `tests/`. The pi entry is `./extensions/index.ts`.
- Import `SettingsPanel`, the panel frame, the report panel, `SecretField`, the tool cards, the formatters, `BACK_KEY` and `extensionVersion` from `@maheidem/pi-panel-kit`. The local copies are deleted.
- Build `CONFIG_PATH` (`extensions/config.ts`) from `getAgentDir()`. The file is still `<agent dir>/model-discovery.json` (normally `~/.pi/agent`). `STORAGE_PATH` is the same path. `/discover paths` prints it.
- Register `/discover` with `COMMAND_NAME` from `extensions/metadata.ts`.
- Run the tests with the shared `tests/run.mjs` runner of the kit (Node 22.18 or newer). The live-pi test moves to `npm run test:e2e`.
- Pin the dev host packages to pi 1.6.1. Set `engines.node` to `>=18`. Point `repository` at `Maheidem/model-discovery`.
- Delete `.npmignore`. `files` is the list of packed files.
