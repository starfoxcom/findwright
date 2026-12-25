"""The review gate's logic, shared by the routine and deep review workflows so
the workflow files stay the same for every project. Standard library and the
runner's `gh`, Python 3.8+. The workflows run the copy from the base branch.

    review_gate.py triage FILES [--incomplete] [--file .github/review-gate.yml]
        -> {"review": true|false}
    review_gate.py verdict --since TS (--tier routine --marker RE | --tier deep)
        -> {"verdict": "pass"|"block"|"missing", "line": ...[, "recovered": ...]}
        (reads the PR's comments as `gh api --paginate` prints them, on stdin)
    review_gate.py gate --state STATE [--triage T] [--routine R] [--escalated] [--deep D] [--order O]
        -> {"status", "conclusion", "title", "summary", "state"} for the "Review gate" check
    review_gate.py upsert --repo OWNER/NAME --sha HEAD [facts as for gate] [--note TEXT]
        -> the same, after setting the commit status and creating or updating the
           check on that commit (GH_TOKEN needs statuses: write and checks: write);
           --note is appended to the check's summary, and --order is required
           with --triage, --routine or --deep
    review_gate.py settings [--file .github/review-gate.yml] -> KEY=value lines
        (dots become underscores; runner_labels adds the runner as a JSON list)
    review_gate.py escalate FILES DIFF [--file .github/review-gate.yml]
        -> {"escalate": true|false, "paths": [...], "lines": [...]}, the
           project's own deep-review triggers met by the changed files (one
           per line in FILES) and the lines the diff in DIFF adds

The "Review gate" check carries its own state in its external_id, e.g.
"triage=reviewable;routine=pass;escalated=yes;deep=none;routine_by=0.0.0;deep_by=0.0.0"
(an empty one is the start state). Each review workflow reads it, sets the
facts it knows and writes back the result, so whichever finishes last has
every fact. T: reviewable|skip; R: pending|pass|block|missing|error;
D: none|pass|block|missing|error. --escalated only ever turns on: once a deep
review was asked for, it stays asked. A workflow that cannot tell a fact
leaves its option out, keeping the stored value.

The two workflows can write at the same moment, and a write carries the whole
state as its writer read it, so one can wipe the other's facts. Two rules make
that harmless:
  - Each tier's facts carry the --order of the step that wrote them,
    RUN.ATTEMPT.STEP (routine_by for triage and routine, deep_by for deep),
    compared as numbers, field by field. RUN is whatever makes the run that
    counts the newest within its tier: the routine workflow uses its run id,
    and the deep workflow uses moments in nanoseconds: its hold, the moment the
    hold job read the PR's head, and its verdict, the moment its review job
    joined the review group, since the run that joined last cancels the one in
    flight, raised above its own hold and the gate's stored deep_by so that
    another runner's clock cannot rank an earlier hold above it. The two tiers'
    stamps are never compared with each other. A write from an older run never
    replaces a newer run's facts, so a cancelled deep run cannot undo the run
    that replaced it.
  - After writing, upsert reads the check back twice, a few seconds apart, and
    writes again when its own facts are gone.

Every write also sets a commit status named "Review gate" to the same result,
before the check. A status GitHub refuses is sent once more without its
description; if that is refused too, the check is still written with the
verdict and the step fails after it. Once the read-back settles, the status
is set again from the check it read. A
second run on one head commit (a reopened PR) can leave the check in a check
suite the merge no longer counts, while the newest status for a name always
counts; a failing check of that name still blocks beside a passing status.
The status is written only once both review workflows grant statuses: write
on the default branch and on the base of each open pull request whose head is
the commit: a job without it cannot replace a status another job set, so
until then the check alone carries the result.

Every command prints one line; a bad argument prints {"error": ...} and exits 1.
"""

import base64
import bisect
import fnmatch
import json
import re
import subprocess
import sys
import time
from urllib.parse import quote

# Never reviewed: the review app refuses its token to a run whose copy of the
# review workflow differs from the default branch's, so a workflow-only PR has
# to pass as non-reviewable. Only that one workflow: claude.yml (whose edits
# leave the review workflow unchanged), any other workflow, and a script or action
# kept under .github/workflows/ are reviewed like any other file. A .yaml twin
# would run as a separate workflow, so it is reviewed too.
NEVER = re.compile(r"^\.github/workflows/claude-code-review\.yml$")
# Skipped only when every other path is Markdown, an image or a font that is
# not always reviewed. Always reviewed, whatever the file type, in every
# project: .github/scripts/, where a file Python loads before the standard
# library could run in the gate; .github/review-guide.md, the project's part
# of both review prompts; and a .claude/ folder at any depth and any
# CLAUDE.md, CLAUDE.local.md or AGENTS.md, the instructions and skills both review tiers
# load (Claude Code reads a subfolder's when it reads files there), and any
# REVIEW.md, the instructions a local or hosted Claude review follows. A project
# adds its own paths with `triage.always_review` in the gate settings. Matched
# in any case, as a case-insensitive checkout would place the file. Anything
# else gets a review: scripts, config, lockfiles, an SVG, which can carry
# script, and a .gitattributes or .lfsconfig.
SKIPPABLE = re.compile(r"\.(md|png|jpe?g|gif|webp|ico|ttf|otf|woff2?)$", re.I)
ALWAYS_REVIEWED = re.compile(r"^\.github/scripts/|^\.github/review-guide\.md$|(^|/)\.claude/"
                             r"|(^|/)(CLAUDE(\.local)?|AGENTS|REVIEW)\.md$", re.I)

# The files API stops at 3,000 entries: a listing that long may be cut short.
LISTING_CAP = 3000

