# AGENTS.md — @maheidem/model-discovery

This repo is the pi extension "Model Discovery". Its command is `/discover` (see `extensions/metadata.ts`). Its tool is `discover_models`.
It follows the pi extension standard of the `pi-extension-builder` skill.

**Homelab sync (2026-12-17):** After any change to `families/*.json` or provider quirks, check alignment with `~/Documents/dev/management/llm-self-hosting-management/` (`python3 ~/Documents/dev/management/llm-self-hosting-management/scripts/sync-model-discovery.py --check`) and update `docs/02-model-parameters-and-families.md` and `data/models.csv` when needed.

## Commands

```bash
npm run typecheck          # tsc, strict, noEmit
npm test                   # all tests/**/*.test.* files, no live pi
npm test -- "atomic"       # only tests whose name matches the pattern
npm run test:e2e           # tests/offline.e2e.ts: a real `pi` binary against fake local servers
npm run test:live          # tests/live/run.sh: the live matrix, a real `pi` TUI against the real servers
npm pack --dry-run         # show the packed file list
```

- There is no build step and no linter. pi loads the `.ts` files directly (`pi.extensions` in `package.json`). Imports use the `.ts` extension.
- `npm test` needs Node 22.18 or newer. `tests/run.mjs` is the shared runner of `@maheidem/pi-panel-kit/testing`. Keep that file identical in every pi extension repo.
- The runner starts each test file in its own `node --test` child with a temporary `HOME`. Do not run `node --test tests/<file>` directly. That run uses the real `HOME`, and `storage.ts` writes to `~/.pi/agent/model-discovery.json`.
- Each argument after `--` is a `--test-name-pattern` filter. The runner still starts every file. `PI_PANEL_KIT_TEST_TIMEOUT_MS` changes the timeout for each file.
- `prepack` runs `typecheck` and `test`.
- `npm run test:live` takes about 75 minutes and loads models on the real servers. Its 10 engine rows stop llama.cpp on `Desktop` for about 30 minutes, so get the OK of the owner first. `-- --list` prints the rows and the preflight result and runs nothing. `-- --only tag,tag` runs some rows. The skill `.claude/skills/live-matrix/SKILL.md` has the rules.
- To try a change in a real pi: `pi --no-extensions -e extensions/index.ts --list-models <provider>`.
- Schema-repair checks against a live server: `node --experimental-strip-types scripts/live-schema-repair-check.ts http://HOST` and `scripts/bisect-grammar.ts http://HOST MODEL FILTER`.

## Architecture

### Layers

| Layer | Files | Rule |
| --- | --- | --- |
| Pi adapter | `extensions/index.ts` | The only file that calls the `pi` API. It holds all panel flows, the command handler and the tool. |
| Application | `extensions/application.ts` | `createDiscoveryApplication(repository)`. All config mutations go through it. Tests give it an in-memory `DiscoveryRepository`. |
| Domain | `providers.ts`, `profiles.ts`, `families.ts`, `family-store.ts`, `model-plan.ts`, `profile-migration.ts`, `profile-rewrite.ts`, `schema-repair.ts`, `storage.ts`, `commands.ts` | Pure logic and file I/O. No `pi` API call. `config.ts` imports only `getAgentDir()`. |
| Screens | `extensions/ui/*.ts`, `ui-model.ts` | Pure builders. Input data in, `PanelSnapshot` out. `index.ts` gives the snapshot to `SettingsPanel` of `@maheidem/pi-panel-kit`. |

Tests import the domain, application and screen modules directly. Only `tests/index.test.ts` and `tests/offline.e2e.ts` load `index.ts`.

The three family modules have these roles:

- `families.ts` is pure logic. It validates a family file, matches a model to a family, finds the model kind, and makes the thinking profile, the level map and the bundled presets.
- `family-store.ts` does the file and network I/O of the family data: the bundled files, the cache file and the update from GitHub. No function in it throws.
- `model-plan.ts` is pure logic. `resolveModel` gives the effective settings of one model. `registerProvider` and the panels read the same result.

