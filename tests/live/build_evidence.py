#!/usr/bin/env python3
"""Build one self-contained HTML evidence page from the output of one live test run.

Usage:  python3 build_evidence.py <run folder>
        python3 build_evidence.py --row <tag> <run folder>    print the verdict of one row as JSON; write no file
        python3 build_evidence.py --row other <run folder>    the same for the other live cases
Input:  <run folder>/run.json            the rows and the source rules of the run (run.sh writes it)
        <run folder>/ev/                 the evidence files (read only)
        <run folder>/ev/<tag>.expected.json   the expected values of a row (expected.mjs writes it)
        <run folder>/ev-first-try/       the first image answer, when the image step ran two times
Output: <run folder>/evidence.html and <run folder>/result.json
Exit code: 0 when each check passes. 1 when a check fails, has no data, or a row did not run.
           With --row, the same rule applies to that row only.
"""
import datetime
import glob
import html
import json
import os
import re
import sys

# ---------------------------------------------------------------- constants
# Fill this list by hand. Each item is one sentence.
NOT_COVERED = [
    "A source with the rule listOnly: only the model list. No row runs on that source. The one request to it is the swap-back chat at the end, when the run started an engine. The llama.cpp settings maxTokensField and supportsStore are not checked for the same reason.",
    "The llama-swap rows (Ollama and LM Studio): the warning that shows the maximum context window is not checked. The context case checks only the registered window.",
    "The nginx access log shows that a request arrived and its HTTP status. It does not show the request body. The wire log of pi is the source for the request fields.",
    "The swap back loads the model of the swapBack rule on llama.cpp. The harness does not record which llama.cpp model was loaded before the run.",
    "The server log shows that a request arrived and how many tokens it made. It does not show the chat_template_kwargs. The wire log of pi is the source for those values.",
    "A model with no enable_thinking switch sends its lowest effort at level off. Some reasoning can still appear. The page shows the number of thinking characters as information.",
    "A row with the matrix fact thinkingControl false: the engine reports no thinking control, and pi offers level off only. The model reasons at its template default (Inkling 2 Mini always returned reasoning text on both engines, 2026-11-28; the Ollama template uses the effort 0.9 when it gets no effort). The page shows the number of thinking characters as information. The levels above off are not tested, because pi offers none.",
    "The expected wire values come from the code of the extension. A logic error of the level map shows in npm test, not on this page.",
]

MAX_BYTES = 14 * 1024 * 1024
ARGS = sys.argv[1:]
ROW = None  # --row <tag>: evaluate one row only ("other" = the other live cases)
if "--row" in ARGS:
    _i = ARGS.index("--row")
    if _i + 1 >= len(ARGS):
        sys.exit("usage: build_evidence.py [--row <tag>] <run folder>")
    ROW = ARGS[_i + 1]
    del ARGS[_i:_i + 2]
HERE = os.path.abspath(ARGS[0] if ARGS else os.environ.get("LIVE_MATRIX_DIR", "."))  # the run folder
EV = os.path.join(HERE, "ev")
OUT = os.path.join(HERE, "evidence.html")
RESULT = os.path.join(HERE, "result.json")
EV_OTHER = os.path.join(EV, "other")
EV_FIRST = os.path.join(HERE, "ev-first-try")
NOT_CHAT_RE = re.compile(r"asr|rerank|embed|tts|aligner|markitdown", re.I)
OTHER_CASES = [("list", "Model list: chat models only"), ("listonly", "List-only sources"), ("hidden", "Hidden model row"),
               ("realconfig", "Real config: no change"), ("families", "Family data update"),
               ("noswap", "No engine swap at start"), ("context", "Context window: loaded value"),
               ("enginehidden", "Engine list: hidden models"), ("swapback", "Swap back to llama.cpp")]

ALL_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
FAMILIES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "families")
# The wire key of each sampling key of a family file.
WIRE_SAMPLING = {"temperature": "temperature", "topP": "top_p", "topK": "top_k", "minP": "min_p", "presencePenalty": "presence_penalty",
                 "frequencyPenalty": "frequency_penalty", "repetitionPenalty": "repetition_penalty"}
SAMPLING_KEYS = ["temperature", "top_p", "top_k", "min_p", "presence_penalty", "frequency_penalty",
                 "repetition_penalty", "repeat_penalty"]
THINKING_KEYS = ("chat_template_kwargs", "reasoning_effort")


def _read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


# run.json: {"version", "rows": [{"tag", "source", "model"}], "sources": {name: {"host", "listOnly", ...}},
#            "notRun": {tag: reason}, "hiddenModel": {"source", "model"}}
RUN = _read_json(os.path.join(HERE, "run.json")) or {}
VERSION = str(RUN.get("version") or "?")
SOURCES = RUN.get("sources") if isinstance(RUN.get("sources"), dict) else {}
NOT_RUN = RUN.get("notRun") if isinstance(RUN.get("notRun"), dict) else {}


def rules_of(source):
    """The rules of a source from the matrix file (swapMember, log, effortValues, absentFields, notChatIds, ...)."""
    v = SOURCES.get(source)
    return v if isinstance(v, dict) else {}


def fmt_tokens(n):
    """The text that pi --list-models shows for a token count (formatTokenCount of pi 1.6.1): 65536 gives 65.5K."""
    if not isinstance(n, (int, float)) or isinstance(n, bool):
        return "?"
    for limit, unit in ((1_000_000, "M"), (1_000, "K")):
        if n >= limit:
            v = n / limit
            return ("%d%s" % (v, unit)) if v == int(v) else ("%.1f%s" % (v, unit))
    return str(n)


def list_rows(text, source):
    """The lines of one source in the output of pi --list-models, as lists of columns."""
    return [ln.split() for ln in (text or "").splitlines() if ln.split()[:1] == [source] and len(ln.split()) >= 2]


def server_facts(d):
    """(log type, lines, chat request lines, error lines) of the server lines of a row."""
    kind = d["rules"].get("log") or "omlx"
    lines = [ln for ln in (d["server"] or "").splitlines() if ln.strip()]
    if kind == "nginx":       # one access-log line for each request; the status comes after the request text
        return kind, lines, [ln for ln in lines if "/v1/chat/completions" in ln], [ln for ln in lines if re.search(r'" [45]\d\d ', ln)]
    if kind == "lmstudio":
        return kind, lines, [ln for ln in lines if "Received request: POST to /v1/chat/completions" in ln], [ln for ln in lines if "][ERROR]" in ln]
    return kind, lines, [ln for ln in lines if "Chat completion" in ln], [ln for ln in lines if ERROR_RE.search(ln)]


def _loads(text):
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return None


def load_expected(tag):
    """The expected values of a row. expected.mjs computes them with the code of the extension."""
    v = _read_json(os.path.join(EV, tag + ".expected.json"))
    return v if isinstance(v, dict) else None


def exp_level(exp, lvl):
    """The expected request fields of the base model at one level: kwargs, sampling, top-level effort."""
    params = ((exp or {}).get("baseLevelParams") or {}).get(lvl)
    if not isinstance(params, dict):
        return None
    kwargs = params.get("chat_template_kwargs")
    return {"kwargs": kwargs if isinstance(kwargs, dict) else {},
            "sampling": {k: v for k, v in params.items() if k not in THINKING_KEYS},
            "effort": params.get("reasoning_effort")}


CASES = [("panel", "Panel"), ("auto", "Automatic defaults"), ("customize", "Customize"), ("edit", "Edit"),
         ("fixed", "Fixed alias"), ("image", "Image"), ("tool", "Tool call")]
ROLES = [("auto", "base model run"), ("adapt", "adaptive alias run"), ("fixcfg", "fixed alias setup"),
         ("fixed", "fixed alias run"), ("img", "image run, vision on"), ("imgoff", "image run, vision off"),
         ("imgback", "vision reset run")]
ROLE_NAME = dict(ROLES)
CODING_PROMPTS = ("reverses a string", "n-th prime number")
ERROR_RE = re.compile(r"\berror\b|Unknown reasoning_effort|raise_exception", re.I)
# A screen holds the answer of the model, which can contain the word "error". Look for request errors only.
SCREEN_ERROR_RE = re.compile(r"Unknown reasoning_effort|raise_exception|^\s*Error:|\b(400|422|500) \b.*(status|error)|API error", re.I)


# A shorter screen line (for example a wrapped "Error:" or "Error: 400:") can match unrelated tool output.
MIN_TOOL_LINE = 20


def session_errors(turns):
    """The error text of each assistant message with stopReason "error" in the turns of parse_sessions."""
    return [a.get("error") or "(no error text)" for turn in (turns or []) for a in turn["assistants"] if a.get("stop") == "error"]


def screen_errors(txt, tool_out, turns=None):
    """The request-error lines of a screen text, then the error text of each request error in the sessions of the role.
    A screen line that is part of a tool result in the session file is the output of a command that the model ran, not a request error.
    Example (2026-11-28): the model ran "python prime_nth.py abc" and its script printed "Error: invalid literal for int()".
    The line is dropped only when it has at least MIN_TOOL_LINE characters and one tool result holds the full line.
    pi writes a request error as an assistant message with stopReason "error", never as a tool result.
    That error text is always reported, also when its screen line is dropped."""
    hits = []
    for ln in (txt or "").splitlines():
        if not SCREEN_ERROR_RE.search(ln):
            continue
        line = ln.strip()
        if len(line) >= MIN_TOOL_LINE and any(line in t for t in tool_out):
            continue
        hits.append(ln)
    return hits + ["session stopReason error: %s" % e for e in session_errors(turns)]

# ---------------------------------------------------------------- text cleaning
_PATH_RES = [
    (re.compile(r"(?:/private)?/tmp/claude-\d+/[^/\s\"'&<]+/[0-9a-f-]{36}/scratchpad"), "[scratch]"),
    (re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/scratchpad"), "[scratch]"),
    (re.compile(r"(?:/private)?/tmp/claude-\d+/[^\s\"'&<]*"), "[scratch]"),   # a path that was cut short
    (re.compile(r"/(?:Users|home)/[A-Za-z0-9._-]+"), "~"),
]
# The host of each source changes to the source name. run.json gives the hosts.
_HOSTS = sorted(((str(v.get("host")), name) for name, v in SOURCES.items() if isinstance(v, dict) and v.get("host")),
                key=lambda x: -len(x[0]))
_MASK_RES = [(re.compile(re.escape(host) + ("" if ":" in host else r"(?::\d+)?")), name) for host, name in _HOSTS] + [
    (re.compile(r"(?<![\d.])\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\d.])"), "[ip]"),
    (re.compile(r"(Bearer)(\s+|&#160;)[^\s\"'<&]+", re.I), r"\1\2***"),
    (re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-]{8,}"), "sk-***"),
    (re.compile(r"((?:api[_-]?key|apiKey)\"?\s*[:=]\s*\"?)[^\s\"',}]{6,}", re.I), r"\1***"),
]


def _home_form(path):
    """Regex for a folder in each spelling: absolute, with ~, and with the home folder of any user."""
    home = os.path.expanduser("~")
    rel = os.path.relpath(path, home) if path.startswith(home + os.sep) else None
    alt = [re.escape(path)]
    if rel:
        alt.append(r"(?:/Users/[^/\s\"'<&]+|/home/[^/\s\"'<&]+|~)/" + re.escape(rel))
    return re.compile("(?:" + "|".join(alt) + ")")


_REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
_LABEL_RES = [(_home_form(HERE), "<run folder>"), (_home_form(_REPO), "<repo>")]
_LOCAL_RE = re.compile(r"(?:(?:/Users|/home)/[^/\s\"'<&]+|/private/tmp|/private/var|/var/folders|/tmp|/opt|/usr|/etc|/Applications|/Volumes|~)/[^\s\"'<&`]*")


def _local_name(m):
    last = [x for x in m.group(0).split("/") if x]
    return "<local path>/" + last[-1] if len(last) > 1 else m.group(0)


def scrub_paths(s):
    """Output stage only: replace each local path with a label. The checks read the raw text."""
    for rx, rep in _LABEL_RES + _PATH_RES[:3]:
        s = rx.sub(rep, s)
    return _LOCAL_RE.sub(_local_name, s)


def clean(s):
    """Remove local paths, IP addresses and strings that look like a key."""
    s = scrub_paths(str(s))
    for rx, rep in _PATH_RES + _MASK_RES:
        s = rx.sub(rep, s)
    return s


def aid(tag):
    """Anchor name for a tag: ASCII letters, digits and hyphens, with a fixed prefix."""
    return "run-" + re.sub(r"[^A-Za-z0-9-]", "-", str(tag))


def e(s):
    return html.escape(clean(s), quote=True)


# ---------------------------------------------------------------- readers (never raise)
def read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None


def read_jsonl(path):
    """Return a list of dicts, or None when the file is absent."""
    txt = read_text(path)
    if txt is None:
        return None
    out = []
    for line in txt.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            v = json.loads(line)
            if isinstance(v, dict):
                out.append(v)
        except ValueError:
            pass
    return out


def norm(v):
    """Canonical value for a comparison: 1.0 becomes 1, dict keys are sorted."""
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, float) and v == int(v):
        return int(v)
    if isinstance(v, dict):
        return {k: norm(v[k]) for k in sorted(v)}
    if isinstance(v, list):
        return [norm(x) for x in v]
    return v


