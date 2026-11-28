---
name: live-matrix
description: Run the live test matrix of model-discovery in the real pi TUI (tmux) against the real servers, and build the evidence page. Use it before a release that changes thinking controls, presets, routing, model families or image input.
---

# Live test matrix

One command runs all rows, validates them and builds the evidence page. The harness is in `tests/live/`.

```bash
npm run test:live                                  # all 17 rows, about 75 minutes (about 40 minutes for the 7 oMLX rows; the 10 desktop engine rows add about 30 to 35 minutes)
npm run test:live -- --only gemma-local,flash-m3   # some rows; the other cases run too
npm run test:live -- --list                        # print the rows and the preflight result, run nothing
```

- Exit code 0: each check passes. Exit code 1: a check fails, a check has no data, or a row did not run.
- Output folder: `.live-matrix/<date-time>/` (not in git). It holds `evidence.html`, `result.json`, `run.log`, `run.json` and `ev/`.
- The last line shows the totals and the full path of `evidence.html`.

## What the terminal shows

- On a terminal, one status line shows the progress: `[row 1/17] <tag> <source>/<model> [####----] case 3/7 tool call  1m12s`. The line changes in place one time each second. The bar shows the complete cases of all rows.
- When a row ends, one line stays on the screen: `[row 1/17] <tag>  ✓ panel  ✓ auto  ✓ customize  ✓ edit  ✓ fixed  ✓ image  ✓ tool  2m49s`. A `✗` shows a case that did not pass.
- After that line, one indented line shows each check that failed or has no data, with the expected value and the actual value. A value longer than 160 characters is cut. The page shows the full value.
- The other cases get one line at the end: `[other cases]  ✓ list  ✓ listonly  ✓ hidden  ✓ realconfig  ✓ families  ✓ noswap  ✓ context  ✓ enginehidden  ✓ swapback`.
- Not on a terminal (a pipe, CI): no status line and no escape code. One plain line shows each case start: `[row 1/17] <tag> <source>/<model> case 3/7 tool call`. The row lines are the same.
- To see the live pi session, run `tmux attach -r -t md-live` in a second terminal. The name is the same for the full run. The view is a copy of the screen, one second late. No key reaches pi. Press `Ctrl-b d` to leave it.
- To get the verdict of one row from a run folder: `python3 tests/live/build_evidence.py --row <tag> .live-matrix/<date-time>` (`--row other` for the other cases). It prints one JSON line and writes no file.
- First run: 2026-11-27, release 0.11.0, with hand-run scripts. The harness replaced them on the same day.
- First run of the 10 engine rows: 2026-11-28, release 0.12.0. Result: exit code 0, 79 of 79 cases, 479 of 479 checks. The engine part took 30 minutes (10:25 to 10:55).

## Before a run: tell the owner

- The rows of `desktop-ollama` and `desktop-lmstudio` stop llama.cpp on the desktop for about 30 minutes. llama.cpp is the daily engine of the owner.
- Send the owner a message and get an OK before each live run that has such a row. `--only` with oMLX rows only starts no engine.
- `npm run test:live -- --list` is always safe. It reads only `/running`.

## Hard rules