GATE = "Review gate"
BOT = "claude[bot]"
# A deep verdict comment: the review action's finished tracking comment, or
# the comment the CLI run on the API credits posts under this heading.
DEEP_MARKER = re.compile(r"\A(\*\*Claude finished|## Deep review)")
# Bot comments that are never a routine verdict: the deep-review request and
# the review action's tracking comments ("Claude Code is working…" while it
# runs, "**Claude finished…**" or "**Claude encountered an error**" after),
# whose glyphs belong to other runs, and a deep review whose heading is
# written slightly off ("# Deep Review", "**Deep review**").
NOT_ROUTINE = re.compile(r"\A(@claude review this PR|\*\*Claude |Claude Code is working"
                         r"|[#*_\s]*deep review)", re.I)
GLYPHS = re.compile("🔴|🟢")
# A line that blocks wherever it sits. Each prefix reads a checkbox ("[ ]",
# "[x]") as one unit and any other non-letter as another, never both ways,
# so a long row of checkboxes cannot make the match backtrack.
# 1. A 🔴 after list, quote, table, heading or emphasis markup: "**🔴 …**",
#    "- 🔴 x", "1. 🔴 Blocking …". Prose naming a 🔴 keeps it in backticks.
RED_OPENER = re.compile(r"(?:\[[ xX]\]|(?!\[[ xX]\]|[`🔴🟢])[\W\d_])*🔴")
# 2. "Blocking" opening a line after the same markup, as written when the
#    glyph is dropped: "1. **Blocking** — …", "### Blocking issues", "_Blocking_".
BLOCKING = re.compile(r"(?:\[[ xX]\]|(?!\[[ xX]\]|[`🟢])[\W\d_])*(?:Blocking|BLOCKING)(?![^\W_])")
# 3. "Blocking" or a 🔴 right after a short label: up to 30 characters (a
#    code span or an escaped backslash, backtick or pipe counts as one; any
#    other backtick ends the label) ending in a colon, a dash or a 🔴. A 🔴 there always counts
#    ("**Verdict**: 🔴 must fix", "a.py:3 — 🔴race"). After a
#    colon any case of the word counts ("**Verdict:** blocking"). After a dash or a 🔴,
#    "Blocking" and "BLOCKING" always count ("- `a.py:1` — Blocking: x"),
#    and a lower-case "blocking" counts unless a word or a code span
#    follows it, which makes it an adjective in prose ("Change 3 — blocking
#    output", "— blocking `wait()`"); "— blocking finding" and "— blocking
#    issue" still count. A hyphen right after a letter or digit joins a
#    word ("Non-blocking: none") and ends no label.
_AFTER_LABEL = r"(?:(?![`🟢])[\W\d_])*"
# A word or a code span after the lower-case word, other than "finding" or
# "issue", even behind emphasis or a bracket ("— blocking **I/O**",
# "— blocking (sync) writes").
_ADJECTIVE = r"\s+[*_(\[~]*(?!(?i:findings?|issues?)(?![^\W_]))(?:[^\W_]|`)"
# A code span as _spans_out writes it, and a backslash as the rules that read
# spans take it: with the backslash, backtick or pipe after it as one unit,
# left to right, so a backtick _SPAN reaches is never an escaped one, and
# alone before any other character.
_SPAN = r"`[^`]+`"
_ESCAPE = r"\\[\\`|]|\\(?![\\`|])"
LABEL = re.compile(r"(?:" + _SPAN + "|" + _ESCAPE + r"|[^`🔴🟢\\]){0,30}?"
                   r"(?:[:：]" + _AFTER_LABEL + r"(?:(?i:Blocking)(?![^\W_])|🔴)"
                   r"|(?:[—–−]|(?<![^\W_])[-‐‑]|🔴)" + _AFTER_LABEL
                   + r"(?:🔴|(?:Blocking|BLOCKING)(?![^\W_])"
                   r"|(?i:blocking)(?![^\W_])(?!" + _ADJECTIVE + r")))")
# 4. A 🔴 opening a table cell, after spaces or emphasis: "| a.py:3 | 🔴 race |",
#    "race | 🔴 must fix" (the outer pipes are optional). On a line outside a
#    real table a cell takes a code span or a backslash escape whole, so a
#    pipe inside either ends no cell; rows of a real table split as below.
TABLE_RED = re.compile(r"(?:(?:" + _SPAN + "|" + _ESCAPE + r"|[^|`\\])*\|)*?[\s*_~]*🔴")
# A row of a real table splits as GitHub splits it: on every pipe no backslash
# escapes, code spans included, before any span is read. So in a table a 🔴
# opening a cell blocks even after a pipe inside backticks ("| a.py `x | 🔴 race` |").
_ROW_PIECE = re.compile(r"\\.|\||[^\\|]+|\\")
_RED_CELL = re.compile(r"[\s*_~]*🔴")
_DELIMITER_CELL = re.compile(r"\s*:?-+:?\s*")
# One quote or list marker a table inside container blocks sits behind
# ("> - > | a | b |"). A line is read with 0 to _MAX_DEPTH of them dropped,
# each reading beside the others, since GitHub keeps some as cell text
# ("> 2. | b" after a paragraph line): dropping one only ever adds table rows.
_MARKER = re.compile(r"[ \t]*(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])[ \t]+)")
_MAX_DEPTH = 16


def _cells(line):
    """A table row's cells: split on each unescaped pipe, with one pipe at
    either end of the row taken as its edge rather than an empty cell."""
    pieces = _ROW_PIECE.findall(line.strip())
    if pieces[:1] == ["|"]:
        pieces = pieces[1:]
    if len(pieces) > 1 and pieces[-1] == "|":
        pieces = pieces[:-1]
    cells, cell = [], ""
    for piece in pieces:
        if piece == "|":
            cells.append(cell)
            cell = ""
        else:
            cell += piece
    cells.append(cell)
    return cells