def j(v):
    return json.dumps(norm(v), sort_keys=True, ensure_ascii=False)


def same(a, b):
    return j(a) == j(b)


def sampling_of(req):
    req = req if isinstance(req, dict) else {}
    return {k: req[k] for k in SAMPLING_KEYS if req.get(k) is not None}


def kwargs_of(req):
    req = req if isinstance(req, dict) else {}
    v = req.get("chat_template_kwargs")
    return v if isinstance(v, dict) else {}


def fmt_sampling(d):
    return ", ".join("%s %s" % (k, j(d[k])) for k in SAMPLING_KEYS if k in d) or "none"


def parse_log(path):
    """Split the run log into sections. Key = the section number as text ('1', '7', '3', ...)."""
    txt = read_text(path)
    log = {"present": txt is not None, "raw": txt or "", "sections": {}, "provider": None, "model": None,
           "start": None, "end": None}
    cur = None
    for line in (txt or "").splitlines():
        m = re.match(r"^### \S+ (\S+?)/(.+) start (.+)$", line)
        if m:
            log["provider"], log["model"], log["start"] = m.group(1), m.group(2).strip(), m.group(3).strip()
            continue
        m = re.match(r"^### \S+ end (.+)$", line)
        if m:
            log["end"] = m.group(1).strip()
            continue
        m = re.match(r"^## (\d+)?\s*(.*)$", line)
        if m:
            cur = m.group(1) or m.group(2).split(" ")[0]
            log["sections"].setdefault(cur, [])
            continue
        if cur is not None:
            log["sections"][cur].append(line)
    return log


def level_lines(lines, no_control=False):
    """Return [(is_start_line, level, footer)] from 'level=<lvl> footer=<text>' lines.
    no_control: the row has the matrix fact thinkingControl false. pi shows no level text for such a model,
    because it offers only the level off. Then an empty level is the level off. For any other row an empty level stays empty."""
    out = []
    for line in lines or []:
        m = re.match(r"^(start )?level=(\S*) footer=(.*)$", line)
        if m:
            out.append((bool(m.group(1)), m.group(2) or ("off" if no_control else ""), m.group(3).strip()))
    return out


def no_control(d):
    """The row has the matrix fact thinkingControl false: the engine reports no thinking control for the model."""
    return (d.get("row") or {}).get("thinkingControl") is False


def family_file_of(model_id):
    """The bundled family file whose match pattern finds the model id, in the order of families/index.json.
    This reads the files with Python, not with the code of the extension. None = no family or no file."""
    index = _read_json(os.path.join(FAMILIES_DIR, "index.json")) or {}
    for name in index.get("files") or []:
        fam = _read_json(os.path.join(FAMILIES_DIR, name))
        if not isinstance(fam, dict):
            continue
        for pattern in fam.get("match") or []:
            try:
                if re.search(pattern, str(model_id), re.I):
                    return fam
            except re.error:
                continue
    return None


def family_wire_sampling(fam, absent):
    """The sampling fields of the default state of a family file, with the wire keys. Fields in `absent` are left out."""
    side = "on" if ((fam.get("thinking") or {}).get("defaultOn", True)) else "off"
    vals = ((fam.get("sampling") or {}).get(side)) or {}
    return {WIRE_SAMPLING[k]: v for k, v in vals.items() if k in WIRE_SAMPLING and WIRE_SAMPLING[k] not in absent}


def json_lines(lines, key):
    out = []
    for line in lines or []:
        line = line.strip()
        if line.startswith("{") and '"%s"' % key in line:
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


def parse_sessions(folder):
    """Return a list of turns: {prompt, level, assistants: [{model, level, thinking, text, tools}]}.
    Return None when the folder has no session file."""
    files = sorted(glob.glob(os.path.join(folder, "sessions", "**", "*.jsonl"), recursive=True))
    if not files:
        return None
    turns = []
    for f in files:
        level, model = None, None
        for rec in read_jsonl(f) or []:
            t = rec.get("type")
            if t == "thinking_level_change":
                level = rec.get("thinkingLevel")
            elif t == "model_change":
                model = rec.get("modelId")
            elif t == "message" and isinstance(rec.get("message"), dict):
                msg = rec["message"]
                content = msg.get("content")
                items = [c for c in content if isinstance(c, dict)] if isinstance(content, list) else []
                if msg.get("role") == "user":
                    text = content if isinstance(content, str) else " ".join(
                        str(c.get("text", "")) for c in items if c.get("type") == "text")
                    turns.append({"prompt": text, "level": level, "assistants": []})
                elif msg.get("role") == "assistant":
                    if not turns:
                        turns.append({"prompt": "", "level": level, "assistants": []})
                    usage = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
                    turns[-1]["assistants"].append({
                        "model": msg.get("model") or model,
                        "level": msg.get("thinkingLevel") or level,
                        "thinking": sum(len(str(c.get("thinking", ""))) for c in items if c.get("type") == "thinking"),
                        "text": " ".join(str(c.get("text", "")) for c in items if c.get("type") == "text"),
                        "tools": [{"name": c.get("name"), "arguments": c.get("arguments")}
                                  for c in items if c.get("type") == "toolCall"],
                        "out": usage.get("output"),
                        "stop": msg.get("stopReason"),
                        "error": msg.get("errorMessage"),
                    })
    return turns


def tool_results(folder):
    """The text of each tool result in the session files of a folder (the output of the commands that the model ran)."""
    out = []
    for f in sorted(glob.glob(os.path.join(folder, "sessions", "**", "*.jsonl"), recursive=True)):
        for rec in read_jsonl(f) or []:
            msg = rec.get("message") if rec.get("type") == "message" else None
            if isinstance(msg, dict) and msg.get("role") == "toolResult" and isinstance(msg.get("content"), list):
                out += [str(c.get("text", "")) for c in msg["content"] if isinstance(c, dict) and c.get("type") == "text"]
    return out


# ---------------------------------------------------------------- checks
def chk(name, expected, actual, ok, source=""):
    """ok: True = pass, False = fail, None = not run (no data), 'info' = shown, not counted."""
    return {"name": name, "expected": expected, "actual": actual, "ok": ok, "source": source}


def load_tag(tag):
    d = {"tag": tag, "log": parse_log(os.path.join(EV, tag + ".log")), "wire": {}, "sess": {}, "tool_out": {}, "txt": {}, "svg": {}}
    for role, _ in ROLES:
        folder = os.path.join(EV, "%s-%s" % (tag, role))
        if not os.path.isdir(folder):
            continue
        d["wire"][role] = read_jsonl(os.path.join(folder, "wire.jsonl"))
        d["sess"][role] = parse_sessions(folder)
        d["tool_out"][role] = tool_results(folder)
        d["txt"][role] = {os.path.basename(p)[:-4]: read_text(p) or ""
                          for p in sorted(glob.glob(os.path.join(folder, "*.txt")))}
        d["svg"][role] = {os.path.basename(p)[:-4]: p for p in sorted(glob.glob(os.path.join(folder, "*.svg")))}
    d["server"] = read_text(os.path.join(EV, tag + ".server.log"))
    log = d["log"]
    d["provider"], d["model"] = log["provider"], log["model"]
    if not d["model"]:
        for w in (d["wire"].get("auto") or []):
            d["provider"], d["model"] = w.get("provider"), (w.get("request") or {}).get("model") or w.get("piModel")
            break
    row = next((r for r in RUN.get("rows") or [] if r.get("tag") == tag), {})
    d["provider"], d["model"] = d["provider"] or row.get("source"), d["model"] or row.get("model")
    d["row"], d["rules"] = row, rules_of(row.get("source") or d["provider"])
    d["exp"] = load_expected(tag)
    d["family"] = (d["exp"] or {}).get("familyId")
    d["why_not_run"] = NOT_RUN.get(tag)
    d["offered"] = [lvl for _, lvl, _ in level_lines(log["sections"].get("1"), no_control(d))]
    cfgs = json_lines(log["sections"].get("3"), "presets")
    d["cfg"] = cfgs[0] if cfgs else None
    return d


def case_panel(d):
    txt = d["txt"].get("auto", {}).get("panel")
    if txt is None:
        return None
    exp = d["exp"]
    rows = [re.sub(r"^[│\s]+|[│\s]+$", "", ln) for ln in txt.splitlines()]
    src = "panel screen text of the base model run"
    fam = next((r for r in rows if r.startswith("family:")), None)
    think = next((r for r in rows if r.startswith("thinking:")), None)
    vis = next((r for r in rows if "Vision (image input)" in r), None)
    rea = next((r for r in rows if re.match(r"^(›\s*)?Reasoning\s{2,}", r)), None)
    label = exp.get("familyLabel") if exp else None
    if exp is None:
        return [chk("expected values of the row", "the file <tag>.expected.json", "no expected values", None, "expected values step of the test harness")], "?", "no expected values"
    squeeze = lambda r: re.sub(r"\s{2,}", "  ", re.sub(r"^›\s*", "", r)) if r else None
    want_fam = "family: %s (%s)" % (label, "your setting" if exp.get("familySource") == "your setting" else "name") if label else "family: none"
    want_think = "from %s" % exp.get("thinkingSource") if exp.get("thinkingSource") else "thinking: none"
    noctl = no_control(d)
    want_rea = "Reasoning  %s (%s)" % ("on" if exp.get("reasoning") else "off", exp.get("reasoningSource"))
    want_vis = "Vision (image input)  %s (%s)" % ("yes" if exp.get("vision") else "no", exp.get("visionSource"))
    if noctl:
        # The matrix fact, not the expected values: the exact text of a model with no thinking control.
        think_chk = chk("thinking line: no thinking control from the server (matrix fact thinkingControl false)", "thinking: none · from server",
                        think or "no thinking line", think == "thinking: none · from server", src)
    else:
        think_chk = chk("thinking line names the source of the thinking profile", "thinking: … " + want_think if exp.get("thinkingSource") else want_think,
                        think or "no thinking line", bool(think and (think.endswith(want_think) if exp.get("thinkingSource") else think == want_think)), src)
    checks = [
        chk("family line names the family and its source", want_fam + " …", fam or "no family line",
            bool(fam and fam.startswith(want_fam)), src),
        think_chk,
        chk("Reasoning row: value and source", want_rea, squeeze(rea) or "no Reasoning row", squeeze(rea) == want_rea, src),
        chk("Vision row: value and source", want_vis, squeeze(vis) or "no Vision row", squeeze(vis) == want_vis, src),
    ]
    ver = next((re.search(r"Model Discovery v(\S+)", r).group(1) for r in rows if "Model Discovery v" in r), None)
    checks.append(chk("version that the panel shows (information)", VERSION, ver or "not shown", "info", src))
    return checks, label or "?", (fam or "no family line").replace("family:", "").strip()