- pi runs with a temporary agent folder (`<run>/agent`, `PI_CODING_AGENT_DIR`). The harness never writes `~/.pi/agent`. Do not change that.
- pi starts with `--no-extensions -e <repo>/extensions/index.ts`. Only this extension is loaded.
- Do not send a key to a panel unless the cursor row is checked. Use `open_model` and `goto_row` of `lib.sh`. On 2026-11-27 an unchecked Down/Enter loop changed stored model settings.
- Do not delete and add a source again. Change the config copy only through `/discover` verbs or checked panel rows.
- A source with `oneModelAtATime` (`mac-m3`): one model loaded at a time. `omlx.mjs unload` refuses when the server has active or waiting requests. The harness loads the first models again at the end.
- A source with `listOnly` (`Desktop`): `--list-models` only. No row runs there. The one request to it is the swap-back chat.
- A source with `swapMember` (`desktop-ollama`, `desktop-lmstudio`) is one llama-swap member. Each request to `<origin>/upstream/<member>/...` starts that engine and stops the other members, also a GET of a model list. Do not send such a request by hand or in a loop.
- `GET <origin>/running` has no side effect. Read it first: `node tests/live/engine.mjs ~/.pi/agent/model-discovery.json Desktop running`.
- The preflight reads only `/running`. It fails unless, of the engine members, only `llamacpp` is ready. Do not change the preflight to start an engine.
- The engine members are the `swapBack` member and each `swapMember` of the matrix (`llamacpp`, `ollama`, `lmstudio`). llama-swap also runs other members (seen on 2026-11-28: `embed-gemma2`, `stt-qwen3-asr`). They are not part of this test, and they can start or stop during a run. Each `/running` check filters the answer to the engine members first. The evidence files keep the raw answers, and the page names the members that a check ignores. Do not compare a full `/running` answer.
- The run always ends with llama.cpp loaded: one plain chat to the `swapBack` source, then `/running` must show `llamacpp` as the only ready engine member. The cleanup does the same after a failure or Ctrl-C. `kill -9` skips the cleanup: then send the chat by hand.
- The harness reads the desktop logs through SSH (`desktop`) with read-only commands. Each SSH call has a `timeout`.
- Never print an API key. `expected.mjs` and `omlx.mjs` read the key from the config copy and do not print it.
- Do not start two runs at the same time. The lock file `.live-matrix/lock` prevents it.
- The temporary agent folder holds API keys. The cleanup deletes it. Do not copy it.

## Known facts