### Flow from a server to a pi model

1. `fetchModels` (`providers.ts`) reads `/v1/models`. `detectServerType` reads headers and model data. Two body values find an engine behind a proxy: `owned_by: "organization_owner"` is LM Studio and `owned_by: "library"` is Ollama.
2. `enrichModels` adds data from native endpoints (llama.cpp `/props` and router `/models`, Basalt `/props`, ready llama-swap `/upstream/<member>/*` gated by `/running`, oMLX `/v1/models/status`, Ollama `/api/tags`, `/api/ps` and `/api/show`, LM Studio `/api/v0/models` and `/api/v1/models`). It stores that data under the key `ENRICH_KEY` (`__md`) in each raw model. Its result is `ok`, `failed` or `none`, and `fetchModels` gives the result to the caller. A missing endpoint (HTTP 404) is `none`, not `failed`. The data now also has the thinking report (oMLX `thinking_default`, `preserve_thinking_default`, `reasoning_efforts`; Basalt `reasoning.supported_efforts` + `chat_template_caps.supports_preserve_reasoning`; Ollama `capabilities` and `thinking` of `/api/tags`; LM Studio `capabilities.reasoning` of an `/api/v1/models` entry that has a `capabilities` object; llama.cpp `chat_template`), the model type and the image input as yes or no. LM Studio `arch` `eagle3`, `gemma4-assistant` and `dflash` give the model type `helper`.
3. The llama.cpp `/props` answer goes to one model only: the only model of the catalogue, or the model whose id is equal to `model_alias` or to the file name of `model_path`. An answer with `role: "router"` goes to no model; instead, `enrichModels` probes `GET /models` (read-only) to list unloaded models and merge per-model `status` and `architecture`.
4. `recordSuccessfulScan` (`storage.ts`) saves the raw catalogue as the last known-good cache. `recordFailedScan` saves only the error. A failed scan never replaces the cache. A scan with ids but no visible model does not replace a cache with a visible model: `judgeScan` (`model-plan.ts`) gives `keep-cache`, `registerProvider` throws `IncompleteScanError`, and each scan path records the reason with `recordFailedScan` and registers the cache (LM Studio behind llama-swap, seen 2026-11-28). When the enrichment result is `failed`, each model with the same id keeps the `__md` data of the earlier scan (`restoreEnrichment`). `fetchModels` does the same copy before the registration, when the caller gives it the cached catalogue (`previous`).
5. `extractModelConfig` (`providers.ts`) makes one `ModelConfig` from each raw model. `vision`, `modelType` and `thinking` are `null` when the server says nothing. For Ollama and LM Studio, `contextWindow` is the context of the load and `maxContextWindow` is the limit of the model. The maximum is never the registered window. A model that is not loaded keeps the value of its last load, else it gets the value of another loaded model (not more than its own maximum), else `contextWindow` is `null` (`contextWindowFrom` names the case). `contextLimitWarning` (`model-plan.ts`) makes the one line for `/discover doctor` and the model panel.
6. `registerProvider` (`index.ts`) calls `resolveModel` (`model-plan.ts`) for each model. `resolveModel` decides each field. The order is: user setting, then server report, then family file, then fixed default (`128000` context, `16384` max tokens). The source default comes before the family for the context window. Max tokens has no family value.
7. `registerProvider` skips a hidden model. A model that is not a chat model is hidden by default. A source with no registered model is unregistered.
8. A base model with a thinking control gets `thinkingLevelMap` and `samplingParamsByThinkingLevel` (`resolved.baseLevelParams`). With the recommended defaults on, each level has the thinking values and the sampling of its bundled preset. With the defaults off, each level has the on/off switch only.
   An Ollama or LM Studio report with no thinking capability gives the profile with no control (`hasThinkingControl` false, `ENGINES_WITH_CAPABILITY_LIST` in `model-plan.ts`). The family is not used for thinking. Such a model gets `reasoning: false` from the server, no `thinkingLevelMap`, and the family sampling of the preset `default` at each level. pi then offers `off` only, and no request has a thinking field.