def auto_lines(d):
    base = d["model"]
    return [w for w in (d["wire"].get("auto") or []) if w.get("piModel") == base]


def line_at(lines, level):
    """The first wire line at a thinking level. One turn can make two requests (a tool call or a retry),
    so the position of a line in the file does not give its level."""
    for w in lines or []:
        if w.get("thinkingLevel") == level:
            return w
    return None


def coding_turns(d, role):
    turns = d["sess"].get(role)
    if turns is None:
        return None
    return [t for t in turns if any(p in (t.get("prompt") or "") for p in CODING_PROMPTS)]


def wire_checks(prefix, line, level, exp_kwargs, exp_sampling, source, exp_note=""):
    """Compare one wire line with the expected level, kwargs and sampling."""
    if line is None:
        return [chk("%s: wire line" % prefix, "one wire line at level %s" % level, "no wire line", False, source)]
    req = line.get("request") or {}
    return [
        chk("%s: thinking level on the wire" % prefix, level, line.get("thinkingLevel"),
            line.get("thinkingLevel") == level, source),
        chk("%s: chat_template_kwargs%s" % (prefix, exp_note), j(exp_kwargs), j(kwargs_of(req)),
            same(exp_kwargs, kwargs_of(req)), source),
        chk("%s: sampling%s" % (prefix, exp_note), fmt_sampling(exp_sampling), fmt_sampling(sampling_of(req)),
            same(exp_sampling, sampling_of(req)), source),
    ]


def case_auto(d):
    log, exp = d["log"], d["exp"]
    wire = d["wire"].get("auto")
    if not wire and not d["offered"]:
        return None
    checks = []
    exp_levels = exp.get("offeredLevels") if exp else None
    offered = d["offered"]
    slugs = (exp or {}).get("levelSlugs") or {}
    noctl = no_control(d)
    foots = {lvl: foot for _, lvl, foot in level_lines(log["sections"].get("1"), noctl)}
    checks.append(chk("offered levels", ", ".join(exp_levels) if exp_levels else "no expected values",
                      ", ".join(offered) if offered else ("no level line in the run log" if log["present"] else "no run log"),
                      (offered == exp_levels) if (offered and exp_levels) else (None if not log["present"] else False),
                      "run log, automatic defaults section"))
    # The matrix fact (default true) and the result of the extension code must agree. A regression that gives
    # "no control" to a thinking model, or a control to a model with none, fails here.
    want_ctl = not noctl
    have_ctl = (exp or {}).get("thinkingControl") if exp else None
    checks.append(chk("thinking control: the expected value agrees with the matrix fact thinkingControl (default true)", j(want_ctl),
                      "no expected values" if exp is None else j(have_ctl), None if exp is None else have_ctl is want_ctl,
                      "expected values of the row; fixed fact of the row in the test matrix (the Expected column shows the value)"))
    if noctl:
        checks.append(chk("offered levels: pi offers off only (matrix fact thinkingControl false)", "off",
                          ", ".join(offered) if offered else "no level line", (offered == ["off"]) if offered else (None if not log["present"] else False),
                          "run log, automatic defaults section"))
    levels = offered or exp_levels or []
    lines = auto_lines(d)
    turns = coding_turns(d, "auto")
    wsrc, ssrc = "wire log of the base model run", "session file of the base model run"
    for i, lvl in enumerate(levels):
        want = exp_level(exp, lvl)
        line = line_at(lines, lvl)
        if want is None:
            checks.append(chk("level %s: expected values" % lvl, "level is in the expected list", "no expected values for this level", False, wsrc))
        else:
            checks += wire_checks("level %s" % lvl, line, lvl, want["kwargs"], want["sampling"], wsrc)
            if line is not None:
                re_top = (line.get("request") or {}).get("reasoning_effort")
                checks.append(chk("level %s: top-level reasoning_effort" % lvl, "absent" if want["effort"] is None else j(want["effort"]),
                                  "absent" if re_top is None else j(re_top), same(want["effort"], re_top), wsrc))
            if slugs.get(lvl) and lvl in foots:
                want_foot = "defaults: %s · %s" % (exp.get("familyLabel") or "server profile", slugs[lvl])
                checks.append(chk("level %s: footer shows the defaults" % lvl, want_foot, foots[lvl] or "no footer text",
                                  foots[lvl] == want_foot, "run log, automatic defaults section"))
        # thinking characters in the session file
        if turns is None or i >= len(turns) or not turns[i]["assistants"]:
            checks.append(chk("level %s: thinking characters" % lvl, "0" if lvl == "off" else "> 0", "no session data", None, ssrc))
        else:
            n = sum(a["thinking"] for a in turns[i]["assistants"])
            # A model with no enable_thinking switch sends its lowest effort at level off.
            # A model with no thinking control (matrix fact) reasons at its template default.
            if lvl == "off" and noctl:
                checks.append(chk("level off: thinking characters (information)",
                                  "any number (the engine reports no thinking control; the model reasons at its template default)",
                                  str(n), "info", ssrc))
            elif lvl == "off" and exp and isinstance(exp.get("thinking"), dict) and exp["thinking"].get("toggle") is False:
                checks.append(chk("level off: thinking characters (information)",
                                  "any number (the model has no thinking switch; level off sends the lowest effort)",
                                  str(n), "info", ssrc))
            else:
                checks.append(chk("level %s: thinking characters" % lvl, "0" if lvl == "off" else "> 0", str(n),
                                  n == 0 if lvl == "off" else n > 0, ssrc))
    # error lines
    hits = []
    for name, txt in sorted(d["txt"].get("auto", {}).items()):
        if name.startswith("auto-"):
            hits += ["screen %s: %s" % (name, ln.strip()[:200]) for ln in screen_errors(txt, d["tool_out"].get("auto") or [])]
    # The request errors of the sessions count one time, not one time for each screen.
    hits += ["session: %s" % e.strip()[:200] for e in session_errors(d["sess"].get("auto"))]
    checks.append(chk("error text on the automatic-defaults screens", "0 lines", "%d lines" % len(hits) + ("".join("\n" + h for h in hits[:8])),
                      not hits, "screen texts auto-<level> of the base model run"))
    kind, _, chat, errs = server_facts(d)
    err_name = {"nginx": "HTTP status 4xx or 5xx in the server lines", "lmstudio": "ERROR lines in the server lines"}.get(kind, "error text in the server lines")
    if d["server"] is None:
        checks.append(chk(err_name, "0 lines", "server lines not collected", None, "server log lines (%s log)" % kind))
    else:
        sh = [ln.strip()[:240] for ln in errs]
        checks.append(chk(err_name, "0 lines", "%d lines" % len(sh) + "".join("\n" + h for h in sh[:8]),
                          not sh, "server log lines (%s log) of the full time window of the row: all cases, not only this case" % kind))
    # A row of a llama-swap member: fixed facts of the engine, and each request of pi is in the log of the engine.
    all_lines = [w for role, _ in ROLES for w in (d["wire"].get(role) or [])]
    rules, fsrc = d["rules"], "wire logs of all runs of the row; fixed fact of the source in the test matrix (the Expected column shows the value)"
    if rules.get("swapMember"):
        checks.append(chk("each request of pi is in the server log", "≥ %d chat request line(s) (= the wire lines of the row, ≥ 1)" % len(all_lines),
                          "server lines not collected" if d["server"] is None else "%d chat request line(s)" % len(chat),
                          None if d["server"] is None else (bool(all_lines) and len(chat) >= len(all_lines)), "server log lines (%s log)" % kind))
    if noctl:
        # The matrix fact thinkingControl false: no wire line may have a thinking field (Ollama answers HTTP 400 to each effort
        # except "none" for such a model, 2026-11-28). This rule needs at least one wire line.
        bad = [w for w in all_lines if any((w.get("request") or {}).get(k) is not None for k in THINKING_KEYS)]
        checks.append(chk("matrix fact thinkingControl false: no wire line has reasoning_effort or chat_template_kwargs", "0 such lines (≥ 1 wire line)",
                          "%d wire line(s); %d with a thinking field%s" % (len(all_lines), len(bad), "".join(
                              "\n" + j({k: (w.get("request") or {}).get(k) for k in THINKING_KEYS}) for w in bad[:4])),
                          bool(all_lines) and not bad, fsrc))
        fam = family_file_of(d["model"])
        absent = set(rules.get("absentFields") or [])
        want_s = family_wire_sampling(fam, absent) if fam else None
        lines_s = [sampling_of(w.get("request")) for w in lines]
        checks.append(chk("matrix fact thinkingControl false: the sampling of each base wire line is the family file value of the default state",
                          "family file %s: %s (≥ 1 line)" % (fam.get("id"), j(want_s)) if fam else "a family file that matches the id",
                          "%d line(s): %s" % (len(lines_s), " | ".join(sorted({j(x) for x in lines_s})) or "none"),
                          bool(fam) and bool(lines_s) and all(same(want_s, x) for x in lines_s),
                          "wire log of the base model run; the bundled family data of the extension (the Expected column shows the values)"))
        checks.append(chk("family of the expected values is the family file that matches the id", (fam or {}).get("id", "none"),
                          (exp or {}).get("familyId") or "none", bool(fam) and (exp or {}).get("familyId") == fam.get("id"),
                          "expected values of the row; the bundled family data of the extension (the Expected column shows the family id)"))
    elif isinstance(rules.get("effortValues"), list):
        seen = sorted({str((w.get("request") or {}).get("reasoning_effort")) for w in all_lines if (w.get("request") or {}).get("reasoning_effort") is not None})
        none = sum(1 for w in all_lines if (w.get("request") or {}).get("reasoning_effort") is None)
        checks.append(chk("engine fact: each top-level reasoning_effort is a value that the engine accepts", ", ".join(rules["effortValues"]),
                          "%d wire line(s); values: %s; %d line(s) with no reasoning_effort" % (len(all_lines), ", ".join(seen) or "none", none),
                          bool(seen) and set(seen) <= set(rules["effortValues"]), fsrc))
    if isinstance(rules.get("absentFields"), list):
        bad = sorted({k for w in all_lines for k in rules["absentFields"] if (w.get("request") or {}).get(k) is not None})
        checks.append(chk("engine fact: these request fields are absent in every wire line", "absent: " + ", ".join(rules["absentFields"]),
                          "%d wire line(s); present: %s" % (len(all_lines), ", ".join(bad) or "none"), bool(all_lines) and not bad, fsrc))
    return checks, "levels " + (", ".join(exp_levels) if exp_levels else "?"), "levels " + (", ".join(offered) if offered else "?")