- oMLX 0.8.4 at log level `info` writes one `Chat completion: model=…` line for each chat request. It does not log `chat_template_kwargs`. The wire log of pi is the source for those values.
- The tool-call check of the evidence page ignores the letter case of PINEAPPLE-7781. Gemma 4 E4B on LM Studio answered "Pineapple-7781 is the first line."; the case proves the tool round trip, not the spelling (owner decision, 2026-11-28).
- The footer of pi hides the thinking level when the terminal is narrow. The sessions use 200 columns.
- The footer of pi with no other extension ends with `<model> • thinking off` or `<model> • <level>`. `level` of `lib.sh` reads that text.
- The first Enter after a typed slash command can accept a completion. `cmd` sends a second Enter when the text is still in the editor.
- A switch-only model offers `off` and `high`. pi changes any other level to `high`.
- `md-live` is a tmux session that draws the screen of the newest pi session one time each second (`live_view` of `lib.sh`; `<run>/live-target` holds the session name). It reads the screen with `capture-pane`. It is not a client of the pi session.
- Do not attach a tmux client to a pi session of a run. On 2026-11-27 an attached read-only client changed the pi window from 46 to 45 rows. A session group or a linked window is not possible: `kill-session` then leaves the window, and pi stays alive.
- The case number of the status line is the number of marker lines in `ev/<tag>.log`. `build_evidence.py` splits the log at each `## <n>` line. Case 2 has a `#> 2` line, because its lines must stay in section 1.
- Gemma 4 E4B reads the test word wrong when a long text is before the image. On 2026-11-27 the run folder was inside the repo, so pi added `AGENTS.md` (about 10k tokens) to each prompt, and the answer was `ZEBRAFRA42` in 4 of 4 tries. The harness starts pi with `--no-context-files`, and `word.png` has spaced letters (`Z E B R A 4 2`); that image gave `ZEBRA42` in 8 of 8 tries.
- The compare of the image word ignores the letter case. On 2026-11-28 `gemma-4-e4b-it@q4_k_xl` on LM Studio answered `Zebra42` in 2 of 2 tries. The request had the image, and LM Studio logged no error. The answer shows that the model read the picture.
- The source panel shows one model on each page. The last page has no `next page` row. After Enter on `next page`, the cursor of the last page is on `Re-scan source`. `open_model` then sends one Up when the model is on that page. On 2026-11-28 `open_model` had no rule for this state, and the last model of `desktop-ollama` (`qwen3.8-27b:latest`) got no panel case and no fixed alias.
- When the switch "Show as fixed model" is not in the config copy, the fixed alias session does not start, and the case shows "not run". pi 1.6.1 sends a model name that it does not know as a custom model id. On 2026-11-28 Ollama answered 2 such requests with HTTP 400 `invalid model name`.
- The check of the server error lines is in the case "Automatic defaults", but it reads the full time window of the row. Find the case of an error line by its time: compare it with the `time` of the wire lines.
- A model with tools tries to read the picture with scripts when it gets no image (vision off, or an engine with no image input). On 2026-11-28 `qwen3.8-27b` on LM Studio wrote Python scripts for 5 minutes, and `qwen3.8-27b:latest` on Ollama found the word with `tesseract`. The rows of the desktop engines and `gemma-m3` have `"imageFlags": "--no-tools"`. No check of the image case reads a tool.
- The image step runs one more time when the answer has no `ZEBRA42`. The first answer goes to `ev-first-try/` and the page shows it. The server can answer the second try from its prompt cache, so the second answer is frequently the same.
- A wrong image word can come from sampling. On 2026-11-28, in the full run `20261128-112512`, `Qwen3.6-35B-A3B-oQ4e-mtp` on `local-mac` (oMLX) answered `ZERORA42` on the first try and on the retry. The request had the image (`imageCount` 1) and vision was on. The answer was complete (4 tokens, `finish_reason` stop). oMLX logged no error. The retry came from the prefix cache of oMLX with the image included (log: `cached=2769 suffix=7`), so the two tries are one sample. Three runs of the same row directly after that (`20261128-123144`, `123502`, `123819`) used the same prompt (input 656, `cacheRead` 2120) and answered `ZEBRA42`. The wrong word is a rare sampling result at temperature 0.7 (1 of 4 samples). It is not a defect of the harness or of the extension. The same row passed the image case on Ollama and on LM Studio in the same run. The check stays: a wrong word fails the run. Run the matrix again. Do not add retries.
- A start of the real pi during a run fails the check "Real config: no change". On 2026-11-28, in the full run `20261128-124345`, all 17 rows passed, but the hash of the real `model-discovery.json` changed (before `29668ce5a1f7`, after `333d92cadeab`). At 13:44:54 another Claude session ran `pi -p --no-session` with no `PI_CODING_AGENT_DIR`. That pi start scanned all sources. It wrote `lastScanned` and the cached models of 4 sources in a 30 ms window. The harness wrote nothing: each pi start and each node helper of `tests/live` uses the run folder. The check is correct and stays. Before a full run, tell the other sessions on this Mac not to start the real pi until the run ends. After such a failure, find the writer (the `lastScanned` times in the file, the transcripts of other sessions, the nginx log of the desktop). Then run the matrix again.
- An oMLX app update during a run stops the server. On 2026-11-28 at 14:16:16, in the run `20261128-140218`, the oMLX app of `local-mac` quit for its in-app update (0.8.4 to 0.8.5.dev1) and did not start again. Row 4 failed with `connect ECONNREFUSED` and row 5 was not run. It was not a crash and not a memory kill (`exit(0)`, voluntary). Before a full run: install a pending oMLX update, start oMLX again, and check that `/v1/models/status` gives HTTP 200. Do not use the oMLX menu during a run. The harness treats a refused connection as a failure; that stays.
- pi downloads `fd` and `rg` into a new agent folder at start. A slow download made `/discover source open` fail with `Unknown source`. `run.sh` copies the two tools from the real agent folder.
- An easy prompt gives no thinking on Gemma 4. The level prompt asks for the n-th prime function.
- The oMLX load state uses server ids. `omlx.mjs` changes them to the ids that pi shows (the alias).
- The expected values come from the code of the extension (`expected.mjs` calls `fetchModels`, `extractModelConfig` and `resolveModel` with the bundled family files). A logic error of the level map shows in `npm test`, not here.
- These checks do not use the code of the extension: reasoning absent at `off` and present at the other levels, the image word, the tool call line, no error text in the server log or on the screen, adaptive wire lines equal base wire lines.
- A full run evicts models on `local-mac` (seen on 2026-11-27 with `Inkling-2-Mini`).
- The screen error check (`screen_errors` of `build_evidence.py`) ignores a line that is in a tool result of the session file. pi writes a request error as an assistant message with `stopReason: "error"` (screen line `Error: 400: ...`), never as a tool result. On 2026-11-28 `qwen35-local` ran its own script with `python prime_nth.py abc` at level off. The script printed `Error: invalid literal for int() with base 10: 'abc'`, and the old check failed. The wire lines and the oMLX log had no error. A model can call tools for the level prompt in one run and not in the next.