9. `expandModelProfiles` (`profiles.ts`) adds one fixed alias `<model>@<slug>` for each visible preset. `expandAdaptiveProfileRouters` adds one adaptive alias for each enabled routing map. The fixed fields of a fixed alias are in `samplingParams`. A sampling-only alias and an adaptive alias carry `samplingParamsByThinkingLevel`.
10. `buildLevelParams` (`profiles.ts`) makes the request fields for all three model types. It sends only the thinking values that the model accepts. The server entry in `families/index.json` selects the transport: `chat_template_kwargs`, or a top-level `reasoning_effort` (Ollama, LM Studio). On the top-level transport, off is `none` and on with no effort is `medium`. `TOP_LEVEL_EFFORTS` (`profiles.ts`) has the values that each engine accepts: Ollama `none` to `high`, LM Studio `none` to `xhigh` (tested 2026-11-27). A higher effort becomes the highest accepted value. The server type goes to `buildLevelParams` in `LevelParamOptions.serverType`. For Ollama, `buildProfileSamplingParams` sends no `top_k`, no `min_p` and no repetition penalty.
11. `pi.registerProvider` gets the full list. `compat` is attached to each model, because pi does not merge provider-level `compat` into models. A model whose thinking values come from this extension gets `extensionThinkingCompat`, so pi adds no thinking field of its own.

pi merges `samplingParamsByThinkingLevel` into each request (pi 1.6.0 and later). The type `ProviderChatModelConfig` of pi does not have this field.

At startup, all saved sources are scanned at the same time. A source that fails is registered from its cached catalogue.

### No engine start by a background scan

A llama-swap server gives each engine at `/upstream/<member>`. A request to that path starts the member and stops the member that runs.

- `upstreamMember(baseUrl)` finds the member of a source. `fetchRunningMembers(origin)` reads `GET {origin}/running` and gives one of three results: `llama-swap` (with the ready members), `not-llama-swap` (HTTP 404, or HTTP 200 with a different body) or `unknown` (a timeout, a network error, any other status).
- `backgroundScanBlock(baseUrl)` (`providers.ts`) decides. The rule fails closed: a background scan of a member runs only when `/running` lists the member as ready. A `not-llama-swap` answer for a member URL gives `engine-state-unknown`. In each other case the result is `engine-not-running` or `engine-state-unknown`, and the member gets no request.
- `registerProvider` (`index.ts`) makes this check itself when it gets no catalogue and the scan is not explicit. It then throws `SkippedScanError`. Thus no caller can skip the check (the startup scan, `rescan-all`, a rename, a defaults change, a cleared key).
- The caller registers the source from its cached catalogue, and `recordSkippedScan` stores `lastScanSkipped`. This is a state (`standby` or `unknown` in `ui-model.ts`), not an error. The open of a source panel calls `backgroundScanBlock` before its scan.
- An explicit action of the user on one source scans always: `source add`, `source rescan <name>` and an API-key check. These scans use `explicitScan` (`index.ts`) with a 30 s timeout for each request. The panel text and the command text say that the scan starts the engine.
- In the TUI, the row "Re-scan source" of a member needs two presses when the panel state is `engineNotRunning` or `engineStateUnknown` (`rescanNeedsConfirm` in `ui/endpoint-panel.ts`). It uses the `armed` set of the destructive rows and sends no request for the decision. A member whose engine runs, and a usual source, scan on the first press. The headless verb `source rescan` has no `--yes`: the user types the verb for the one source, and the usage text and the command text say that it starts the engine.
- The `discover_models` tool is a call of the model, not of the user. For a member URL it calls `backgroundScanBlock` first. A block gives a text with no scan.
- `source add` with no name uses `newSourceName` (`index.ts`): the generated name has the member (`local-<host>[-<port>]-<member>`), and a name that a source of another URL uses gets `-2`, `-3`.
- Outside the TUI, `runLoader` runs the work directly. Thus `source rescan` and `rescan-all` work in print mode. The start also calls `refreshFamilies()` in the background and does not wait for it.