def case_customize(d):
    log = d["log"]
    if "3" not in log["sections"] and "adapt" not in d["wire"]:
        return None
    checks = []
    cfg = d["cfg"]
    presets = (cfg or {}).get("presets")
    routing = (cfg or {}).get("routing") or {}
    n_presets = len(presets) if isinstance(presets, list) else 0
    checks.append(chk("config after the command has presets and enabled routing", "presets ≥ 1, routing enabled = true",
                      "no config line in the run log" if cfg is None else "presets %d, routing enabled = %s" % (n_presets, j(routing.get("enabled"))),
                      (n_presets > 0 and routing.get("enabled") is True) if cfg is not None else (None if not log["present"] else False),
                      "run log, customize section"))
    exp = d["exp"] or {}
    if cfg is not None and exp.get("presets") is not None:
        # The stored order depends on the presets that the model had before. Compare each bundled preset by its slug.
        strip = lambda ps: {str(p.get("slug")): {k: p.get(k) for k in ("chatTemplateKwargs", "sampling") if p.get(k) is not None}
                            for p in ps if isinstance(p, dict)} if isinstance(ps, list) else {}
        want_p, have_p = strip(exp["presets"]), strip(presets)
        have_same = {k: v for k, v in have_p.items() if k in want_p}
        other = sorted(k for k in have_p if k not in want_p)
        checks.append(chk("each bundled preset of the family is in the config with the same values", j(want_p),
                          j(have_same) + ("\nother stored presets: %s" % ", ".join(other) if other else ""),
                          same(want_p, have_same), "run log, customize section"))
        checks.append(chk("the routing levels are the bundled level slugs", j(exp.get("levelSlugs")), j(routing.get("levels")),
                          same(exp.get("levelSlugs"), routing.get("levels")), "run log, customize section"))
    levels = d["offered"] or (exp.get("offeredLevels") or [])
    base_lines = auto_lines(d)
    adapt = d["wire"].get("adapt")
    wsrc = "wire log of the adaptive alias run"
    for i, lvl in enumerate(levels):
        if adapt is None:
            checks.append(chk("level %s: wire line" % lvl, "same as the base model run", "no wire log", None, wsrc))
            continue
        base = line_at(base_lines, lvl)
        if base is None:
            checks.append(chk("level %s: wire line" % lvl, "same as the base model run", "no base model wire line to compare", None, wsrc))
            continue
        breq = base.get("request") or {}
        checks += wire_checks("level %s" % lvl, line_at(adapt, lvl), lvl, kwargs_of(breq), sampling_of(breq),
                              wsrc, " (expected = base model run)")
    lv = [(lvl, foot) for start, lvl, foot in level_lines(log["sections"].get("3"), no_control(d)) if not start]
    if not lv:
        checks.append(chk("footer shows the preset", "preset: <slug>", "no level line in the customize section",
                          None if not log["present"] or "3" not in log["sections"] else False, "run log, customize section"))
    for lvl, foot in lv:
        slug = (routing.get("levels") or {}).get(lvl)
        want = "preset: %s" % (slug if slug else "<slug>")
        ok = (foot == want) if slug else bool(re.match(r"^preset: \S+", foot))
        checks.append(chk("level %s: footer shows the preset" % lvl, want, foot or "no footer text", ok, "run log, customize section"))
    return checks, "presets, routing on", ("presets %d, routing %s" % (n_presets, "on" if routing.get("enabled") is True else "off")) if cfg is not None else "no config line"


def case_edit(d):
    log = d["log"]
    adapt = d["wire"].get("adapt")
    if (log["present"] and "4" not in log["sections"]) or (not log["present"] and adapt is None):
        return None
    src = "last wire line of the adaptive alias run"
    if not adapt:
        return [chk("last wire line", "temperature 0.33, level off", "no wire line", None if adapt is None else False, src)], "temperature 0.33", "no wire line"
    last = adapt[-1]
    t = (last.get("request") or {}).get("temperature")
    checks = [
        chk("temperature of the last wire line", "0.33", j(t), isinstance(t, (int, float)) and not isinstance(t, bool) and abs(t - 0.33) < 1e-9, src),
        chk("thinking level of the last wire line", "off", last.get("thinkingLevel"), last.get("thinkingLevel") == "off", src),
    ]
    return checks, "temperature 0.33", "temperature %s" % j(t)


def case_fixed(d):
    wire = d["wire"].get("fixed")
    if wire is None:
        return None
    log, base = d["log"], d["model"]
    src = "wire log of the fixed alias run"
    slug = (((d["cfg"] or {}).get("routing") or {}).get("levels") or {}).get("high")
    slug_src = "routing preset of level high"
    if not slug and wire:
        pm = str(wire[0].get("piModel") or "")
        slug = pm.rsplit("@", 1)[1] if "@" in pm else None
        slug_src = "first wire line"
    want_alias = "%s@%s" % (base, slug) if slug else "<model>@<slug>"
    if not wire:
        return [chk("wire lines", "≥ 1 line with piModel %s" % want_alias, "no wire line", False, src)], "@" + (slug or "?"), "no wire line"
    pms = sorted({str(w.get("piModel")) for w in wire})
    models = sorted({str((w.get("request") or {}).get("model")) for w in wire})
    sets = sorted({j({"kwargs": kwargs_of(w.get("request")), "sampling": sampling_of(w.get("request"))}) for w in wire})
    checks = [
        chk("piModel of every wire line ends with @<slug> (slug from: %s)" % slug_src, want_alias, ", ".join(pms),
            bool(slug) and all(p.endswith("@" + slug) for p in pms), src),
        chk("request.model of every wire line is the base model id", str(base), ", ".join(models), models == [str(base)], src),
        chk("one constant set of kwargs and sampling in %d wire line(s)" % len(wire), "1 set", "%d set(s): %s" % (len(sets), " | ".join(sets)),
            len(sets) == 1, src),
    ]
    foots = [foot for _, _, foot in level_lines(log["sections"].get("5"), no_control(d))]
    want = "fixed preset: %s" % (slug or "<slug>")
    if not foots:
        checks.append(chk("footer shows the fixed preset", want, "no level line in the fixed alias section",
                          None if not log["present"] else False, "run log, fixed alias section"))
    else:
        checks.append(chk("footer shows the fixed preset (%d line(s))" % len(foots), want, " | ".join(sorted(set(foots))),
                          bool(slug) and all(f == want for f in foots), "run log, fixed alias section"))
    return checks, "@" + (slug or "?"), ", ".join("@" + p.rsplit("@", 1)[1] if "@" in p else p for p in pms)


def case_image(d):
    on, off = d["wire"].get("img"), d["wire"].get("imgoff")
    if on is None and off is None and "img" not in d["txt"]:
        return None
    checks = []
    if (d.get("row") or {}).get("image") == "not-offered":
        return image_not_offered(d, on, off)
    first = on[0].get("imageCount") if on else None
    checks.append(chk("vision on: imageCount of the first wire line", "1", "no wire line" if not on else j(first),
                      (first == 1) if on else (None if on is None else False), "wire log of the image run, vision on"))
    txt = d["txt"].get("img", {}).get("image")
    # The compare ignores the letter case. The prompt asks for the word, and "Zebra42" also shows that the model read the picture.
    seen = None if txt is None else re.search(r"zebra42", txt, re.I)
    found = None if txt is None else bool(seen)
    checks.append(chk("vision on: the screen contains ZEBRA42 (any letter case)", "ZEBRA42 on the screen, any letter case",
                      "no screen text" if txt is None else ("%s on the screen" % seen.group(0) if found else "ZEBRA42 not on the screen"),
                      found, "image screen text, vision on"))
    counts = [w.get("imageCount") for w in off] if off else []
    checks.append(chk("vision off: imageCount of every wire line", "0 in every line (≥ 1 line)",
                      "no wire log" if off is None else ("no wire line" if not off else "%d line(s): %s" % (len(off), ", ".join(j(c) for c in counts))),
                      None if off is None else (bool(off) and all(c == 0 for c in counts)), "wire log of the image run, vision off"))
    act_off = "?" if not off else ("0" if all(c == 0 for c in counts) else "≠0")
    return checks, "images on 1, off 0", "images on %s, off %s" % ("?" if first is None else j(first), act_off)


def image_not_offered(d, on, off):
    """The image case of a row with the matrix value image = not-offered: the engine has no image input.
    pi must register the model with no image input, and no request may hold an image."""
    exp = d["exp"]
    vis = (exp or {}).get("vision")
    checks = [chk("the expected value of vision is false", "false", "no expected values" if exp is None else j(vis),
                  None if exp is None else vis is False, "expected values of the row; fixed fact of the row in the test matrix (the Expected column shows the value)")]
    row = next((r for r in list_rows(read_text(os.path.join(EV_OTHER, "list-%s.txt" % d["provider"])), d["provider"]) if r[1] == d["model"]), None)
    col = row[5] if row and len(row) >= 6 else None
    checks.append(chk("pi model list: the images column of the model", "no", col or "no line for the model",
                      None if row is None else col == "no", "output of pi --list-models for the source"))
    for name, lines, src in (("automatic vision", on, "wire log of the image run, vision on"), ("vision off", off, "wire log of the image run, vision off")):
        counts = [w.get("imageCount") for w in lines] if lines else []
        checks.append(chk("%s: imageCount of every wire line" % name, "0 in every line (≥ 1 line)",
                          "no wire log" if lines is None else ("no wire line" if not lines else "%d line(s): %s" % (len(lines), ", ".join(j(c) for c in counts))),
                          None if lines is None else (bool(lines) and all(c == 0 for c in counts)), src))
    txt = d["txt"].get("img", {}).get("image")
    hits = [ln.strip()[:200] for ln in screen_errors(txt, d["tool_out"].get("img") or [], d["sess"].get("img"))]
    checks.append(chk("automatic vision: error text on the image screen", "0 lines",
                      "no screen text" if txt is None else "%d lines" % len(hits) + "".join("\n" + h for h in hits[:8]),
                      None if txt is None else not hits, "image screen text"))
    ok = all(c["ok"] is True for c in checks)
    return checks, "image input not offered", "image input not offered" if ok else "see the checks"


def case_tool(d):
    turns = d["sess"].get("auto")
    log = d["log"]
    ran = "7" in log["sections"] or any("notes.txt" in (t.get("prompt") or "") for t in (turns or []))
    if turns is None or not ran:
        return None
    src = "session file of the base model run"
    flat = [a for t in turns for a in t["assistants"]]
    calls, call_at = [], None
    for i, a in enumerate(flat):
        for tc in a["tools"]:
            args = tc.get("arguments") if isinstance(tc.get("arguments"), dict) else {}
            if tc.get("name") == "read" and str(args.get("path", "")).endswith("notes.txt"):
                calls.append(tc)
                call_at = i if call_at is None else call_at
    all_calls = [tc for a in flat for tc in a["tools"]]
    later = [a["text"] for a in flat[call_at + 1:]] if call_at is not None else []
    # The compare ignores the letter case. "Pineapple-7781" also shows the tool round trip; the case is not a spelling test.
    hit_m = next((m for m in (re.search(r"pineapple-7781", t, re.I) for t in later) if m), None)
    hit = hit_m.string if hit_m else None
    checks = [
        chk("tool call read with a path that ends with notes.txt", "≥ 1 call: read {path: …notes.txt}",
            "%d matching call(s); all tool calls: %s" % (len(calls), j(all_calls) if all_calls else "none"), bool(calls), src),
        chk("a later assistant text contains PINEAPPLE-7781 (any letter case)", "PINEAPPLE-7781 in the text, any letter case",
            ("%s in the text: %s" % (hit_m.group(0), clean(hit)[:100])) if hit else ("no later assistant text with PINEAPPLE-7781" if calls else "no tool call before the text"),
            bool(hit) if calls else False, src),
    ]
    return checks, "read notes.txt, PINEAPPLE-7781", ("read notes.txt" if calls else "no read call") + (", PINEAPPLE-7781" if hit else ", no PINEAPPLE-7781")