## Known facts: the desktop engines (probes of 2026-11-27 and 2026-11-28, engine rows passed on 2026-11-28)

- The desktop (`192.168.31.222`) runs llama-swap on port 80. Members: `llamacpp` (the default, source `Desktop`), `ollama`, `lmstudio`. Trimmed copies of the raw answers are in `tests/fixtures/engines/`.
- A cold engine start took 3.5 to 14 seconds for the first chat. `engine.mjs start` waits up to 120 seconds.
- llama-swap shows a member as `ready` when its health check answers HTTP 200. For `lmstudio` the check is `GET /v1/models`, and an answer with a short list is also 200. On 2026-11-28 at 09:10:02 LM Studio started and, for about 2 seconds, `/v1/models` listed only `text-embedding-nomic-embed-text-v1.5` (nginx: 200, 167 bytes). The full list (43 ids) came at 09:10:04. New files in the store (`Inkling-2-Mini`, 17.6 GB) were the difference from the start at 07:59:23, which listed all models at once. pi scanned in that window, all ids were hidden, the source was not registered, and both LM Studio rows were "not run".
- Thus `engine.mjs start <model id ...>` also waits, up to 60 seconds, until `GET <base>/v1/models` lists each row model of the source. `run.sh` gives it the row models. The run log shows the two wait times: `ready after <n> s, model list after <n> s more`. If a row model is not in the list after 60 seconds, the line names it and only its row is "not run". An empty list after 60 seconds fails the start.
- Row order: first all rows with no member, then the hidden model row and the family update, then the rows of each member. Thus each engine starts one time, and llama.cpp is down only for the member rows.
- The matrix has 17 rows: 7 rows with no member, 5 Ollama rows, 5 LM Studio rows. The member order follows `sources` (`ollama`, then `lmstudio`). Inside one member the rows keep the matrix order: small models first (`gemma`, `qwen35`, `inkling`, `qwen38`, `qwen36`). `run.sh` filters the rows of a member with `jq select`, which keeps the matrix order. `--list` shows `ollama, lmstudio` as the run order.
- Run time: an engine row takes about 3 minutes. On 2026-11-28 the rows took 2m40s to 3m14s, and `inkling-ollama` and `inkling-lmstudio` took 3m30s and 3m26s. The Inkling row on oMLX took 5.5 minutes. The 10 engine rows take about 30 to 35 minutes, plus the engine starts and the swap back. Each engine start took less than 4 s on 2026-11-28.
- `inkling-lmstudio` uses the LM Studio key `ggml-org/inkling-2-mini` (probe of 2026-11-28, 09:33). The key has a slash. pi keeps the full key as the model id. `open_model` quotes the id with `rx_quote` before it uses it in a regex.
- The LM Studio list also has `inkling-2-mini-dflash2` and `unsloth/inkling-2-mini`. Both are draft files (`arch: "dflash"`, not in `/api/v1/models`). The extension hides them. `notChatIds` names them.
- `inkling-ollama` uses the id `inkling-2-mini:latest`. The owner imported it on 2026-11-28 with its projector (Ollama 0.40.18).
- Inkling 2 Mini has no thinking control on both engines. The rows have the matrix fact `"thinkingControl": false`; the default of a row is true. Facts of 2026-11-28:
  - Ollama: `capabilities` has no `thinking`. Each effort except `none` gets HTTP 400 `does not support thinking`. `none` has no effect.
  - LM Studio: `/api/v1` `capabilities` has no `reasoning` key. `none` to `xhigh` get HTTP 200 with the same reasoning text. `max` gets HTTP 400.
  - The model always returns reasoning text on both engines. The Ollama chat template uses the effort 0.9 when it gets no effort (read in the template text; not probed on LM Studio). Thus its thinking characters at `off` are information only.