### Request-time hook

`before_provider_request` does two things only:

- For a provider in the set `schemaRepairProviders`, it repairs tool schemas for the llama.cpp grammar converter (`repairRequestToolSchemas`). A payload with no change keeps its object identity. Cloud payloads are not touched.
- It calls `logWireRequest`. When `PI_MODEL_DISCOVERY_WIRE_LOG=<file>` is set, that function appends one JSON line for each request. The line has no message text and no API key.

The hook does not change sampling fields or thinking fields.

`index.ts` keeps three in-memory label maps, keyed by `<provider>/<modelId>`: `thinkingRoutes`, `fixedProfileLabels` and `baseDefaultLabels`. They hold only the text for the footer status (`updateThinkingProfileStatus`): `preset: <slug>`, `fixed preset: <slug>` or `defaults: <family> · <preset>`. `registerProvider` rebuilds the entries of a provider each time.

A rename or a remove of a source must call `pi.unregisterProvider` with the old name.

### Command, panel and tool parity

- `parseDiscoverArgs` (`commands.ts`) changes the `/discover` argument string into a `DiscoveryIntent`. The command handler in `index.ts` runs the intent in TUI mode (panels) or in headless mode (text).
- `tests/fixtures/discover-actions.ts` is the one inventory that joins each panel row key, its `/discover` verb and its `DiscoveryApplication` method. `tests/ui-parity.test.ts` fails when one of the three is missing. Add a new action to all three and to the fixture.
- A secret comes only from the masked field or from `--key-from-env`. It is never an inline command argument. Use `redactSecret` on text that can contain a key.
- A destructive row needs two presses in the TUI and `--yes` in headless mode.
- All panels use a fixed frame of 23 rows (`*_PANEL_ROWS`).

### Stored data

`model-discovery.json` is a JSON array of `DiscoveredProvider` (`storage.ts`). `modelOverrides`, `modelProfiles` and `modelProfileRouting` are keyed by the base model id. `modelProfileFamily` is the provenance stamp: the family id the stored presets and routing of a model were built for. Writes are atomic with mode `0600`. A corrupt file is renamed to `model-discovery.json.corrupt-<timestamp>` and the load returns an empty list.

A stored preset that fails validation stays in the file. It is not registered, and `/discover doctor` lists it.

**Stored preset auto-rewrite** (`profile-rewrite.ts` + `persistProfileRewrites` in `storage.ts`): at every `registerProvider`, a model with stored data is checked two ways. (1) The family the model resolves to now differs from its `modelProfileFamily` stamp (a rescan or a hard family setting changed it) → full rewrite from the current family defaults. (2) A stored preset sends a thinking value the current controls reject (invalid `reasoning_effort`, `enable_thinking` without a toggle, …) → the same rewrite, from any cause (an alias swap, a changed server report). Legacy data without a stamp is validated but not rewritten; a valid stamp gets written at the next registration. The rewrite replaces the presets with the bundled ones, drops the presets the controls reject (custom slug or not), keeps custom valid presets with their sampling, and rebuilds the routing on the bundled level map (a custom `aliasSlug` is kept). Without family defaults (no family, or the defaults are off) the rewrite only drops the invalid presets and removes a routing that names a dropped slug. The in-memory set updates before the expansion, so the same registration uses the new set; the file write reloads the config first (the startup scans run at the same time).

The family cache file is `model-discovery-families.json` in the same directory (`FAMILIES_CACHE_PATH` in `family-store.ts`). The cache is used only when it is valid and its `revision` is higher than the bundled `revision`.

## Rules for a change