CASE_FN = {"panel": case_panel, "auto": case_auto, "customize": case_customize, "edit": case_edit,
           "fixed": case_fixed, "image": case_image, "tool": case_tool}


def case_status(checks):
    """Return (status, passed, counted, missing). status: pass / fail / partial / notrun."""
    counted = [c for c in checks if c["ok"] != "info"]
    passed = sum(1 for c in counted if c["ok"] is True)
    failed = sum(1 for c in counted if c["ok"] is False)
    missing = sum(1 for c in counted if c["ok"] is None)
    if failed:
        st = "fail"
    elif counted and missing == len(counted):
        st = "notrun"
    elif missing:
        st = "partial"
    else:
        st = "pass"
    return st, passed, len(counted), missing


def run_cases(d):
    res = {}
    for cid, _ in CASES:
        try:
            r = CASE_FN[cid](d)
        except Exception as ex:  # a broken input must not stop the page
            r = ([chk("the check ran", "no exception", "%s: %s" % (type(ex).__name__, ex), False, "build script")], "?", "check stopped")
        if r is None:
            res[cid] = None
        else:
            checks, hexp, hact = r
            res[cid] = {"checks": checks, "exp": hexp, "act": hact, "status": case_status(checks)}
    return res


# ---------------------------------------------------------------- pictures
def picture_case(role, name):
    if role == "auto":
        if name == "panel":
            return "panel"
        if name.startswith("auto-"):
            return "auto"
        return {"tool": "tool", "customize": "customize"}.get(name, "auto")
    return {"adapt": "edit" if name == "edit" else "customize", "fixcfg": "fixed", "fixed": "fixed",
            "img": "image", "imgoff": "image", "imgback": "image"}.get(role, "auto")


def essential(pics):
    """The reduced set: panel, each auto level, one adaptive, edit, fixed, image, tool."""
    keep, seen = [], set()
    for role, name, path in pics:
        key = None
        if role == "auto" and (name in ("panel", "tool") or name.startswith("auto-")):
            key = (role, name)
        elif role == "adapt" and name.startswith("adaptive-"):
            key = "adaptive"
        elif role == "adapt" and name == "edit":
            key = "edit"
        elif role == "fixed" and name.startswith("fixed-"):
            key = "fixed"
        elif role == "img" and name == "image":
            key = "image"
        if key and key not in seen:
            seen.add(key)
            keep.append((role, name, path))
    return keep


_SVG_IDS = set()
_TEXT_RE = re.compile(r'(<text\b[^>]*?textLength=")([\d.]+)("[^>]*>)([^<]*)(</text>)')


def _fix_text(m):
    old = m.group(4)
    new = clean(old).replace("<", "&lt;")                             # the old text has no "<"; a label must show as text
    if new == old:
        return m.group(0)
    n_old, n_new = len(html.unescape(old)) or 1, len(html.unescape(new))
    return "%s%.1f%s%s%s" % (m.group(1), float(m.group(2)) * n_new / n_old, m.group(3), new, m.group(5))


def inline_svg(path):
    svg = read_text(path)
    if not svg or "<svg" not in svg:
        return '<p class="muted">The picture file has no SVG content.</p>'
    svg = svg[svg.index("<svg"):]                                     # drop the XML prolog and the doctype
    svg = re.sub(r"<!--.*?-->", "", svg, flags=re.S)
    svg = re.sub(r"@font-face\s*\{.*?\}", "", svg, flags=re.S)          # no external font
    svg = _TEXT_RE.sub(_fix_text, svg)                                  # mask paths, keep the column width
    svg = re.sub(r"(<title>)(.*?)(</title>)", lambda m: m.group(1) + clean(m.group(2)).replace("<", "&lt;") + m.group(3), svg, flags=re.S)
    prefixes = set(re.findall(r"terminal-\d+", svg))
    for p in sorted(prefixes):
        if p in _SVG_IDS:                                               # same id set in an earlier picture
            n = 1
            while "%s-u%d" % (p, n) in _SVG_IDS:
                n += 1
            new = "%s-u%d" % (p, n)
            svg = re.sub(re.escape(p) + r"(?!\d)", new, svg)
            _SVG_IDS.add(new)
        else:
            _SVG_IDS.add(p)
    return svg


# ---------------------------------------------------------------- HTML
CSS = """
:root{--bg:#fbfbfa;--fg:#1c1d1f;--muted:#666b73;--line:#d9dbdf;--card:#ffffff;--code:#f1f2f4;--pass:#17703a;--fail:#b3261e;--warn:#8a5a00;--link:#0b57b8;--shot:#292929;--focus:#0b57b8}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#16181b;--fg:#e6e7e9;--muted:#9aa0a8;--line:#353a41;--card:#1d2024;--code:#24282d;--pass:#5fd08a;--fail:#ff8a80;--warn:#e6b455;--link:#8ab4f8;--shot:#292929;--focus:#8ab4f8;color-scheme:dark}}
:root[data-theme="dark"]{--bg:#16181b;--fg:#e6e7e9;--muted:#9aa0a8;--line:#353a41;--card:#1d2024;--code:#24282d;--pass:#5fd08a;--fail:#ff8a80;--warn:#e6b455;--link:#8ab4f8;--shot:#292929;--focus:#8ab4f8;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.page{max-width:1500px;margin:0 auto;padding-block:20px 80px;padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px));overflow-wrap:anywhere}
h1{font-size:1.5rem;margin:0 0 4px}h2{font-size:1.25rem;margin:44px 0 6px;padding-top:14px;border-top:2px solid var(--line)}
h3{font-size:1.05rem;margin:26px 0 6px}h4{font-size:.95rem;margin:16px 0 4px}
p{margin:6px 0}a{color:var(--link)}.muted{color:var(--muted)}
a:focus-visible,summary:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:2px}
.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:6px;background:var(--card);margin:8px 0}
table{border-collapse:collapse;width:100%;font-size:.88rem;font-variant-numeric:tabular-nums}
th,td{padding:5px 9px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{background:var(--code);font-weight:600;white-space:nowrap}tr:last-child td{border-bottom:0}
td.mono,pre,code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.8rem}
td.mono{white-space:pre-wrap;word-break:break-word;min-width:9em}
pre{margin:0;padding:10px;background:var(--code);overflow-x:auto;white-space:pre;border-radius:6px;max-width:100%;overflow-wrap:normal}
.pass{color:var(--pass);font-weight:600}.fail{color:var(--fail);font-weight:600}.notrun,.info{color:var(--muted)}.partial{color:var(--warn);font-weight:600}
.sum td{min-width:8.5em;overflow-wrap:normal}
.sum td a{text-decoration:none;color:inherit;display:block}.sum td a:hover{text-decoration:underline}
.sum small{display:block;color:var(--muted);font-weight:400}
.totals{font-size:1rem;margin:10px 0}.banner{border-left:4px solid var(--warn);padding:6px 10px;background:var(--code);margin:8px 0}
details{margin:8px 0;min-width:0;max-width:100%}summary{cursor:pointer;color:var(--link)}
.shot{overflow-x:auto;max-width:100%;border:1px solid var(--line);border-radius:6px;margin:6px 0 16px;background:var(--shot)}
.shot svg{display:block;width:100%;min-width:1000px;height:auto}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(460px,100%),1fr));gap:14px}
.cols>div{min-width:0}
"""
MARK = {True: ('pass', '✓ pass'), False: ('fail', '✗ fail'), None: ('notrun', 'not run'), 'info': ('info', 'information')}


def table(headers, rows, cls=""):
    h = "".join("<th>%s</th>" % x for x in headers)
    return '<div class="wrap"><table class="%s"><thead><tr>%s</tr></thead><tbody>%s</tbody></table></div>' % (cls, h, "".join(rows))


def summary_cell(tag, cid, res):
    if res is None:
        return '<td class="notrun">not run</td>'
    st, passed, counted, missing = res["status"]
    href = "#%s-%s" % (tag if tag == "other" else aid(tag), cid)
    body = "%s = %s" % (e(res["exp"]), e(res["act"])) if st != "notrun" else "not run"
    if st == "pass":
        mark, sub = "✓", "%d/%d checks" % (passed, counted)
    elif st == "fail":
        mark, sub = "✗", "%d/%d checks, %d fail" % (passed, counted, counted - passed - missing)
        if res["exp"] == res["act"]:
            body = "see the checks"
    elif st == "partial":
        mark, sub = "partial", "%d/%d checks, %d not run" % (passed, counted, missing)
    else:
        mark, sub = "", "no data"
    return '<td class="%s"><a href="%s">%s %s<small>%s</small></a></td>' % (st, href, body, mark, sub)


def checks_table(checks):
    rows = []
    for c in checks:
        cls, text = MARK[c["ok"]]
        rows.append('<tr><td>%s</td><td class="mono">%s</td><td class="mono">%s</td><td class="%s">%s</td><td class="muted">%s</td></tr>'
                    % (e(c["name"]), e(c["expected"]), e(c["actual"]), cls, text, e(c["source"])))
    return table(["Check", "Expected", "Actual", "Result", "Source"], rows)


def wire_block(d):
    out = []
    for role, rname in ROLES:
        if role not in d["wire"]:
            continue
        lines = d["wire"][role]
        out.append("<h4>Wire log of the %s</h4>" % e(rname))
        if not lines:
            out.append('<p class="muted">%s</p>' % ("No wire log file." if lines is None else "The wire log has no line."))
            continue
        rows = []
        for w in lines:
            req = w.get("request") or {}
            rows.append("<tr>" + "".join('<td class="mono">%s</td>' % e(x) for x in [
                w.get("time", ""), w.get("piModel", ""), w.get("thinkingLevel", ""), w.get("messageCount", ""),
                w.get("imageCount", ""), w.get("toolCount", ""), req.get("model", ""), j(kwargs_of(req)),
                "absent" if req.get("reasoning_effort") is None else j(req.get("reasoning_effort")), fmt_sampling(sampling_of(req))]) + "</tr>")
        out.append(table(["Time (UTC)", "piModel", "Level", "Messages", "Images", "Tools", "request.model",
                          "chat_template_kwargs", "Top-level reasoning_effort", "Sampling"], rows))
        out.append("<details><summary>Raw wire lines (%d)</summary><pre>%s</pre></details>"
                   % (len(lines), e("\n".join(json.dumps(w, ensure_ascii=False) for w in lines))))
    return "".join(out) or '<p class="muted">not run</p>'


def server_block(d):
    if d["server"] is None:
        return '<p class="muted">server lines not collected</p>'
    kind, lines, chat, _ = server_facts(d)
    name = {"nginx": "nginx access log of the desktop", "lmstudio": "LM Studio server log", "omlx": "oMLX server log"}.get(kind, kind)
    out = ["<p>%d line(s) from the %s for the time window of the run. %d line(s) are chat requests.</p>" % (len(lines), e(name), len(chat))]
    if chat:
        out.append("<pre>%s</pre>" % e("\n".join(chat)))
    out.append("<details><summary>All server lines (%d)</summary><pre>%s</pre></details>" % (len(lines), e("\n".join(lines))))
    return "".join(out)