def _table_rows(lines, headers=None):
    """The indexes of the lines GitHub renders as table rows: a header row
    right above a delimiter row ("|---|:--:|") with as many cells, then
    every line after them up to the first blank one. `headers` gives each
    line's other readings, any of which may be the header."""
    rows, i = set(), 1
    while i < len(lines):
        delimiter = _cells(lines[i])
        header = headers[i - 1] if headers else [lines[i - 1]]
        if ("|" in lines[i] and lines[i - 1].strip() and all(_DELIMITER_CELL.fullmatch(c) for c in delimiter)
                and any(len(_cells(reading)) == len(delimiter) for reading in header)):
            rows.add(i - 1)
            i += 1
            while i < len(lines) and lines[i].strip():
                rows.add(i)
                i += 1
        i += 1
    return rows


def _readings(line):
    """The line as written, then with each further leading marker dropped."""
    out, pos = [line], 0
    while len(out) <= _MAX_DEPTH:
        marker = _MARKER.match(line, pos)
        if not marker:
            break
        pos = marker.end()
        out.append(line[pos:])
    return out


def _table_cells(lines):
    """The cells of every table row, by line index, in all its readings. A
    delimiter and body rows are read with the same number of markers dropped
    from each line (or all it has); the header may be any reading of its line,
    since a lazy continuation line carries fewer markers than the rows below."""
    readings = [_readings(line) for line in lines]
    rows = set()
    for depth in range(max(map(len, readings), default=1)):
        copy = [reading[min(depth, len(reading) - 1)] for reading in readings]
        rows |= _table_rows(copy, readings)
    return {index: [cell for reading in readings[index] for cell in _cells(reading)] for index in rows}


# One piece of a line for _spans_out: an escape, a run of backticks, other
# text, or a backslash that escapes nothing.
_TOKEN = re.compile(r"\\[\\`|]|`+|[^\\`]+|\\")


def _spans_out(line):
    """The line in the one form the label and table rules read: each code
    span rewritten as `x`, so they never read a pipe, colon or glyph inside
    a span of any length, and every other backtick escaped, so it can never
    pair with one. Read left to right as CommonMark reads it: a backslash
    escapes the backslash, backtick or pipe after it, and a run of backticks
    opens a span that ends at the next run of the same length; a run with no
    such closer is literal."""
    starts = {}
    for run in re.finditer(r"`+", line):
        starts.setdefault(run.end() - run.start(), []).append(run.start())
    out, pos = [], 0
    while pos < len(line):
        token = _TOKEN.match(line, pos).group()
        pos += len(token)
        if token[0] != "`":
            out.append(token)
            continue
        later = starts.get(len(token), [])
        k = bisect.bisect_left(later, pos)
        if k < len(later):
            out.append("`x`")
            pos = later[k] + len(token)
        else:
            out.append("\\`" * len(token))
    return "".join(out)


# The verdict is the last line, under the review action's footer. Only lines
# that say nothing are skipped: a rule line, or an optional rule then pieces
# joined by "·" or "•", each empty or one item after an optional "branch:":
# a job or branch link on GitHub, or a branch name in a code span (no space
# or other character git refuses in a branch name). A lone item needs a
# "branch:" or "[View job]" in front ("[View job](…) · Branch: [`b`](…)",
# "--- · `b`"). Any words on a trailing line make it the last line.
FOOTER_RULE = re.compile(r"(?:-{3,}|\*{3,}|_{3,})")
_BRANCH = r"[^`\s~^:?*\[\\\]🔴🟢]{1,200}"
FOOTER_ITEM = re.compile(r"(?:[Bb]ranch:?\s*)?(?:\[(?:View job|`?%s`?)\]\(https://github\.com/"
                         r"[\w.-]+/[\w.-]+/(?:tree|actions/runs)/[^\s)🔴🟢]*\)|`%s`)" % (_BRANCH, _BRANCH))
FOOTER_LONE = re.compile(r"[Bb]ranch|\[View job\]")


def _footer(line):
    rest = line.strip()
    rule = FOOTER_RULE.match(rest)
    if rule:
        rest = rest[rule.end():].strip()
    if not rest:
        return True
    parts = re.split("[·•]", rest)
    return (all(not p.strip() or FOOTER_ITEM.fullmatch(p.strip()) for p in parts)
            and (len(parts) > 1 or bool(FOOTER_LONE.match(rest))))
# A quoted line ("> 🟢 LGTM") is someone else's verdict, never this one.
VERDICT_LINE = re.compile(r"[\s#*_]*(?:🔴|🟢)")
# The one passing verdict line: any other words after the 🟢 ("🟢 LGTM with
# caveats", "🟢 All clear on hooks") are a verdict the binary rule forbids.
PASS_LINE = re.compile(r"[\s#*_]*🟢[\s*_]*LGTM[\s*_.]*")
VERDICTS = ("pass", "block", "missing", "error")
STATE_VALUES = {
    "triage": ("reviewable", "skip"),
    "routine": ("pending",) + VERDICTS,
    "escalated": ("no", "yes"),
    "deep": ("none",) + VERDICTS,
}
START_STATE = {"triage": "reviewable", "routine": "pending", "escalated": "no", "deep": "none",
               "routine_by": "0.0.0", "deep_by": "0.0.0"}
# The order field that stamps each tier's facts, and the form of an order.
OWNER = {"triage": "routine_by", "routine": "routine_by", "deep": "deep_by"}
ORDER = re.compile(r"[0-9]{1,20}\.[0-9]{1,4}\.[0-9]{1,2}")
# upsert reads its write back after each of these delays, and writes again when its
# facts are gone or a write went unanswered, at most WRITE_ROUNDS times in all.
SETTLE_SECONDS = (3, 10)
WRITE_ROUNDS = 3
# Seconds before each repeat of a read GitHub failed to answer.
RETRY_SECONDS = (2, 5)