- Keep `extensions/index.ts` as the pi entry. Put new behaviour in `extensions/application.ts` and the domain modules (`providers.ts`, `profiles.ts`, `families.ts`, `family-store.ts`, `model-plan.ts`, `storage.ts`, `schema-repair.ts`).
- Import UI parts from `@maheidem/pi-panel-kit`. Do not copy kit files into `extensions/ui/` or `extensions/lib/`. The screens in `extensions/ui/` (`home.ts`, `endpoint-panel.ts`, `add-panel.ts`, `advanced-panel.ts`) are domain screens and stay here.
- Get the config path from `getAgentDir()`. Export it as `CONFIG_PATH` from `extensions/config.ts`. `STORAGE_PATH` in `storage.ts` is the same path.
- Make only additive changes to the stored data format: add optional fields. Never rename or remove a field. Never change the file name `model-discovery.json`.
- Change a family value in `families/*.json`, and increase `revision` in `families/index.json`. `npm test` validates each family file. `docs/model-families.md` has the steps and the source of each value.
- A push of family data to `main` reaches every install in 24 hours or less. Run `npm test` before the push.
- A new control type in a family file needs a release. The validator of an older version refuses a file with an unknown key.
- Put all tests in `tests/`. `npm test` runs `tests/run.mjs` and never starts a live pi. The live-pi test is `tests/offline.e2e.ts` (`npm run test:e2e`). The live matrix is `tests/live/` (`npm run test:live`).
- `package.json` `files` is the list of packed files. It includes `families/`. There is no `.npmignore`.
- Keep `.planning/` out of git.

## Release steps

1. Run `npm run typecheck` and `npm test`.
2. Run `npm version <minor|patch> --no-git-tag-version` and add a `## [x.y.z]` section to `CHANGELOG.md`.
3. Commit, then tag `vX.Y.Z`.
4. The owner pushes and runs `npm publish` with the OTP.
5. The owner runs `pi install npm:@maheidem/model-discovery@<x.y.z>` and checks the version of the store copy.

## Notes moved from the management workspace

Moved from the pi-coder-management workspace on 2026-11-26. Since 0.10.0 the runtime modules are in `extensions/` (for example `storage.ts` is `extensions/storage.ts`).

- `model-discovery` is published to npm as `@maheidem/model-discovery` and installed from the agent-global store (npm-first since 2026-09-10).
  - **oMLX API keys (since 2026-10-25 ~07:25, arrived with an oMLX update):** both oMLX servers — `local-mac` (`localhost:8123`) and `mac-m3` (`192.168.31.152:8123` in the config on 2026-11-28) — now 401 every endpoint without a key, incl. `/v1/models`, `/v1/models/status`, `/api/status` (`Authorization: Bearer <key>`; `x-api-key` also works except on `/admin/*`). The key lives ONLY in `~/.pi/agent/model-discovery.json` (provider `apiKey`, file 0600) — never paste it into docs, specs, or logs. `Desktop` (`192.168.31.222`: llama-swap on :80, llama.cpp router on :8081, the other engines at `/upstream/ollama` and `/upstream/lmstudio`) has no auth. A provider without a key registers `apiKey: "local"`, which oMLX logs as `Rejected API key`.
  - **Reading oMLX logs:** oMLX 0.8.4 at log level `info` writes one `Chat completion: model=…` line for each successful chat request in `~/.omlx/logs/server.log` (seen 2026-11-27). The other endpoints (for example `/v1/models`) are silent on success and log only FAILED auth (`GET /v1/models → 401: API key required` / `Rejected API key (fp=…)`). Thus "no keyed requests in the log" proves nothing for those endpoints. `mac-m3` also has TRACE lines in `~/.omlx/logs/server.log` and a uvicorn access log with client IPs in `~/.omlx/logs/launchd-stdout.log` (SSH works to `mac-m3` and `Desktop`); llama-swap exposes `GET http://192.168.31.222/logs` (client IP + user agent per request). The keyless `GET /v1/models` every 2 minutes on `mac-m3` is another client's health check, not model-discovery.
  - **Never delete and re-add providers to "retry" auth** — it wipes hand-built `modelProfiles`/`modelProfileRouting`/`modelOverrides`. On 2026-10-25 all three were deleted this way and restored from an Oct-11 config dump found in a session JSONL; Desktop's `qwen3.8-27b@adaptive` profile set was lost and recreated by copying local-mac's `Qwen3.8-27B` set. Set a key from the source screen's API-key row instead. Backups: `~/.pi/agent/model-discovery.json.bak-*`.
  - **Add-flow gate:** Register refuses until the fallback context/max-tokens rows are set whenever ANY model lacks reported values — local oMLX `MarkItDown` reports none; Desktop via llama-swap `:80` reports none at all (`:8081` direct reports them through `/props`).
  - **Scripted config surgery:** import the source tree's `extensions/storage.ts`/`extensions/providers.ts`/`extensions/profiles.ts` with `node --experimental-strip-types` (keep source == store version) and use `fetchModels`, `recordSuccessfulScan`, `saveModelProfile`/`saveModelProfileRouting`, `saveProviders`; dry-run the registered alias ids with `expandModelProfiles` + `expandAdaptiveProfileRouters` before asking the user to `/reload`. End-to-end check per provider: `pi -p --no-session --model <provider>/<model> "<prompt>"`, then confirm the hit in that server's log.