def session_block(d):
    out = []
    for role, rname in ROLES:
        if role not in d["sess"]:
            continue
        turns = d["sess"][role]
        out.append("<h4>Session file of the %s</h4>" % e(rname))
        rows = []
        for t in turns or []:
            for a in t["assistants"]:
                tools = "; ".join("%s %s" % (tc.get("name"), j(tc.get("arguments"))) for tc in a["tools"]) or "none"
                rows.append("<tr>" + "".join('<td class="mono">%s</td>' % e(x) for x in [
                    clean(t.get("prompt") or "")[:60], a.get("level") or "", a.get("model") or "", a["thinking"],
                    clean(a["text"])[:100], tools, "" if a.get("out") is None else a["out"]]) + "</tr>")
        if not rows:
            out.append('<p class="muted">%s</p>' % ("No session file." if turns is None else "The session file has no assistant message."))
        else:
            out.append(table(["Prompt (first 60 characters)", "Level", "Model", "Thinking characters",
                              "Text (first 100 characters)", "Tool calls", "Output tokens"], rows))
    return "".join(out) or '<p class="muted">not run</p>'


def pictures_block(d, reduced):
    pics = [(role, name, path) for role, _ in ROLES for name, path in sorted(d["svg"].get(role, {}).items())]
    shown = essential(pics) if reduced else pics
    out, by_case = [], {}
    for role, name, path in shown:
        by_case.setdefault(picture_case(role, name), []).append((role, name, path))
    for cid, cname in CASES:
        for role, name, path in by_case.get(cid, []):
            out.append('<h4 id="%s-pic-%s-%s">%s — screen "%s" of the %s</h4>' % (aid(d["tag"]), role, aid(name)[4:], e(cname), e(name), e(ROLE_NAME[role])))
            out.append('<div class="shot">%s</div>' % inline_svg(path))
            txt = d["txt"].get(role, {}).get(name)
            if txt:
                out.append("<details><summary>The same screen as text</summary><pre>%s</pre></details>" % e(txt.rstrip()))
    if reduced and len(shown) < len(pics):
        out.append('<p class="muted">The page limit is 14 MB. %d of %d pictures of this model are shown. The other pictures stay in the evidence folder.</p>'
                   % (len(shown), len(pics)))
    return "".join(out) or '<p class="muted">No picture.</p>'


def model_section(d, res, reduced):
    tag = d["tag"]
    title = "%s/%s" % (d["provider"] or "?", d["model"] or "?")
    out = ['<h2 id="%s">%s — %s</h2>' % (aid(tag), e(tag), e(title))]
    log = d["log"]
    fam = d["family"] or ("none" if d["exp"] else "no expected values")
    out.append('<p class="muted">Family for the expected values: %s. Start: %s. End: %s.</p>'
               % (e(fam), e(log["start"] or "not recorded"), e(log["end"] or "not recorded")))
    if d.get("why_not_run"):
        out.append('<div class="banner">This row did not run. Reason: %s</div>' % e(d["why_not_run"]))
    if not log["present"]:
        out.append('<div class="banner">The run log is absent. Checks that need the run log show "not run".</div>')
    elif not log["end"]:
        out.append('<div class="banner">The run log has no end line. The run was in progress or stopped when the page was built. Later cases can be incomplete.</div>')
    for cid, cname in CASES:
        r = res[cid]
        out.append('<h3 id="%s-%s">%s — %s</h3>' % (aid(tag), cid, e(tag), e(cname)))
        if r is None:
            out.append('<p class="notrun">not run</p>')
            if cid == "image":
                out.append(first_try_note(tag))
            continue
        st, passed, counted, missing = r["status"]
        label = {"pass": "✓ pass", "fail": "✗ fail", "partial": "partial", "notrun": "not run"}[st]
        out.append('<p><span class="%s">%s</span> — %d of %d checks pass, %d fail, %d not run.</p>'
                   % (st, label, passed, counted, counted - passed - missing, missing))
        out.append(checks_table(r["checks"]))
        if cid == "image":
            out.append(first_try_note(tag))
    out.append('<h3 id="%s-telemetry">%s — telemetry</h3>' % (aid(tag), e(tag)))
    out.append('<div class="cols"><div><h4>(a) Wire lines from pi</h4>%s</div><div><h4>(b) Server log lines</h4>%s<h4>(c) Session file facts</h4>%s</div></div>'
               % (wire_block(d), server_block(d), session_block(d)))
    if log["present"]:
        out.append("<details><summary>Run log (raw)</summary><pre>%s</pre></details>" % e(log["raw"].rstrip()))
    out.append('<h3 id="%s-pictures">%s — pictures</h3>' % (aid(tag), e(tag)))
    out.append(pictures_block(d, reduced))
    return "".join(out)


def first_try_note(tag):
    """A note about an earlier image run of the tag. Empty when no such run exists."""
    folder = os.path.join(EV_FIRST, tag + "-img")
    if not os.path.isdir(folder):
        return ""
    turns = parse_sessions(folder) or []
    first = next((a for t in turns for a in t["assistants"]), None)
    if first is None:
        answer = "no assistant message in the session file"
    else:
        answer = clean(first["text"]).strip()[:300] or "an empty text"
    return ('<p class="banner">First attempt: the model answered <code>%s</code>. '
            'The run was done a second time; the result above is the second run.</p>' % e(answer))