DEFAULTS = {
    "checks": "one", "runner": "ubuntu-latest",
    "routine.model": "claude-sonnet-5-6", "routine.effort": "medium", "routine.max_turns": "120",
    "routine.fallback_model": "claude-opus-5-5", "routine.fallback_effort": "high",
    "deep.model": "claude-opus-5-6", "deep.effort": "high", "deep.max_turns": "120",
    "deep.fallback_model": "claude-opus-5-5", "deep.fallback_effort": "high",
    "fallback.model": "claude-opus-5-5", "fallback.effort": "high",
    "prescreen.dir": "", "prescreen.attribution": "on",
    "escalate.auto": "on", "escalate.paths": "", "escalate.patterns": "", "reviewer.allowed_tools": "",
    "triage.always_review": "",
}
SECTIONS = {k.split(".")[0] for k in DEFAULTS if "." in k}
# A tier's own backup, when its file leaves it out, follows the shared one.
TIER_FALLBACK = {"%s.fallback_%s" % (t, k): "fallback." + k for t in ("routine", "deep") for k in ("model", "effort")}
_LABEL = r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}"
_GLOB = r"[A-Za-z0-9._/*?-]{1,200}"
_TOOL = r"(?:Bash\([^\"'`$\\(),\n]{1,200}\)|Read|Grep|Glob)"
CHECKS = {
    "checks": re.compile(r"one|two"),
    "runner": re.compile(r"%s(?:, *%s){0,7}" % (_LABEL, _LABEL)),
    "model": re.compile(r"[a-z0-9][a-z0-9.-]{0,63}"),
    "effort": re.compile(r"low|medium|high|xhigh|max"),
    "max_turns": re.compile(r"[1-9][0-9]{0,2}"),
    # A folder in the repo, relative, with no `..` part.
    # The first character is no `-`, so no tool reads the value as an option.
    "dir": re.compile(r"|(?!(?:.*/)?\.\.(?:/|$))[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}"),
    "paths": re.compile(r"|%s(?:, *%s){0,49}" % (_GLOB, _GLOB)),
    "always_review": re.compile(r"|%s(?:, *%s){0,49}" % (_GLOB, _GLOB)),
    # Any Python regex up to 500 characters; settings() also compiles it.
    "patterns": re.compile(r"[^\n]{0,500}"),
    "allowed_tools": re.compile(r"|%s(?:, *%s){0,19}" % (_TOOL, _TOOL)),
    "attribution": re.compile(r"on|off"),
    "auto": re.compile(r"on|off"),
}
CHECKS["fallback_model"], CHECKS["fallback_effort"] = CHECKS["model"], CHECKS["effort"]


class GateError(Exception):
    pass


def triage(paths, incomplete=False, always_review=""):
    """Whether a diff with these changed paths gets an AI review.
    `always_review` is the project's `triage.always_review` setting."""
    if incomplete or len(paths) >= LISTING_CAP:
        return True
    globs = _globs(always_review)
    return any(not NEVER.search(p) and (ALWAYS_REVIEWED.search(p) or _glob_match(p, globs)
                                        or not SKIPPABLE.search(p)) for p in paths)


def _globs(setting):
    return [g.strip().casefold() for g in setting.split(",") if g.strip()]


def _glob_match(path, globs):
    """A path setting's match: any case, `*` crosses folders, and a glob
    ending in `/` covers the folder."""
    return any(fnmatch.fnmatchcase(path.casefold(), g + "*" if g.endswith("/") else g) for g in globs)


def _comments(text):
    """Every comment in `gh api --paginate` output, which prints one JSON array per page."""
    decoder, out, i = json.JSONDecoder(), [], 0
    while True:
        while i < len(text) and text[i].isspace():
            i += 1
        if i == len(text):
            return out
        page, i = decoder.raw_decode(text, i)
        if not isinstance(page, list):
            raise GateError("the comments are not a JSON list")
        out.extend(page)


def _bot_bodies(text, since):
    return [c.get("body") or "" for c in _comments(text)
            if isinstance(c, dict) and (c.get("user") or {}).get("login") == BOT
            and (c.get("created_at") or "") >= since]


def _pick(bodies, tier, marker):
    """The newest comment of `tier`. A routine comment carries `marker`, its
    heading: a comment without one is never taken for the routine verdict,
    since deep runs and requests post glyphs into the same thread. It is never
    a deep comment, even one quoting the routine review, nor a request or
    tracking comment that names the heading."""
    if tier == "deep":
        found = [b for b in bodies if DEEP_MARKER.search(b)]
    else:
        found = [b for b in bodies if marker.search(b) and not DEEP_MARKER.search(b)
                 and not NOT_ROUTINE.search(b)]
    return found[-1] if found else None


def _early(lines):
    """The first line that blocks wherever it sits, with how it blocks: "red"
    for a 🔴 (RED_OPENER, TABLE_RED, a 🔴 opening a cell of a real table, or
    a LABEL that matched through its 🔴),
    "word" for a "Blocking" (BLOCKING, LABEL); None when no line does."""
    table = _table_cells(lines)
    for index, line in enumerate(lines):
        plain = _spans_out(line)
        if RED_OPENER.match(line) or TABLE_RED.match(plain):
            return line, "red"
        if any(_RED_CELL.match(cell) for cell in table.get(index, ())):
            return line, "red"
        if BLOCKING.match(line):
            return line, "word"
        label = LABEL.match(plain)
        if label:
            return line, ("red" if label.group().endswith("🔴") else "word")
    return None