- A model with no thinking control: pi offers `off` only and shows no level text in the footer (`level` of `lib.sh` gives an empty text). For a row with `"thinkingControl": false`, `build_evidence.py` reads the empty level as `off`, and the screen name is `auto-off`. For any other row an empty level stays empty, and the level checks fail.
- The checks of a row with `"thinkingControl": false` come from the matrix fact and the family files, not from the code of the extension: the expected `thinkingControl` agrees with the fact, pi offers `off` only, the panel line is `thinking: none · from server`, no wire line has `reasoning_effort` or `chat_template_kwargs` (at least one line), and the sampling of each base wire line is the value of the family file that matches the id (`families/*.json`, read by `build_evidence.py`).
- At pi start, the extension does not scan a member source when `/running` does not show its member. It registers the source from its cache. Thus the preflight needs each source of the matrix in the real config with a cached catalogue.
- Model ids. Ollama `/v1/models` gives `qwen3.8-27b:latest` and `gemma4-e4b:latest` (with the tag). LM Studio gives `qwen3.8-27b` and `gemma-4-e4b-it@q4_k_xl`.
- Thinking is a top-level `reasoning_effort`. Ollama accepts `none, minimal, low, medium, high` and answers HTTP 500 to `xhigh` and `max`. LM Studio accepts those and `xhigh`, and answers HTTP 400 to `max`. The matrix holds these values as `effortValues`.
- Ollama returns reasoning in the field `reasoning`. LM Studio returns it in `reasoning_content`.
- Gemma 4 gave no reasoning for an easy prompt on Ollama. The level prompt (the n-th prime function) is the hard prompt. Do not change it to an easy one.
- Ollama: `top_k`, `min_p` and the repetition penalty are not sent. The matrix holds the fields that must be absent as `absentFields`.
- Image input. On 2026-11-28 the owner imported the 5 Ollama row models again with their projector (a Modelfile with two `FROM` lines: the GGUF, then the mmproj file). `/api/tags` then lists `vision` for them, and an image request gave the word for each. The Ollama rows have no `"image": "not-offered"` now: the image case checks the answer. `qwen3.5-9b` read `ZEERA42` one time and `ZEBRA42` on the retry; the second image run of the harness covers this variance. LM Studio `qwen3.8-27b` and `ggml-org/inkling-2-mini` read the test image correctly.
- LM Studio `qwen3.5-9b-mtp@q6_k` and `qwen3.6-35b-a3b-mtp` with thinking on and `max_tokens: 600`: the reasoning used all tokens and the content was empty (probe of 2026-11-28). The harness starts the image step at level `off` (`reasoning_effort: "none"`, no reasoning), and the extension registers 16384 max tokens.
- Context window. The registered window is the loaded value: Ollama `/api/ps` `context_length`, LM Studio `/api/v0/models` `loaded_context_length`. Both were 65536 on 2026-11-27. The maximum was 262144. An engine reports a loaded value only for a loaded model, so the context case reads it after the last chat of the row.
- `pi --list-models` shows 65536 as `65.5K` (`formatTokenCount` of pi 1.6.1). `fmt_tokens` of `build_evidence.py` makes the same text.
- `pi --list-models <source>` is a fuzzy filter. The list of `Desktop` can have lines of `desktop-ollama`. Each reader takes only the lines whose first column is the source.
- LM Studio `/v1/models` lists the full store (41 ids on 2026-11-28; `/api/v1/models` lists 34): embedding models, speech models (`asr`, `tts`, `speech_tokenizer`) and helper files (`compressed`, `...@?`, `...eagle3...`, the 2 `dflash` files). The pattern `notChatIds` of the matrix names them. The extension hides a `dflash` file by its `arch`, also when `/api/v1/models` does not answer. The draft file `mtp` has the same fields as a chat model, so the extension leaves it visible and the pattern does not name it.
- LM Studio lists only its bundled embedding model for 1 to 5 seconds after its start (seen two times on 2026-11-28). The extension keeps the cache in that case, and `engine.mjs start` waits for the row ids.
- Logs. nginx: `/var/log/nginx/access.log` on the desktop (`sudo -n`), one line for each request with the HTTP status. It also has Prometheus requests of `/llamaswap/metrics`; the reader takes only `/upstream/` lines. LM Studio: `~/.lmstudio/server-logs/<YYYY-MM>/<YYYY-MM-DD>.<n>.log`, one `Received request: POST to /v1/chat/completions` line for each chat. Ollama has no log reader; its rows use the nginx log.
- The LM Studio log writes `[WARN] ... Reasoning setting '<value>' is not supported by model ...` for some effort values. The page shows these lines. Only `[ERROR]` lines fail a check.
- The nginx lines have a UTC offset. The LM Studio lines have the local time of the desktop. `remote_log` of `lib.sh` changes both to the time of this computer.
- The swap back loads the `swapBack` model (`qwen3.8-27b`) on llama.cpp. The harness does not know which llama.cpp model was loaded before the run.