## Engine tests

- `tests/fixtures/engines/` has trimmed copies of the real answers of Ollama, LM Studio and llama-swap (2026-11-27 and 2026-11-28). `ollama-api-tags-inkling-reported.json` is built from the reported values, not from a raw capture. `tests/engines.test.ts` and `tests/offline.e2e.ts` use them with fake servers.
- Do not send a request to `/upstream/ollama` or `/upstream/lmstudio` of `Desktop` for a test. Each request there stops llama.cpp. Get the OK of the owner first.

## Live test

- One command runs the live matrix: `npm run test:live` (`tests/live/run.sh`). The rows are in `tests/live/matrix.json`.
- The matrix has 17 rows: 7 oMLX rows (`local-mac`, `mac-m3`), 5 Ollama rows (`desktop-ollama`) and 5 LM Studio rows (`desktop-lmstudio`). A full run takes about 75 minutes: about 40 minutes for the oMLX rows and about 30 to 35 minutes for the engine rows.
- The engine rows run on `Desktop` (`192.168.31.222`, llama-swap on port 80). Each request to `/upstream/<member>` starts that engine and stops llama.cpp. Get the OK of the owner before a run with an engine row. `npm run test:live -- --list` reads only `GET /running` and is always safe.
- The preflight fails unless, of the engine members, only `llamacpp` is ready. The harness starts each engine one time, runs its rows, and at the end sends one chat to the source `Desktop`. Then `/running` must show `llamacpp` as the only ready engine member. The cleanup does the same after a failure or Ctrl-C.
- The harness gives pi a temporary agent folder (`PI_CODING_AGENT_DIR=<run>/agent`) with a copy of the config. It never writes `~/.pi/agent`. It compares the SHA-256 of the real config and the real pi settings before and after the run.
- pi starts with `--no-extensions -e extensions/index.ts`. Only this extension is loaded.
- The output is in `.live-matrix/<date-time>/` (not in git): `evidence.html`, `result.json`, `run.log`. The exit code is 0 only when each check passes.
- `tests/live/expected.mjs` computes the expected values of a row from the family files and the server report, with the code of the extension. A logic error of the level map shows in `npm test`, not in the live matrix.
- Do not navigate panels in the real pi with keys that you did not check.
- On 2026-11-27 a script sent Down and Enter with no check of the cursor row. It changed stored model settings. The config was restored from a backup.
- Use typed `/discover` verbs for a live test.
- If a panel is necessary, read the cursor row before each key (`open_model` and `goto_row` in `tests/live/lib.sh`).
- Set `PI_MODEL_DISCOVERY_WIRE_LOG=<file>` to see the request fields that the extension controls.

## Reference

- README.md: user documentation, value order of each model field, thinking profile, level map, preset and routing semantics, schema-repair details.
- `docs/model-families.md`: the values of each bundled family, the source of each value, the level map and the steps to change a value.
- `docs/providers/*.md`: research from 2026-08-28 on the API and the reported metadata of each server type. `ollama.md` and `lm-studio.md` have the answers of live servers of 2026-11-27 and 2026-11-28.
- `.planning/`: local design notes, not in git.