def _line(body):
    """The verdict line: the last line under the action's footer, which must
    open with 🔴 or 🟢; any 🔴 on it blocks, and a 🟢 passes only as
    PASS_LINE. A line that blocks wherever it sits (RED_OPENER, TABLE_RED,
    BLOCKING, LABEL) blocks whatever the verdict line says:
    a 🟢 after it ("once fixed, this is 🟢 LGTM", a "🟢 All clear on X"
    heading) must not pass it, and the glyph is what gets dropped. With any
    other last line, a 🔴 on the last line holding a glyph blocks; otherwise
    the verdict is missing: a bare "LGTM", or "Verdict = Blocking" under a
    "🟢 All clear on X" heading, never passes."""
    lines = body.splitlines()
    glyph = any("🔴" in l or "🟢" in l for l in lines)
    green = any("🟢" in l for l in lines)
    early = _early(lines)
    while lines and _footer(lines[-1]):
        lines.pop()
    last = lines[-1].strip() if lines else ""
    if VERDICT_LINE.match(last) and "🔴" in last:
        return "block", last, "glyph"
    if early:
        line, how = early
        # A 🔴 line outranks a 🟢 line only where one exists; otherwise the 🔴
        # is the verdict as written.
        if how == "red":
            return "block", line.strip(), ("red-over-glyph" if green else "glyph")
        return "block", line.strip(), ("word-over-glyph" if glyph else "word")
    if VERDICT_LINE.match(last):
        return ("pass" if PASS_LINE.fullmatch(last) else "block"), last, "glyph"
    # No verdict line, but the last line holding a glyph holds a 🔴 ("Verdict:
    # 🔴 the writer races", then a closing remark): a block, never a missing
    # verdict, which would start a second deep review that could bury it.
    marked = [l for l in lines if "🔴" in l or "🟢" in l]
    if marked and "🔴" in marked[-1]:
        return "block", marked[-1].strip(), "glyph"
    return "missing", "", ""


def verdict(text, since, tier, marker=None):
    """The verdict in the bot's newest comment of `tier` posted at or after
    `since`. A block read from a "Blocking" line, or from a 🔴 line in a
    comment that also holds a 🟢, adds `recovered`."""
    body = _pick(_bot_bodies(text, since), tier, re.compile(marker, re.I) if marker else None)
    if body is None:
        return {"verdict": "missing", "line": ""}
    result, line, how = _line(body)
    out = {"verdict": result, "line": line}
    if how == "word":
        out["recovered"] = "no 🔴/🟢 line; a line opening with Blocking"
    elif how == "word-over-glyph":
        out["recovered"] = "a line opening with Blocking outranks the 🟢 line"
    elif how == "red-over-glyph":
        out["recovered"] = "a 🔴 line outranks the 🟢 line"
    return out


def _check(status, conclusion, title, summary):
    return {"status": status, "conclusion": conclusion, "title": title, "summary": summary}


FAILED = {
    "block": ("Blocked by the {} review", "The {} review found something to fix. Fix it on the PR branch and push."),
    "missing": ("No {} verdict", "The {} review finished without a 🟢 or 🔴 line. Re-run it."),
    "error": ("The {} review errored", "No {} review attempt ran to the end. Re-run it."),
}


NO_DEEP_RUN = " If no deep run is alive, ask again with a comment starting with `@claude review this PR`."


def _failed(result, tier):
    title, summary = FAILED[result]
    return _check("completed", "failure", title.format(tier), summary.format(tier))


def decide(triage_result, routine=None, escalated=False, deep=None):
    """The "Review gate" check from everything known so far. Both review
    workflows call this with the same facts, so whichever finishes last
    writes the full answer. Fails closed: anything but a clean pass from
    every tier that ran, or was asked for, blocks the merge."""
    if deep not in (None, "pass"):
        return _failed(deep, "deep")
    if triage_result == "skip":
        if deep == "pass":
            return _check("completed", "success", "Deep review 🟢",
                          "The diff has no reviewable files and the deep review passed.")
        if escalated:
            return _check("in_progress", None, "Deep review in progress",
                          "A deep review was asked for on a diff with no reviewable files." + NO_DEEP_RUN)
        return _check("completed", "success", "No review needed", "The diff has no reviewable files.")
    if routine == "pending":
        return _check("in_progress", None, "Routine review in progress", "Waiting for the routine review's verdict.")
    if routine == "block" and escalated and deep is None:
        # Both verdicts land before the check settles, so every finding is fixed in one round.
        return _check("in_progress", None, "Blocked by the routine review; deep review in progress",
                      "The routine review found something to fix and asked for a deep review; its verdict follows."
                      + NO_DEEP_RUN)
    if routine != "pass":
        return _failed(routine, "routine")
    if deep == "pass":
        return _check("completed", "success", "Routine and deep reviews 🟢", "Both review tiers passed.")
    if escalated:
        return _check("in_progress", None, "Deep review in progress",
                      "The routine review passed and asked for a deep review." + NO_DEEP_RUN)
    return _check("completed", "success", "Routine review 🟢",
                  "The routine review passed and asked for no deep review.")


def parse_state(text):
    """The gate state stored in the check's external_id; empty is the start state."""
    state = dict(START_STATE)
    for part in filter(None, text.split(";")):
        key, _, value = part.partition("=")
        if key in OWNER.values():
            ok = ORDER.fullmatch(value)
        else:
            ok = value in STATE_VALUES.get(key, ())
        if not ok:
            raise GateError("bad gate state: " + part)
        state[key] = value
    return state


def _order(text):
    return tuple(int(p) for p in text.split("."))