def other_cases():
    """The live cases that are not for one model. Input: the folder 'other' in the evidence folder."""
    res, extra = {}, {}
    rd = lambda name: read_text(os.path.join(EV_OTHER, name))
    # A + B: the model list
    txt = rd("list-models.txt")
    if txt is None:
        res["list"] = res["listonly"] = None
    else:
        rows = [ln.split() for ln in txt.splitlines() if len(ln.split()) >= 2 and ln.split()[0].lower() != "provider"]
        per = {}
        for r in rows:
            per[r[0]] = per.get(r[0], 0) + 1
        bad = ["%s %s" % (r[0], r[1]) for r in rows if NOT_CHAT_RE.search(r[1])]
        counts = ", ".join("%s %d" % (k, per[k]) for k in sorted(per)) or "no line"
        src = "output of the model list command"
        ca = [chk("models that are not chat models are absent from the model list",
                  "0 lines with asr, rerank, embed, tts, aligner or markitdown in the model column (≥ 1 line in the list)",
                  "%d such line(s) in %d line(s)%s. Lines per provider: %s" % (len(bad), len(rows), "".join("\n" + b for b in bad), counts),
                  bool(rows) and not bad, src)]
        res["list"] = (ca, "0 models that are not chat models", "%d (%s)" % (len(bad), counts))
        list_only = sorted(name for name, v in SOURCES.items() if isinstance(v, dict) and v.get("listOnly"))
        cb, shown = [], []
        for name in list_only:
            lines = [ln.rstrip() for ln in txt.splitlines() if ln.split()[:1] == [name]]
            shown += lines
            cb.append(chk("%s lists its models; no row runs on it" % name, "≥ 1 line that starts with %s" % name,
                          "%d line(s)" % len(lines), bool(lines), src))
        if not list_only:
            cb.append(chk("list-only sources (information)", "a source with the rule listOnly", "no source has this rule", "info", "test matrix"))
        res["listonly"] = (cb, "≥ 1 line for each list-only source", "%d line(s) for %d source(s)" % (len(shown), len(list_only)))
        extra["listonly"] = "<details><summary>Lines of the list-only sources (%d)</summary><pre>%s</pre></details>" % (len(shown), e("\n".join(shown)))
    # C: hidden row
    row = rd("hidden-row.txt")
    hid = RUN.get("hiddenModel") if isinstance(RUN.get("hiddenModel"), dict) else None
    pics = [n for n in ("hidden-row", "hidden-model") if os.path.isfile(os.path.join(EV_OTHER, n + ".svg"))]
    if hid is None:
        res["hidden"] = ([chk("hidden model (information)", "a hiddenModel entry in the test matrix", "no entry", "info", "test matrix")],
                         "no hidden model in the matrix", "no hidden model in the matrix")
    else:
        mid = str(hid.get("model"))
        rows_ = [re.sub(r"^[│\s]+|[│\s]+$", "", ln) for ln in (row or "").splitlines()]
        line = next((r for r in rows_ if re.match(r"^(›\s*)?" + re.escape(mid) + r" · hidden \(", r)), None)
        cc = [chk("the source panel row shows the hidden model", "a row '%s · hidden (<kind>)'" % mid,
                  "no screen text" if row is None else (line or "no such row"), None if row is None else bool(line),
                  "source panel screen text")]
        res["hidden"] = (cc, "%s · hidden" % mid, "%s · hidden" % mid if line else "no such row")
        h = []
        for n, cap in (("hidden-row", "source panel with the hidden row"), ("hidden-model", "model panel of the hidden model")):
            if n in pics:
                h.append('<h4>Screen: %s</h4><div class="shot">%s</div>' % (cap, inline_svg(os.path.join(EV_OTHER, n + ".svg"))))
                t = rd(n + ".txt")
                if t:
                    h.append("<details><summary>The same screen as text</summary><pre>%s</pre></details>" % e(t.rstrip()))
        extra["hidden"] = "".join(h)
    # D: the real config and the real pi settings did not change
    cfg = rd("real-config.txt")
    if cfg is None:
        res["realconfig"] = None
    else:
        lines = [ln.strip() for ln in cfg.splitlines() if " before: " in ln]
        bad = [ln for ln in lines if not ln.endswith("same: true")]
        src = "SHA-256 of the real files before the run and after the last pi session"
        cd = [chk("the real config file and the real pi settings file did not change",
                  "2 lines, each ends with 'same: true'", "%d line(s), %d different%s" % (len(lines), len(bad), "".join("\n" + b for b in bad)),
                  len(lines) == 2 and not bad, src)]
        res["realconfig"] = (cd, "2 files same", "%d of %d files same" % (len(lines) - len(bad), len(lines)))
        extra["realconfig"] = ("<pre>%s</pre><p>pi ran with a temporary agent folder. The lines show the first 12 characters of each hash.</p>" % e(cfg.rstrip()))
    # E: family data update
    upd, verbs = rd("families-update.txt"), rd("families-verbs.txt")
    if upd is None and verbs is None:
        res["families"] = None
    else:
        a_same, a_rej = "ALL SAME: true" in (upd or ""), "rejected: []" in (upd or "")
        v_upd = bool(re.search(r"Family data update: (updated|not-modified)", verbs or ""))
        ce = [chk("the typed command reports an update", "Family data update: updated (or not-modified)",
                  "no screen text" if verbs is None else next((ln.strip() for ln in verbs.splitlines() if "Family data update:" in ln), "no such line"),
                  None if verbs is None else v_upd, "screen text after /discover families update"),
              chk("the family data cache equals the family files on the main branch of the public repository", "ALL SAME: true and rejected: []",
                  "no compare text" if upd is None else "ALL SAME: true %s, rejected: [] %s" % ("found" if a_same else "not found", "found" if a_rej else "not found"),
                  None if upd is None else (a_same and a_rej), "compare of the family data cache with the family files on the main branch of the public repository (the compare text is below)")]
        res["families"] = (ce, "updated, ALL SAME: true, rejected: []", "%s, ALL SAME %s, rejected [] %s" % ("updated" if v_upd else "no update line", "true" if a_same else "not found", "found" if a_rej else "not found"))
        extra["families"] = "".join("<h4>%s</h4><pre>%s</pre>" % (cap, e(t.rstrip())) for cap, t in
                                    (("Compare of the cache with the family files on the main branch of the public repository", upd), ("Screen text after the family data command", verbs)) if t)
    # F to I: the cases of the llama-swap members (the engines on the desktop)
    swap_srcs = [name for name, v in SOURCES.items() if isinstance(v, dict) and v.get("swapMember")]
    members = sorted({str(SOURCES[name]["swapMember"]) for name in swap_srcs})
    back = RUN.get("swapBack") if isinstance(RUN.get("swapBack"), dict) else None
    want_run = j([{"member": str(back.get("member")), "state": "ready"}]) if back else "?"
    # The engine members: the default member and each swapMember. llama-swap can run other members (an embedding
    # model, a speech model). They are not part of this test and can start or stop during a run. Each check
    # compares only the engine members of a /running answer. The page shows the raw answers.
    engines = [str(m) for m in RUN.get("engineMembers") or sorted(set(members) | ({str(back.get("member"))} if back else set()))]

    def engine_part(text):
        """The engine members of one raw /running answer, as canonical JSON. None when the text is no JSON list."""
        v = _loads(text)
        if not isinstance(v, list):
            return None
        return j(sorted((x for x in v if isinstance(x, dict) and str(x.get("member")) in engines), key=lambda x: str(x.get("member"))))

    def ignored(*texts):
        names = sorted({str(x.get("member")) for t in texts for x in (_loads(t) or []) if isinstance(x, dict) and str(x.get("member")) not in engines})
        return ("<p>The checks compare only the engine members (%s). They ignore these members of the raw answers: %s. "
                "These are other llama-swap models. They are not part of this test and they can start or stop during a run.</p>"
                % (e(", ".join(engines)), e(", ".join(names) or "none")))
    pre = lambda cap, t: "<h4>%s</h4><pre>%s</pre>" % (e(cap), e((t or "").rstrip() or "no line")) if t is not None else ""
    none_info = lambda what: ([chk("llama-swap members (information)", "a source with the rule swapMember", what, "info", "test matrix")], "no member", "no member")
    # F: pi starts with all sources while llama.cpp runs. No engine may start.
    win, before, after, ngx = rd("noswap.txt"), rd("noswap-before.json"), rd("noswap-after.json"), rd("noswap-nginx.log")
    if not swap_srcs:
        res["noswap"] = none_info("no source has this rule")
    elif win is None:
        res["noswap"] = None
    else:
        b_, a_ = (before or "").strip(), (after or "").strip()
        hits = [ln for ln in (ngx or "").splitlines() if ln.strip()]
        starts = next((ln.split(":", 1)[1].strip() for ln in win.splitlines() if ln.startswith("pi starts")), "?")
        eb, ea, rsrc = engine_part(b_), engine_part(a_), "GET /running of llama-swap, engine members only (%s)" % ", ".join(engines)
        cf = [chk("/running before the first pi start: of the engine members, only the default member is ready", want_run, eb or "no answer", eb is not None and eb == want_run, rsrc),
              chk("/running after the last pi start of the window: the engine members are the same", eb or "no answer", ea or "no answer", eb is not None and eb == ea, rsrc),
              chk("nginx access log: request lines of /upstream/(%s)/ in the window (%s pi starts)" % ("|".join(members), starts), "0 lines",
                  "the log was not read" if ngx is None else "%d line(s)" % len(hits) + "".join("\n" + h[:200] for h in hits[:8]),
                  None if ngx is None else not hits, "nginx access log of the desktop, read through SSH")]
        shown = []
        for name in sorted(swap_srcs):
            lines = [" ".join(r) for r in list_rows(rd("noswap-list-%s.txt" % name), name)]
            shown += lines
            cf.append(chk("%s is registered from its cache: pi lists its models while its member does not run" % name, "≥ 1 line that starts with %s" % name,
                          "%d line(s)" % len(lines), bool(lines), "output of pi --list-models %s in the window" % name))
        okf = all(c["ok"] is True for c in cf)
        res["noswap"] = (cf, "engine members same, 0 /upstream lines", "engine members same, 0 /upstream lines" if okf else "see the checks")
        extra["noswap"] = (pre("Window", win) + ignored(b_, a_) + pre("/running before (raw answer)", before) + pre("/running after (raw answer)", after)
                           + pre("nginx lines of /upstream/(%s)/ in the window" % "|".join(members), ngx)
                           + "<details><summary>Cached model lists of the member sources (%d lines)</summary><pre>%s</pre></details>" % (len(shown), e("\n".join(shown))))
    # G: the registered context window of each member row equals the loaded value that the engine reports
    swap_rows = [r for r in RUN.get("rows") or [] if isinstance(r, dict) and r.get("source") in swap_srcs]
    if not swap_srcs:
        res["context"] = none_info("no source has this rule")
    elif not swap_rows:
        res["context"] = ([chk("rows of a llama-swap member (information)", "a member row in the run", "no member row is in this run", "info", "row list of the run")],
                          "no member row", "no member row")
    else:
        cg, hg, shown = [], [], []
        for r in swap_rows:
            tag, src, model = str(r.get("tag")), str(r.get("source")), str(r.get("model"))
            eng_txt = rd("context-%s.engine.json" % tag)
            eng = _loads((eng_txt or "").strip().splitlines()[-1]) if (eng_txt or "").strip() else None
            eng = eng if isinstance(eng, dict) else {}
            loaded = eng.get("loaded")
            has = isinstance(loaded, int) and not isinstance(loaded, bool)
            esrc = "engine %s %s (field %s), read after the last chat of the row" % (rules_of(src).get("swapMember"), eng.get("endpoint") or "?", eng.get("field") or "?")
            cg.append(chk("%s: the engine reports a loaded context window for the model" % tag, "a number", j(loaded) if eng else "no engine answer",
                          (True if has else False) if eng_txt is not None else None, esrc))
            lrow = next((x for x in list_rows(rd("context-%s.list.txt" % tag), src) if x[1] == model), None)
            col = lrow[2] if lrow and len(lrow) >= 3 else None
            cg.append(chk("%s: the context column of the pi model list = the loaded value" % tag, "%s (%s tokens)" % (fmt_tokens(loaded), j(loaded)) if has else "the loaded value",
                          col or "no line for the model", (col == fmt_tokens(loaded)) if (has and lrow) else (None if eng_txt is None else False),
                          "output of pi --list-models %s, at the same time" % src))
            ex = _read_json(os.path.join(EV_OTHER, "context-%s.expected.json" % tag))
            ex = ex if isinstance(ex, dict) else None
            cg.append(chk("%s: the context window from the code of the extension = the loaded value" % tag, j(loaded) if has else "the loaded value",
                          "no expected values" if ex is None else "%s (%s)" % (j(ex.get("contextWindow")), ex.get("contextWindowSource")),
                          (ex.get("contextWindow") == loaded) if (has and ex) else (None if eng_txt is None else False), "expected values from the code of the extension, computed at the same time"))
            cg.append(chk("%s: maximum context window that the engine reports (information)" % tag, "not registered", j(eng.get("max")), "info", esrc))
            hg.append("%s %s" % (tag, col or "?"))
            shown.append("%s engine: %s\n%s pi list: %s" % (tag, (eng_txt or "no file").strip(), tag, " ".join(lrow) if lrow else "no line"))
        okg = all(c["ok"] in (True, "info") for c in cg)
        res["context"] = (cg, "registered = loaded", ", ".join(hg) if okg else "see the checks")
        extra["context"] = pre("Engine answer and pi model list line of each row", "\n".join(shown))
    # H: the pi model list of an engine has no id that is not a chat model
    hid_srcs = sorted(name for name in swap_srcs if SOURCES[name].get("notChatIds"))
    if not hid_srcs:
        res["enginehidden"] = none_info("no source has the rule notChatIds")
    else:
        ch, parts, n_bad = [], [], 0
        for name in hid_srcs:
            rx = re.compile(str(SOURCES[name]["notChatIds"]), re.I)
            ids_txt = rd("engine-ids-%s.json" % name)
            ids = _loads(ids_txt) if ids_txt else None
            listed = [r[1] for r in list_rows(rd("list-%s.txt" % name), name)]
            bad = [m for m in listed if rx.search(m)]
            n_bad += len(bad)
            ch.append(chk("%s: the pi model list has no id that is not a chat model" % name, "0 ids that match %s (≥ 1 line in the list)" % rx.pattern,
                          "%d such id(s) in %d line(s)%s" % (len(bad), len(listed), "".join("\n" + b for b in bad)), bool(listed) and not bad,
                          "output of pi --list-models %s (%s)" % (name, "live list" if isinstance(ids, list) else "list from the cache; the engine did not run")))
            if isinstance(ids, list):
                eng_bad = [m for m in ids if rx.search(str(m))]
                ch.append(chk("%s: the engine lists such ids, thus the check above can fail" % name, "≥ 1 such id in the engine list",
                              "%d of %d engine id(s): %s" % (len(eng_bad), len(ids), ", ".join(eng_bad[:12])), bool(eng_bad), "GET /v1/models of the engine"))
                keep = sorted(str(m) for m in ids if not rx.search(str(m)))
                diff = sorted(set(keep) ^ set(listed))
                ch.append(chk("%s: the other engine ids and the pi model list (information)" % name, "%d id(s)" % len(keep),
                              "%d id(s) in the pi list; different: %s" % (len(listed), ", ".join(diff) or "none"), "info", "GET /v1/models of the engine; pi model list"))
                parts.append(pre("Engine ids of %s that match the pattern" % name, "\n".join(eng_bad)))
            else:
                ch.append(chk("%s: live engine list (information)" % name, "a row of this source in the run", "no row of this source ran; the engine did not start", "info", "row list of the run"))
            parts.append("<details><summary>pi model list of %s (%d lines)</summary><pre>%s</pre></details>" % (e(name), len(listed), e("\n".join(listed))))
        res["enginehidden"] = (ch, "0 ids that are not chat models", "%d" % n_bad)
        extra["enginehidden"] = "".join(parts)
    # I: llama.cpp is loaded again at the end
    sb = rd("swap-back.txt")
    if not swap_srcs or back is None:
        res["swapback"] = none_info("no source has this rule, or the matrix has no swapBack entry")
    elif sb is None:
        res["swapback"] = None
    else:
        last = next((ln[len("after: "):].strip() for ln in reversed(sb.splitlines()) if ln.startswith("after: ")), None)
        chat = next((ln for ln in sb.splitlines() if ln.startswith("chat: ")), None)
        ci = []
        if chat is not None:
            ci.append(chk("the swap-back chat to %s got an answer" % back.get("source"), "HTTP 200", chat, " HTTP 200 " in chat, "one plain chat to the swapBack source"))
        else:
            ci.append(chk("swap-back chat (information)", "a chat only when this run started an engine", sb.splitlines()[0] if sb.strip() else "no line", "info", "run script"))
        el = engine_part(last)
        ci.append(chk("/running at the end: of the engine members, only %s is ready" % back.get("member"), want_run, el or "no /running answer",
                      el is not None and el == want_run, "GET /running of llama-swap after the swap back, engine members only (%s)" % ", ".join(engines)))
        res["swapback"] = (ci, "%s ready" % back.get("member"), "%s ready" % back.get("member") if all(c["ok"] in (True, "info") for c in ci) else "see the checks")
        extra["swapback"] = ignored(last) + pre("Swap back (raw /running answers)", sb)
    out = {}
    for cid, _ in OTHER_CASES:
        r = res.get(cid)
        out[cid] = None if r is None else {"checks": r[0], "exp": r[1], "act": r[2], "status": case_status(r[0])}
    return out, extra


def other_section(ores, extra):
    out = ['<h2 id="other">Other live cases</h2><p class="muted">These cases are not for one model.</p>']
    for cid, cname in OTHER_CASES:
        r = ores[cid]
        out.append('<h3 id="other-%s">%s</h3>' % (cid, e(cname)))
        if r is None:
            out.append('<p class="notrun">not run</p>')
            continue
        st, passed, counted, missing = r["status"]
        label = {"pass": "✓ pass", "fail": "✗ fail", "partial": "partial", "notrun": "not run"}[st]
        out.append('<p><span class="%s">%s</span> — %d of %d checks pass, %d fail, %d not run.</p>'
                   % (st, label, passed, counted, counted - passed - missing, missing))
        out.append(checks_table(r["checks"]))
        out.append(extra.get(cid, ""))
    return "".join(out)