## What the command does

1. Preflight: tools, pi, the config (each source of the matrix must be in it), the matrix, `/running` (of the engine members, only `llamacpp` is ready), the lock.
2. It records the SHA-256 of the real `model-discovery.json` and the real pi `settings.json`.
3. It makes `<run>/agent/` with a 0600 copy of the config, a pristine copy for `restore_cfg`, and a minimal `settings.json`.
4. Reach check: `pi --list-models <source>` for each source. A row whose model is absent is "not run". The no-swap window starts here: the list of a member source comes from its cache.
5. For each row with no member: `expected.mjs`, then `run_model.sh` (7 cases) as a child process, then the server log lines, then the verdict line of the row (`build_evidence.py --row <tag>`).
6. Other cases: the model lists, the list-only sources, the hidden model row, `/discover families update` with a compare of the cache and `families/` on `origin/main`.
7. No swap at start: the no-swap window ends. The engine members of `/running` must be the same as at the start, and the nginx log must have no `/upstream/<member>/` line in the window.
8. For each member: `engine.mjs start <row models>` (llama.cpp stops; it waits for `ready` and then for the row models in `/v1/models`), the live model list, the engine ids, then the rows of the member. After each row: the context case (`engine.mjs context`, `pi --list-models`, `expected.mjs`) and the server lines (nginx or LM Studio log).
9. Swap back: `engine.mjs swapback` sends one plain chat to the `swapBack` source and waits until `/running` shows `llamacpp`.
10. It loads the first models of each one-model-at-a-time source again.
11. Real config proof: the two SHA-256 values are the same as in step 2.
12. `build_evidence.py` writes `evidence.html` and `result.json`.
    - The builder replaces each local path in captured text with a label (`<run folder>`, `<repo>`, `<local path>/<file name>`). The checks read the raw text. Before a share, the page must have 0 local paths: `grep -cE '/Users/|/home/|/opt/|/private/|/var/folders|/tmp/|file://|~/\.pi|~/Documents|\.live-matrix' .live-matrix/<date-time>/evidence.html` must print 0.