def gate(state_text, triage=None, routine=None, escalated=False, deep=None, order=None):
    """Set the facts this workflow knows on the stored state, then decide.
    With `order`, a tier's facts are set only when no newer run wrote them."""
    state = parse_state(state_text)
    if order is not None and not ORDER.fullmatch(order):
        raise GateError("--order must be RUN.ATTEMPT.STEP, three numbers")
    for key, value in (("triage", triage), ("routine", routine), ("deep", deep)):
        if value is None:
            continue
        _choice(value, STATE_VALUES[key], "--" + key)
        if order is not None:
            if _order(order) < _order(state[OWNER[key]]):
                continue
            state[OWNER[key]] = order
        state[key] = value
    if escalated:
        state["escalated"] = "yes"
    check = decide(state["triage"], state["routine"], state["escalated"] == "yes",
                   None if state["deep"] == "none" else state["deep"])
    check["state"] = ";".join("%s=%s" % (k, state[k]) for k in START_STATE)
    return check


class Unanswered(GateError):
    """A call that ended in a server error, or with no HTTP status at all as a dropped
    connection does, so whether a write landed is unknown. Any other failure is GitHub's
    answer, which repeating the call would not change."""


def _call_error(message):
    status = re.search(r"HTTP (\d{3})", message)
    return (GateError if status and not status.group(1).startswith("5") else Unanswered)(message)


def _gh_read(path):
    """One GitHub API read, repeated while GitHub fails to answer it."""
    for delay in RETRY_SECONDS:
        try:
            return _gh(path)
        except Unanswered:
            time.sleep(delay)
    return _gh(path)


def _gh(path, method="GET", body=None):
    """One GitHub API call. A write goes through here and is never simply repeated: by the time a
    failed answer arrives, another workflow may have written the same check."""
    cmd = ["gh", "api", path, "-X", method] + (["--input", "-"] if body is not None else [])
    r = subprocess.run(cmd, input=json.dumps(body).encode("utf-8") if body is not None else None,
                       capture_output=True)
    if r.returncode:
        raise _call_error("gh api %s %s failed: %s" % (method, path, r.stderr.decode("utf-8", "replace").strip()))
    return json.loads(r.stdout.decode("utf-8") or "null")


def check_body(check, note=""):
    """The Checks API body for a gate decision."""
    body = {"status": check["status"], "external_id": check["state"],
            "output": {"title": check["title"], "summary": (check["summary"] + " " + note).strip()}}
    if check["conclusion"]:
        body["conclusion"] = check["conclusion"]
    return body


def _newest(repo, sha):
    runs = _gh_read("repos/%s/commits/%s/check-runs?check_name=Review%%20gate&per_page=100" % (repo, sha))
    mine = [r for r in runs.get("check_runs", []) if r.get("name") == GATE]
    return max(mine, key=lambda r: r["id"]) if mine else None


STATUS_STATE = {"success": "success", "failure": "failure", None: "pending"}
WORKFLOWS = (".github/workflows/claude-code-review.yml", ".github/workflows/claude.yml")


def _open_pulls(repo):
    """Every open pull request, a page of 100 at a time. The list of a commit's pull
    requests leaves out open ones once the commit is on the default branch."""
    pulls, page = [], 1
    while True:
        batch = _gh_read("repos/%s/pulls?state=open&per_page=100&page=%d" % (repo, page))
        pulls += batch
        if len(batch) < 100:
            return pulls
        page += 1


def _branches(repo, sha):
    """The branches whose workflows must grant statuses: write before a status is
    written: the default branch and the base of each open pull request whose
    head is `sha`."""
    return {_gh_read("repos/%s" % repo)["default_branch"]} | {
        pull["base"]["ref"] for pull in _open_pulls(repo) if pull["head"]["sha"] == sha}


def _workflow(repo, path, branch):
    found = _gh_read("repos/%s/contents/%s?ref=%s" % (repo, path, quote(branch, safe="")))
    return base64.b64decode(found["content"]).decode("utf-8")


def _statuses_ready(repo, sha):
    """Whether both review workflows grant statuses: write on every branch `_branches`
    names for `sha`. A workflow missing on a branch counts as not."""
    try:
        texts = [_workflow(repo, path, branch) for branch in _branches(repo, sha) for path in WORKFLOWS]
        return all(re.search(r"^\s*statuses:\s*write\s*$", text, re.M) for text in texts)
    except (GateError, KeyError, TypeError, ValueError) as error:
        if "(HTTP 404)" in str(error):
            return False
        raise GateError("could not read whether the review workflows may set the commit status: %s" % error)


def _status_description(title):
    """The check title as a status description: GitHub refuses characters above
    U+FFFF there (the verdict emoji) and descriptions past 140 characters."""
    return " ".join("".join(c for c in title if ord(c) <= 0xFFFF).split())[:140]


def _has_gate_status(repo, sha):
    """Whether the commit already carries a status of the gate's name, on any page.
    A failed lookup counts as none, so the status is left as it is and the check still
    carries the verdict. It prints a warning, except in a job without the statuses
    permission, which never wrote one."""
    page = 1
    try:
        while True:
            batch = _gh_read("repos/%s/commits/%s/statuses?per_page=100&page=%d" % (repo, sha, page))
            if any(status.get("context") == GATE for status in batch):
                return True
            if len(batch) < 100:
                return False
            page += 1
    except (GateError, AttributeError, TypeError) as error:
        if "Resource not accessible by integration" in str(error):
            return False
        print("::warning::Could not read the commit's statuses, so the Review gate status is left as it is: %s"
              % error, file=sys.stderr)
        return False