def method_section():
    items = "".join("<li>%s</li>" % e(x) for x in NOT_COVERED) or '<li class="muted">No item is recorded.</li>'
    return """<h2 id="method">Method</h2>
<ol>
<li>Each case runs in the real pi terminal interface. A tmux session holds the terminal. The test sends keys and reads the screen.</li>
<li>pi runs with a temporary agent folder that holds a copy of the config. The real config and the real pi settings are not written. Only this extension is loaded; no other pi extension runs.</li>
<li>The switch <code>PI_MODEL_DISCOVERY_WIRE_LOG</code> makes the extension write one JSON line for each request. The line holds the request body without the messages and the tools.</li>
<li>pi writes a session file for each run. The file holds each assistant message with its thinking text, its text and its tool calls.</li>
<li>The server log gives the server view of the same requests. The lines are a copy for the time window of the run.</li>
<li>Each picture is a capture of the terminal screen. The same screen is also saved as text.</li>
<li>Local paths in the captured text are replaced with labels: &lt;run folder&gt;, &lt;repo&gt; and &lt;local path&gt;/&lt;file name&gt;. The checks read the raw text.</li>
<li>This page compares the expected values with the values in these files. A script computes each "pass" and each "fail". Nobody edits the results by hand.</li>
<li>The expected wire values are computed from the family files and the server report by the code of the extension. A logic error of the level map shows in <code>npm test</code>, not here.</li>
<li>These checks do not use the code of the extension: reasoning text is absent at level off and present at the other levels, the image word, the tool call line, no error text in the server log or on the screen, and the wire lines of the adaptive alias equal the wire lines of the base model.</li>
</ol>
<h3>The cases</h3>
<ul>
<li><b>Panel</b>: open the model panel. Read the family line, the thinking line and the Vision row.</li>
<li><b>Automatic defaults</b>: send one coding prompt at each offered thinking level of the base model. Compare the wire line and the thinking characters in the session file.</li>
<li><b>Tool call</b>: ask the model to read a file with the read tool and to repeat the first line.</li>
<li><b>Customize</b>: copy the recommended presets to the model. Send the same prompt at each level of the adaptive alias.</li>
<li><b>Edit</b>: set the temperature of the preset for level off to 0.33. Send one prompt at level off.</li>
<li><b>Fixed alias</b>: show one preset as a fixed model. Send the prompt through the fixed alias.</li>
<li><b>Image</b>: send a picture with the word ZEBRA42. Then set vision to off and send the picture again. The compare of the word ignores the letter case. When the first answer has no ZEBRA42, the step runs one more time and the page shows the first answer too. A row with the matrix value image = not-offered has an engine with no image input: the case checks that pi registers no image input and sends no image.</li>
</ul>
<h3>The llama-swap members</h3>
<ul>
<li>The desktop runs llama-swap. Its members are llama.cpp (the default), Ollama and LM Studio. A request to <code>/upstream/&lt;member&gt;</code> starts that member and stops the others. <code>GET /running</code> shows the members that run and starts nothing. llama-swap can also run other members (an embedding model, a speech model). Each /running check compares only the engine members: the default member and the members of the matrix sources. The page shows the raw answers and names the members that a check ignores.</li>
<li>The rows of one member run together. The server lines of an Ollama row are the nginx access-log lines of <code>/upstream/ollama/v1/chat/completions</code>. The server lines of an LM Studio row come from the LM Studio server log. Both are read through SSH.</li>
<li><b>No engine swap at start</b>: pi starts many times with all sources while llama.cpp runs. The engine members of /running must stay the same, and the nginx log must have no <code>/upstream/</code> request line.</li>
<li><b>Context window</b>: after the last chat of a member row, the harness reads the loaded context window from the engine. The window that pi registers must be the same.</li>
<li><b>Engine list</b>: the pi model list of LM Studio has no embedding, speech or helper id.</li>
<li><b>Swap back</b>: one plain chat to the default source loads llama.cpp again. Of the engine members, /running must show only llama.cpp as ready.</li>
</ul>
<h3 id="not-covered">Not covered</h3>
<ul>%s</ul>""" % items


def run_tags():
    """The rows of the run, in the order of the matrix. run.json gives them."""
    return [str(r.get("tag")) for r in RUN.get("rows") or [] if isinstance(r, dict) and r.get("tag")]


def build(reduced):
    _SVG_IDS.clear()
    data = [load_tag(t) for t in run_tags()]
    results = [run_cases(d) for d in data]
    dates = sorted({d["log"]["start"][:10] for d in data if d["log"]["start"]})
    date = ", ".join(dates) if dates else "not recorded"
    tot = {"pass": 0, "fail": 0, "partial": 0, "notrun": 0}
    c_pass = c_fail = c_missing = 0
    rows = []
    for d, res in zip(data, results):
        cells = ['<td><a href="#%s"><b>%s</b><small>%s/%s</small></a></td>' % (aid(d["tag"]), e(d["tag"]), e(d["provider"] or "?"), e(d["model"] or "?"))]
        for cid, _ in CASES:
            r = res[cid]
            tot[r["status"][0] if r else "notrun"] += 1
            if r:
                c_pass += r["status"][1]
                c_missing += r["status"][3]
                c_fail += r["status"][2] - r["status"][1] - r["status"][3]
            cells.append(summary_cell(d["tag"], cid, r))
        rows.append("<tr>%s</tr>" % "".join(cells))
    ores, oextra = other_cases()
    for cid, _ in OTHER_CASES:
        r = ores[cid]
        tot[r["status"][0] if r else "notrun"] += 1
        if r:
            c_pass += r["status"][1]
            c_missing += r["status"][3]
            c_fail += r["status"][2] - r["status"][1] - r["status"][3]
    orow = '<tr><td><a href="#other"><b>Other live cases</b><small>all sources</small></a></td>%s</tr>' % "".join(
        summary_cell("other", cid, ores[cid]) for cid, _ in OTHER_CASES)
    totals = ("Totals: %d model run(s), %d cases (%d model cases and %d other live cases). %d pass, %d fail, %d partial, %d not run. "
              "Checks: %d pass, %d fail, %d not run." % (len(data), len(data) * len(CASES) + len(OTHER_CASES), len(data) * len(CASES),
                                                         len(OTHER_CASES), tot["pass"], tot["fail"], tot["partial"], tot["notrun"], c_pass, c_fail, c_missing))
    parts = ["<title>Model Discovery Live Evidence</title>\n",
             '<meta name="claude:viewport-fit-sides" content="cover">\n',
             "<style>%s</style>\n" % CSS,
             '<div class="page">\n',
             "<h1>model-discovery %s — live test evidence</h1>" % VERSION,
             '<p class="muted">Test date: %s. Page built: %s. Each cell shows "expected = actual". Select a cell to see its checks.</p>'
             % (e(date), datetime.datetime.now().strftime("%Y-%m-%d %H:%M")),
             table(["Model run"] + [c for _, c in CASES], rows, "sum") if rows else '<p class="notrun">The run has no row (the row list of the run is absent or empty). All cases: not run.</p>',
             table(["Other live cases"] + [c for _, c in OTHER_CASES], [orow], "sum"),
             '<p class="totals">%s</p>' % e(totals),
             '<p class="muted">"partial" = some checks of the case have no data and no check fails. Go to: <a href="#method">Method</a>, <a href="#not-covered">Not covered</a>.</p>']
    for d, res in zip(data, results):
        parts.append(model_section(d, res, reduced))
    parts.append(other_section(ores, oextra))
    parts.append(method_section())
    parts.append("\n</div>\n")
    return "".join(parts), data, results, ores, totals


def problems_of(tag, cases, res):
    """The checks of one row that fail or have no data, and the cases that did not run."""
    problems = []
    for cid, cname in cases:
        if res[cid] is None:
            problems.append({"status": "not run", "row": tag, "case": cname, "check": "the case ran",
                             "expected": "evidence files of the case", "actual": clean(NOT_RUN.get(tag) or "no evidence file")})
        for c in (res[cid] or {}).get("checks", []):
            if c["ok"] is False or c["ok"] is None:
                problems.append({"status": "fail" if c["ok"] is False else "not run", "row": tag, "case": cname, "check": c["name"],
                                 "expected": clean(c["expected"]), "actual": clean(c["actual"])})
    return problems


def row_report(tag):
    """--row: print the verdict of one row as one JSON line. run.sh shows it when the row ends."""
    if tag == "other":
        cases, res = OTHER_CASES, other_cases()[0]
    else:
        cases, res = CASES, run_cases(load_tag(tag))
    problems = problems_of(tag, cases, res)
    print(json.dumps({"row": tag, "ok": not problems,
                      "cases": [{"id": cid, "name": cname, "status": res[cid]["status"][0] if res[cid] else "notrun"}
                                for cid, cname in cases],
                      "problems": problems}, ensure_ascii=False))
    return 0 if not problems else 1


def main():
    if ROW is not None:
        return row_report(ROW)
    page, data, results, ores, totals = build(reduced=False)
    reduced = False
    if len(page.encode("utf-8")) > MAX_BYTES:
        page, data, results, ores, totals = build(reduced=True)
        reduced = True
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(page)
    # text report on stdout
    size = len(page.encode("utf-8"))
    sym = {"pass": "✓", "fail": "✗", "partial": "partial", "notrun": "not run"}
    print("%-16s" % "tag" + "".join("%-20s" % c for _, c in CASES))
    for d, res in zip(data, results):
        print("%-16s" % d["tag"] + "".join("%-20s" % (sym[res[c]["status"][0]] if res[c] else "not run") for c, _ in CASES))
    print("\n%-16s" % "other" + "".join("%-30s" % c for _, c in OTHER_CASES))
    print("%-16s" % "" + "".join("%-30s" % (sym[ores[c]["status"][0]] if ores[c] else "not run") for c, _ in OTHER_CASES))
    print("\n" + totals)
    print("\nevidence.html: %d bytes (%.2f MB)%s" % (size, size / 1048576.0, ", reduced picture set" if reduced else ""))
    print("\nFailing checks and checks with no data:")
    problems = []
    groups = [(d["tag"], CASES, res) for d, res in zip(data, results)] + [("other", OTHER_CASES, ores)]
    for tag, cases, res in groups:
        problems += problems_of(tag, cases, res)
    if not data:
        problems.append({"status": "not run", "row": "-", "case": "-", "check": "the run has rows", "expected": "≥ 1 row in the row list of the run", "actual": "no row"})
    for x in problems:
        print("- [%s] %s / %s / %s\n    expected: %s\n    actual:   %s" % (x["status"], x["row"], x["case"], x["check"], x["expected"], x["actual"]))
    if not problems:
        print("- none")
    cell = lambda r: r["status"][0] if r else "notrun"
    result = {
        "ok": not problems, "version": VERSION, "built": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), "totals": totals,
        "rows": {d["tag"]: {"source": d["provider"], "model": d["model"], "notRunReason": d.get("why_not_run"),
                            "cases": {cid: cell(res[cid]) for cid, _ in CASES}} for d, res in zip(data, results)},
        "other": {cid: cell(ores[cid]) for cid, _ in OTHER_CASES},
        "problems": problems,
    }
    with open(RESULT, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print("\nresult.json: %s" % ("all checks pass" if not problems else "%d problem(s)" % len(problems)))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())