13. Cleanup (also on Ctrl-C): stop the `run_model.sh` child, stop the `md-*` tmux sessions of the run (also `md-live`), swap back to llama.cpp when an engine start was sent, load the models again, delete `<run>/agent`, remove the lock.

## Verify

- The last line shows `0 fail, 0 partial, 0 not run` and `Exit code 0`.
- `jq '.ok, .problems' .live-matrix/<date-time>/result.json` shows `true` and `[]`.
- `cat .live-matrix/<date-time>/ev/other/real-config.txt` shows two lines that end with `same: true`.
- `cat .live-matrix/<date-time>/ev/other/swap-back.txt` ends with `after: [{"member":"llamacpp","state":"ready"}]`.
- `node tests/live/engine.mjs ~/.pi/agent/model-discovery.json Desktop running` shows `llamacpp` as ready, and it does not show `ollama` or `lmstudio`. Other members can be in the answer.
- To see that the harness can fail: change one value in `ev/<tag>.expected.json`, run `python3 tests/live/build_evidence.py .live-matrix/<date-time>`, and expect exit code 1 with that check named.
- Publish `evidence.html` as a private artifact when the owner asks for the page.

## Cleanup

- `tmux ls | grep md-` shows no session.
- `/running` shows `llamacpp` and no other engine member (the command is in "Verify"). If it does not, send one plain chat to the source `Desktop`.
- `ls .live-matrix/<date-time>/agent` shows no folder. If a run was killed with `kill -9`, delete that folder by hand.
- `node tests/live/omlx.mjs ~/.pi/agent/model-discovery.json mac-m3 status` shows the models that were loaded before the run.
- Delete old run folders in `.live-matrix/` when you do not need them.

## Add a model

1. Add one row to `tests/live/matrix.json`: `{ "tag": "<short name>", "source": "<source name in the config>", "model": "<model id that pi shows>" }`.
2. Optional: `"imageFlags": "--no-tools"` gives more pi arguments to the image step.
3. A new source needs an entry in `sources`. Rules: `oneModelAtATime`, `listOnly`, and `sshHost` (the SSH host for the server log; the default is the host of the base URL).
   A llama-swap member source also has `swapMember` (the member name; the base URL must end with `/upstream/<member>`), `log` (`nginx` or `lmstudio`), `effortValues`, `absentFields` and, when its list has other models than chat models, `notChatIds` (a regex).
   A row of an engine with no image input has `"image": "not-offered"`.
   A row of a model with no thinking control on its engine has `"thinkingControl": false` (a probe fact, not a value of the extension code).
   The owner adds the source to the real config before the run. The add scan starts the engine.
4. Run `npm run test:live -- --only <tag>`.
5. No expected value is written by hand. `expected.mjs` computes it.

## Add a case

- A case for each model: add the steps to `tests/live/run_model.sh` under a new `echo "## <number> <name>"` line. The status line counts these lines and shows the name. Add a `case_<name>` function to `tests/live/build_evidence.py` and put it in `CASES` and `CASE_FN`.
- A case for all sources: add the steps to the "other cases" part of `tests/live/run.sh`. Write the evidence to `ev/other/`. Add the check to `other_cases()` and the name to `OTHER_CASES`.
- A check must compare a value in an evidence file with a value from `expected.json` or with a fixed fact. Do not make a check weaker to make it pass.
- After a run, put each new lesson in this file.
- A change of `lib.sh` `open_model`, of `notChatIds` or of the LM Studio rules of `providers.ts` touches every row of that kind. Run the full matrix after such a change, not `--only`.