def _set_status(repo, sha, check):
    """Sets the commit status of the gate's name to the check's result. A job without
    statuses: write all the same gets a warning instead of a failed gate."""
    body = {"state": STATUS_STATE[check["conclusion"]], "context": GATE,
            "description": _status_description(check["title"])}
    try:
        _gh("repos/%s/statuses/%s" % (repo, sha), "POST", body)
    except Unanswered:
        raise
    except GateError as error:
        if "Resource not accessible by integration" in str(error):
            print("::warning::The Review gate commit status was not set: this job lacks statuses: write",
                  file=sys.stderr)
            return
        # GitHub takes a status with no description, so a refused description
        # cannot leave the status behind the check.
        print("::warning::The Review gate commit status was refused; sending it without a description",
              file=sys.stderr)
        body.pop("description")
        _gh("repos/%s/statuses/%s" % (repo, sha), "POST", body)


def _write(repo, sha, note, facts, sets_status):
    """Decides the check from a fresh read plus `facts` and writes the result, the commit
    status first. Returns the decision and, when GitHub failed to answer the check's write,
    that error: reading the check back tells whether it landed."""
    current = _newest(repo, sha)
    check = gate((current or {}).get("external_id") or "", **facts)
    # The check carries the verdict, so a refused status write never keeps it
    # from being written; the step still fails afterwards.
    refused = unanswered = None
    if sets_status:
        try:
            _set_status(repo, sha, check)
        except Unanswered:
            # A failed answer can take long enough for another workflow to write the check.
            current = _newest(repo, sha)
            check = gate((current or {}).get("external_id") or "", **facts)
        except GateError as error:
            refused = error
    body = check_body(check, note)
    try:
        if current:
            _gh("repos/%s/check-runs/%d" % (repo, current["id"]), "PATCH", body)
        else:
            _gh("repos/%s/check-runs" % repo, "POST", dict(body, name=GATE, head_sha=sha))
    except Unanswered as error:
        unanswered = error
    if refused:
        raise refused
    return check, unanswered


def _holds(current, facts):
    """Whether the check still has this write's facts, or a newer run's
    facts for the same tier."""
    if current is None:
        return False
    state = parse_state(current.get("external_id") or "")
    if facts.get("escalated") and state["escalated"] != "yes":
        return False
    for key in OWNER:
        if facts.get(key) is None:
            continue
        stored, mine = _order(state[OWNER[key]]), _order(facts["order"])
        if stored < mine or (stored == mine and state[key] != facts[key]):
            return False
    return True


def _settled(repo, sha, facts):
    """The check once it kept `facts` through every read-back, or None when they were gone."""
    for delay in SETTLE_SECONDS:
        time.sleep(delay)
        current = _newest(repo, sha)
        if not _holds(current, facts):
            return None
    return current


def upsert(repo, sha, note="", **facts):
    """Decide from the gate check's stored state plus `facts`, then write the
    result back to the check on `sha`, creating it on the first call. Reads
    it back, and starts over from a fresh read while another workflow's write
    wiped the facts or GitHub failed to answer a write."""
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise GateError("upsert needs --repo OWNER/NAME and a 40-character --sha")
    if facts.get("order") is None and any(facts.get(k) is not None for k in OWNER):
        raise GateError("upsert needs --order with --triage, --routine or --deep")
    # Looked up before the check is read, so slow answers never age the state a write is decided
    # from; a lookup that fails is raised once the check carries the verdict. A status already
    # there is written whenever it exists, so it never keeps a result this run did not reach.
    unread = None
    try:
        sets_status = _statuses_ready(repo, sha) or _has_gate_status(repo, sha)
    except GateError as error:
        sets_status, unread = False, error
    for _ in range(WRITE_ROUNDS):
        check, unanswered = _write(repo, sha, note, facts, sets_status)
        current = _settled(repo, sha, facts)
        if current is None:
            continue
        if unread:
            raise unread
        try:
            # Another writer's check can land between this one's status and
            # check, so the status is set once more from the check as it settled.
            if sets_status:
                _set_status(repo, sha, gate(current.get("external_id") or ""))
            return check
        except Unanswered as error:
            unanswered = error
    raise unanswered or GateError("another workflow kept overwriting the Review gate; re-run this job")


def settings(text):
    """KEY=value pairs from review-gate.yml: top-level keys and one level of
    nesting, `#` comments. Unknown keys and bad values are errors, never ignored."""
    values, section, given = dict(DEFAULTS), None, set()
    for n, raw in enumerate(text.splitlines(), 1):
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        m = re.fullmatch(r"( *)([a-z_]+):\s*(.*)", line)
        if not m:
            raise GateError("review-gate.yml line %d: expected `key: value`" % n)
        indent, key, value = m.groups()
        if not indent and not value:
            if key not in SECTIONS:
                raise GateError("review-gate.yml line %d: %s needs a value" % (n, key) if key in DEFAULTS
                                else "review-gate.yml line %d: unknown section %s" % (n, key))
            section = key
            continue
        name = "%s.%s" % (section, key) if indent else key
        if indent and section is None:
            raise GateError("review-gate.yml line %d: indented key outside a section" % n)
        if name not in DEFAULTS:
            raise GateError("review-gate.yml line %d: unknown setting %s" % (n, name))
        value = value.strip()
        # One matching pair of outer quotes, never more: a regex may start or
        # end with a quote of its own.
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        elif value[:1] in ("\"", "'"):
            # An opening quote with no partner: a `#` inside quotes cut the
            # value short, and keeping the rest would change its meaning.
            raise GateError("review-gate.yml line %d: unbalanced quote in %s (a `#` starts a comment)" % (n, name))
        if not CHECKS[name.split(".")[-1]].fullmatch(value) or not _compiles(name, value):
            raise GateError("review-gate.yml line %d: bad value for %s: %s" % (n, name, value))
        values[name] = value
        given.add(name)
        section = section if indent else None
    for name, shared in TIER_FALLBACK.items():
        if name not in given:
            values[name] = values[shared]
    return values


def _compiles(name, value):
    if name != "escalate.patterns":
        return True
    try:
        re.compile(value)
    except re.error:
        return False
    return True


HUNK = re.compile(r"@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@")
# Bindwright's bind record stores the template text of every bound file, which
# a project's own patterns match, so its lines stay out of the pattern scan;
# `escalate.paths` can still name it. Under `diff.noprefix` a file at
# `b/.bindwright/pristine.json` writes the record's own header, so a PR that
# changes that path gets every line scanned.
BIND_RECORD = ".bindwright/pristine.json"


def added_lines(diff, paths=()):
    """The lines a unified diff adds, read hunk by hunk with the counts in
    each `@@` header, so an added line that starts with `++` (`++i;`) is never
    taken for a `+++` file header. Lines of the bind record are left out,
    unless the changed `paths` hold a file whose header could pass for it."""
    skips_record = "b/" + BIND_RECORD not in paths
    added, old, new, path = [], 0, 0, None
    for line in diff.split("\n"):
        if old <= 0 and new <= 0:
            if line.startswith("+++ "):
                name = line[4:].rstrip("\r")
                path = name[2:] if name.startswith("b/") else name
            m = HUNK.match(line)
            if m:
                old, new = int(m.group(1) or 1), int(m.group(2) or 1)
            continue
        if line.startswith("+"):
            # One trailing CR is the file's CRLF ending, dropped so a
            # `$`-anchored pattern still matches; a CR inside the line stays.
            if not (skips_record and path == BIND_RECORD):
                added.append(line[1:-1] if line.endswith("\r") else line[1:])
            new -= 1
        elif line.startswith("-"):
            old -= 1
        elif not line.startswith("\\"):
            old, new = old - 1, new - 1
    return added


def escalate(paths, added, values):
    """The project's own deep-review triggers from review-gate.yml: paths that
    match an `escalate.paths` glob (any case; `*` crosses folders, and a glob
    ending in `/` covers the folder), and added diff lines that
    `escalate.patterns` finds. Returns what matched, so the pre-screen can
    name it. Nothing matches while `escalate.auto` is off: the project then
    asks for every deep review by hand."""
    if values["escalate.auto"] == "off":
        return {"escalate": False, "paths": [], "lines": []}
    globs = _globs(values["escalate.paths"])
    pattern = re.compile(values["escalate.patterns"]) if values["escalate.patterns"] else None
    hits = [p for p in paths if _glob_match(p, globs)]
    lines = [line for line in added if pattern.search(line)] if pattern else []
    return {"escalate": bool(hits or lines), "paths": hits, "lines": lines[:20]}


def _option(args, name, default=None):
    if name not in args:
        return default
    i = args.index(name) + 1
    if i == len(args):
        raise GateError(name + " needs a value")
    return args[i]


def _choice(value, allowed, name):
    if value not in allowed:
        raise GateError("%s must be one of %s" % (name, ", ".join(allowed)))
    return value


def run(argv):
    cmd, args = (argv[0], argv[1:]) if argv else ("", [])
    if cmd == "triage" and args:
        with open(args[0], encoding="utf-8") as fh:
            paths = [l.strip() for l in fh if l.strip()]
        values = _settings_file(args[1:])
        return {"review": triage(paths, "--incomplete" in args, values["triage.always_review"])}
    if cmd == "verdict":
        since = _option(args, "--since")
        tier = _choice(_option(args, "--tier"), ("routine", "deep"), "--tier")
        marker = _option(args, "--marker")
        if not since or (tier == "routine") != bool(marker):
            raise GateError("verdict needs --since, and --marker exactly when --tier is routine")
        # Bytes, not text: the verdict emoji must not depend on the runner's locale.
        return verdict(sys.stdin.buffer.read().decode("utf-8"), since, tier, marker)
    if cmd in ("gate", "upsert"):
        facts = {"triage": _option(args, "--triage"), "routine": _option(args, "--routine"),
                 "escalated": "--escalated" in args, "deep": _option(args, "--deep"),
                 "order": _option(args, "--order")}
        if cmd == "upsert":
            return upsert(_option(args, "--repo", ""), _option(args, "--sha", ""), _option(args, "--note", ""), **facts)
        if "--state" not in args:
            raise GateError("gate needs --state (an empty one is the start state)")
        return gate(_option(args, "--state"), **facts)
    if cmd == "settings":
        return _settings_file(args)
    if cmd == "escalate" and len(args) >= 2:
        values = _settings_file(args[2:])
        # Names decode strictly, as for triage: a name that is not UTF-8 fails
        # the command (one error line) rather than its printing.
        with open(args[0], encoding="utf-8") as fh:
            paths = [p for p in fh.read().split("\n") if p]
        # newline="": a carriage return inside an added line must stay in it,
        # not split it into a line with no "+" that the hunk walk skips.
        with open(args[1], encoding="utf-8", errors="replace", newline="") as fh:
            added = added_lines(fh.read(), paths)
        return escalate(paths, added, values)
    raise GateError("Usage: see the top of .github/scripts/review_gate.py")


def _settings_file(args):
    path = _option(args, "--file", ".github/review-gate.yml")
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except FileNotFoundError:
        text = ""
    return settings(text)


def main(argv):
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        result = run(argv)
    except (GateError, OSError, ValueError) as e:
        print(json.dumps({"error": str(e)}))
        return 1
    if argv and argv[0] == "settings":
        labels = [label.strip() for label in result["runner"].split(",")]
        lines = ["%s=%s" % (k.replace(".", "_"), v) for k, v in result.items()]
        print("\n".join(lines + ["runner_labels=" + json.dumps(labels)]))
    else:
        print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
