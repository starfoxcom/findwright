// FindWright's own hit rate. A run of searches scores when the session next opens a project file
// it had not opened before, within a few tool calls: a hit when a search of the run named it.
// Each session's figure is appended to .findwright/hits.jsonl; `assess` reads the
// misses back and says why they missed and what would help: a config change, or advice on the
// search call where the config has no setting.

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { find } from "./find.mjs";
import { fileIncludes, linesOf } from "./lines.mjs";
import { absoluteOr, claudeConfigDir } from "./paths.mjs";
import { searchBudget, sessionPattern } from "./query.mjs";
import {
  checkOwnFolder, configChangedAt, globFilter, readConfig, readText, realInside, unindexable, UNREADABLE,
} from "./store.mjs";
import { estimateSaving, helperTranscripts, mergeGroups, searchGroups } from "./savings.mjs";

const SEARCH_TOOL = /^mcp__findwright__(find|search)$/;
const REGEX_TOOL = "mcp__findwright__search";
// The last line of an answer `search` wrote in full: "No matches." or an indented hit, context or
// note line. A cut-short note, or a result the harness replaced or shortened, ends otherwise.
const COMPLETE_ANSWER_END = /^(No matches\.| {2}\S.*)$/;
// The most lines a Read returns when it is given no limit.
const READ_LINES = 2000;
// One line of a Read's result: its line number, a tab or an arrow, then the line's text.
const READ_LINE = /^\s*(\d+)[\t→](.*)$/;
const OPEN_TOOLS = { Read: "file_path", Edit: "file_path", Write: "file_path", MultiEdit: "file_path" };
// A Write makes the file, and no search can name a file before it exists.
const SCORED_OPENS = new Set(["Read", "Edit", "MultiEdit"]);
const WINDOW = 8;
const ANSWER_BYTES = 65536;
export const DEFAULT_GOAL = 90;
const SESSIONS_BEFORE_ASSESS = 3;

/**
 * Every transcript of the CLI sessions that run in `root`, from `projects/` in Claude Code's config
 * folder. FINDWRIGHT_TRANSCRIPTS replaces the folder that holds them, for tests.
 */
export function transcriptsOf(root) {
  const slug = resolve(root).replace(/[^A-Za-z0-9]/g, "-");
  const folder = absoluteOr(process.env.FINDWRIGHT_TRANSCRIPTS, join(claudeConfigDir(), "projects", slug));
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((f) => f.endsWith(".jsonl")).map((f) => join(folder, f));
}

/** The newest transcript of the CLI session that runs in `root`. */
export function newestTranscript(root) {
  const files = transcriptsOf(root);
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

// The text of a tool's result: a string as it is, or an array's text parts. Any other shape, such
// as the object a Read leaves in `toolUseResult`, holds no text.
function textOf(value) {
  if (Array.isArray(value)) return value.map((part) => part?.text ?? "").join("\n");
  return typeof value === "string" ? value : "";
}

// The session's tool calls in order, each with its result text, whether a result was recorded and
// whether it is an error,
// the time it was made (whole epoch milliseconds, or null when the row has no readable timestamp)
// and the id of the model response that made it. A helper's transcript holds only side-chain rows,
// so `helper` keeps them. Calls come only from assistant rows and results only from user rows:
// other rows, such as a later copy of a request, can repeat a result blanked to a placeholder.
// A tool run from inside a script leaves `content` empty, with its answer in the row's
// `toolUseResult`.
function calls(transcript, { helper = false } = {}) {
  const seq = [];
  const results = new Map();
  const failed = new Set();
  // Most transcripts never call FindWright; one scan of the bytes skips parsing them.
  if (!fileIncludes(transcript, "mcp__findwright__")) return seq;
  for (const line of linesOf(transcript)) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.isSidechain && !helper) continue;
    const at = Math.floor(Date.parse(row.timestamp));
    const time = Number.isSafeInteger(at) ? at : null;
    for (const part of row.message?.content ?? []) {
      if (part?.type === "tool_use" && row.type === "assistant") {
        seq.push({
          id: part.id, name: part.name, input: part.input ?? {}, at: time, response: row.message.id ?? null,
        });
      }
      if (part?.type === "tool_result" && row.type === "user") {
        results.set(part.tool_use_id, textOf(part.content) || textOf(row.toolUseResult));
        if (part.is_error) failed.add(part.tool_use_id);
      }
    }
  }
  return seq.map((c) => ({
    ...c, result: results.get(c.id) ?? "", answered: results.has(c.id), failed: failed.has(c.id),
  }));
}

// A path relative to the repo that stays inside it: outside one starts with `..`, or is still
// absolute when it sits on another drive.
const isInsideRepo = (rel) => !rel.startsWith("..") && !isAbsolute(rel);

// Git Bash writes a Windows drive path as `/p/Repos/x`, and Claude Code's file tools take it.
const GIT_BASH_DRIVE = /^\/([a-zA-Z])(?=\/)/;
const driveForm = (path) => (process.platform === "win32"
  ? path.replace(GIT_BASH_DRIVE, (_, drive) => `${drive.toUpperCase()}:`) : path);

const relativeTo = (root, path) => {
  const rel = relative(resolve(root), resolve(root, driveForm(path))).replaceAll("\\", "/");
  return isInsideRepo(rel) ? rel : null;
};

// The line a search's answer opens with when it ran in a catalogued repo, naming that repo's folder.
const REPO_LINE = /^In .+? at (.+); its paths are relative to that folder\.$/;

// The folder a search ran in: the session's repo, or the catalogued repo its answer names; null
// for a search of another repo whose answer names none, such as one that failed.
function searchRoot(search, root) {
  // A null `repo` is left out, as the server reads it.
  if (search.input.repo == null) return root;
  const line = search.result.split("\n").slice(0, 2).find((l) => REPO_LINE.test(l));
  return line ? REPO_LINE.exec(line)[1] : null;
}

// Where an opened file sits, as `{ root, path, searches }`: in the session's repo or in a
// repo a search of the run ran in, the innermost one holding it as git finds a repo, with the
// run's searches that ran there. Null when it is in neither.
function placeOfOpen(run, root, input) {
  const roots = new Set([root, ...run.map((search) => searchRoot(search, root)).filter(Boolean)]);
  const holding = [...roots].map((place) => ({ place, path: relativeTo(place, input) }))
    .filter(({ path }) => path);
  if (!holding.length) return null;
  const { place, path } = holding.reduce((inner, next) => (next.path.length < inner.path.length ? next : inner));
  return { root: place, path, searches: run.filter((search) => searchRoot(search, root) === place) };
}

// The key a first open is known by: the file's absolute path, in one letter case on Windows,
// whose paths ignore it.
const openKey = (root, input) => {
  const file = resolve(root, driveForm(input));
  return process.platform === "win32" ? file.toLowerCase() : file;
};

// The project files an answer names: each line that starts with a path.
const answered = (text) => new Set(text.split("\n").map((l) => l.trim().split(/\s|:/)[0]).filter((p) => p.includes(".")));

const queryOf = (search) => search.input.query ?? (search.input.patterns ?? []).join(" | ");

// A regex answer that names every file holding its text: a recorded, successful one that ends the
// way `search` ends an answer it wrote in full.
const isCompleteRegexAnswer = (search) => search.name === REGEX_TOOL && search.answered && !search.failed
  && COMPLETE_ANSWER_END.test(search.result.trimEnd().split("\n").at(-1));

const listOf = (value) => (Array.isArray(value) ? value.map(String) : []);

// Whether a search's globs let it read `path`.
const covers = (search, path) => globFilter(listOf(search.input.globs))(path);

/**
 * The file's lines as the session's open showed them, or null unless the open is a Read of the
 * whole file: no offset or limit, a result numbered from line 1, and fewer lines than a Read
 * returns at most, since a file that long may go on past them. Text after the numbered lines,
 * such as a note the harness appends, is not the file's.
 */
function wholeFileLines(open) {
  if (open.name !== "Read" || open.failed || open.input.offset !== undefined || open.input.limit !== undefined) {
    return null;
  }
  const lines = [];
  for (const line of open.result.split(/\r?\n/)) {
    const numbered = READ_LINE.exec(line);
    if (!numbered || Number(numbered[1]) !== lines.length + 1) break;
    lines.push(numbered[2]);
  }
  return lines.length > 0 && lines.length < READ_LINES ? lines : null;
}

// The tools that change a file in place.
const CHANGE_TOOLS = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

// Where in the session each file was changed, by its open key: the index of every call of a change
// tool on it, failed or not, since a failed or unanswered one may still have written part of it.
function changesByFile(root, sessionCalls) {
  const changes = new Map();
  sessionCalls.forEach((call, index) => {
    const file = call.input[CHANGE_TOOLS[call.name]];
    if (typeof file !== "string" || !file) return;
    const key = openKey(root, file);
    changes.set(key, [...(changes.get(key) ?? []), index]);
  });
  return changes;
}

// How long before the open the file must have been last modified for its modified time to prove it
// unchanged since: FAT keeps that time in 2 s steps, the coarsest of the common file systems, so a
// write just after the open can carry a time up to 2 s before it.
const SETTLED_MS = 2000;

// The opened file's lines as the session found it on opening it, or null when that cannot be told
// for sure. The file as the index reads it now is that file only when the session changed nothing
// in it from the open on and it was last modified safely before the open, so nothing has written
// it since: no edit of the session's, and no shell command, helper or other session either. A file
// that is not a regular file inside the folder it was placed in is never read, since a symlink can
// point anywhere and a pipe never ends.
function linesAtOpen(open, place, isChangedFromOpen) {
  if (isChangedFromOpen || open.at === null || !realInside(place.root, place.path)) return null;
  try {
    const stat = lstatSync(join(place.root, place.path));
    if (!stat.isFile() || stat.mtimeMs > open.at - SETTLED_MS) return null;
    const text = readText(place.root, place.path, stat.size);
    return text === null ? null : text.split(/\r?\n/);
  } catch {
    return null;
  }
}

// Every line the opened file held when the session opened it: the session's read of the whole
// file, which is the file at that moment, or else the file on disk when it provably still is
// (linesAtOpen). Null when neither can say.
const knownLines = (open, place, isChangedFromOpen) =>
  wholeFileLines(open) ?? linesAtOpen(open, place, isChangedFromOpen);

// How long the patterns of one search may take on the opened file's path and lines.
const MATCH_MS = 200;

// Whether a pattern of the search may match one of `lines`, run the way `search` runs it: on the
// linear engine where it can, otherwise under a deadline, so a transcript's pattern cannot stall
// the close. A pattern that fails or runs out of time might match, so it counts as matching.
function mayMatch(search, lines) {
  const budget = searchBudget(MATCH_MS);
  return listOf(search.input.patterns).some((pattern) => {
    try {
      return sessionPattern(pattern, search.input.ignoreCase === true).matchLines(lines, budget).length > 0;
    } catch {
      return true;
    }
  });
}

// Whether one search shows it was not looking for `wanted`. A complete regex answer does when its
// globs left the file out, since the session chose to look elsewhere, or when no pattern matches
// the path or any line the file is known to have held (`fileLines()`, the `knownLines`), so the file
// holds none of the text. A file that holds it was missed by the answer, and anything else shows
// nothing.
function rulesOut(search, wanted, fileLines) {
  if (!isCompleteRegexAnswer(search)) return false;
  if (!covers(search, wanted)) return true;
  if (mayMatch(search, [wanted])) return false;
  const lines = fileLines();
  return lines !== null && !mayMatch(search, lines);
}

// Whether the run was a lookup of the file `open` opened: a `find` asks where something is, so the
// next open is what it looked for, and so does any run that named the file or that not every
// search rules out. `fileLines` gives the file's known lines, read only when a search needs them.
function lookedFor(run, wanted, fileLines) {
  if (run.some((search) => answered(search.result).has(wanted))) return true;
  let known;
  const once = () => (known === undefined ? (known = fileLines()) : known);
  return !run.every((search) => rulesOut(search, wanted, once));
}

// One lookup: the run of searches that ended in the first open of `wanted`, scored once by one
// answer, the last that named the file or else the run's last, so each lookup adds one answer's
// bytes, as the usage counter's limit of ANSWER_BYTES per lookup expects.
function scoreRun(run, wanted, open) {
  const naming = run.findLast((search) => answered(search.result).has(wanted));
  const scoring = naming ?? run.at(-1);
  return {
    at: run[0].at,
    hit: naming !== undefined,
    bytes: Math.min(ANSWER_BYTES, Buffer.byteLength(scoring.result)),
    query: queryOf(scoring),
    tool: scoring.name === REGEX_TOOL ? "search" : "find",
    wanted,
    from: run[0].response,
    to: open.response,
  };
}

// The files a session opened that a repo's index can never hold, asked of git once per repo for
// every open of the session. When git cannot answer, no file is left out.
function unindexableOpens(sessionCalls) {
  const inputs = sessionCalls.filter((call) => SCORED_OPENS.has(call.name))
    .map((call) => call.input[OPEN_TOOLS[call.name]]).filter((input) => typeof input === "string" && input);
  const byRepo = new Map();
  return (repo) => {
    if (!byRepo.has(repo)) {
      const paths = [...new Set(inputs.map((input) => relativeTo(repo, input)).filter(Boolean))];
      byRepo.set(repo, orElse(() => unindexable(repo, readConfig(repo), paths), new Set()));
    }
    return byRepo.get(repo);
  };
}

/**
 * The session's scored lookups in order: `[{ at, hit, bytes, query, tool, wanted, from, to }]`. A
 * lookup is a run of searches, each within WINDOW calls of the last, scored by the first open of
 * an existing repo file that follows: a hit when any search of the run named it. A file in a
 * catalogued repo that a search of the run ran in is scored by those searches, and its lookup
 * carries `repo`, that repo's folder. A file the
 * session already opened or wrote scores nothing, and neither does a file that a run of complete
 * regex answers left out and was not looking for (`lookedFor`), or one the repo's index can never
 * hold, such as a git-ignored note, which leaves the run to the next open. `at` is when the run
 * started (null without a timestamp); `bytes` is the UTF-8 size of the answer that scored it,
 * capped at ANSWER_BYTES; `tool` is the kind of search that answer came from, `find` or `search`;
 * `from` and `to` are the ids of the responses that started the run and opened the file.
 */
export function scoredSearches(transcript, root, { helper = false } = {}) {
  const out = [];
  const opened = new Set();
  let run = [];
  let callsSinceSearch = 0;
  const sessionCalls = calls(transcript, { helper });
  const changes = changesByFile(root, sessionCalls);
  const cannotIndex = unindexableOpens(sessionCalls);
  for (const [index, call] of sessionCalls.entries()) {
    // Every call, a search included, past WINDOW calls after the run's last search ends the run.
    if (run.length && ++callsSinceSearch > WINDOW) run = [];
    if (SEARCH_TOOL.test(call.name)) {
      run.push(call);
      callsSinceSearch = 0;
      continue;
    }
    const input = call.input[OPEN_TOOLS[call.name]];
    if (typeof input !== "string" || !input) continue;
    // Every open counts, wherever the file is, so a later open of it is never a first one.
    const file = openKey(root, input);
    const isFirstOpen = SCORED_OPENS.has(call.name) && !opened.has(file);
    opened.add(file);
    // An open where none of the run's searches ran leaves the run to the open it was looking for.
    const place = placeOfOpen(run, root, input);
    if (!place?.searches.length || !isFirstOpen || cannotIndex(place.root).has(place.path)) continue;
    // An edit as the first open changed the file too, so it counts as a change from the open on.
    const isChangedFromOpen = (changes.get(openKey(place.root, place.path)) ?? []).some((at) => at >= index);
    if (lookedFor(place.searches, place.path, () => knownLines(call, place, isChangedFromOpen))) {
      const lookup = scoreRun(place.searches, place.path, call);
      out.push(place.root === root ? lookup : { ...lookup, repo: place.root });
    }
    run = [];
  }
  return out;
}

// A session's score: `{ scored, hits, misses: [{ query, tool, wanted, repo? }], elsewhere? }`.
// `repo` names the catalogued repo's folder a miss's file is in when it is not the session's, and
// `elsewhere` counts the lookups in such repos, `{ scored, hits }`, which this repo's rules cannot
// change.
function tally(searches) {
  const elsewhere = searches.filter((s) => s.repo);
  const elsewhereHits = elsewhere.filter((s) => s.hit).length;
  return {
    scored: searches.length,
    hits: searches.filter((s) => s.hit).length,
    misses: searches.filter((s) => !s.hit)
      .map(({ query, tool, wanted, repo }) => ({ query, tool, wanted, ...(repo && { repo }) })),
    ...(elsewhere.length && { elsewhere: { scored: elsewhere.length, hits: elsewhereHits } }),
  };
}

const logFile = (root) => join(root, ".findwright", "hits.jsonl");

/** The sessions recorded so far, oldest first. */
export function history(root) {
  if (!existsSync(logFile(root))) return [];
  return readFileSync(logFile(root), "utf8").split("\n").filter(Boolean).flatMap(parseLine);
}

// A damaged line (a close cut off mid-write) is dropped, never the whole history.
function parseLine(line) {
  try {
    const entry = JSON.parse(line);
    return entry && typeof entry.scored === "number" && Array.isArray(entry.misses) ? [entry] : [];
  } catch {
    return [];
  }
}

const rateOf = (h) => (100 * h.hits) / h.scored;

// The rate of a session's lookups in this repo alone, the ones its rules can change; null when it
// had none.
function rateHere(h) {
  const scored = h.scored - (Number(h.elsewhere?.scored) || 0);
  return scored > 0 ? (100 * (h.hits - (Number(h.elsewhere?.hits) || 0))) / scored : null;
}

/** The sessions recorded since the config last changed, so a fit starts the count again. */
export function sinceFit(root, sessions) {
  const changed = configChangedAt(root);
  return sessions.filter((h) => Date.parse(h.at ?? h.date) > changed);
}

/**
 * Whether the last few recorded sessions all fell short of `goal` in this repo: lookups in other
 * repos leave the count out, since a fit here cannot change them.
 */
export function fellShort(sessions, goal) {
  const recent = sessions.slice(-SESSIONS_BEFORE_ASSESS);
  return recent.length === SESSIONS_BEFORE_ASSESS && recent.every((h) => (rateHere(h) ?? goal) < goal);
}

// A transcript that cannot be read or parsed, or vanishes while being read, gives `fallback`, so
// it drops out of the estimate and never stops the rest.
function orElse(read, fallback) {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * The scored searches of a session and of the helper sessions it started, the session's own first.
 * Each helper is scored on its own transcript, so a file it opens answers only its own searches.
 * A helper transcript that cannot be read drops out, as it does from the saving.
 */
export function sessionSearches(transcript, root) {
  const helpers = orElse(() => helperTranscripts(transcript), [])
    .flatMap((file) => orElse(() => scoredSearches(file, root, { helper: true }), []));
  return [...scoredSearches(transcript, root), ...helpers];
}

// The search groups of the helper sessions a session started, all added together.
function helperGroups(transcript, root) {
  return mergeGroups(...orElse(() => helperTranscripts(transcript), []).map((file) => orElse(() =>
    searchGroups(file, scoredSearches(file, root, { helper: true }), { helper: true }), {})));
}

const modifiedAt = (file) => orElse(() => statSync(file).mtimeMs, 0);

// The newest sessions that searched are enough to measure what a miss costs; reading every
// transcript would slow each close as the history grows.
const POOLED_SESSIONS = 10;

// The search groups of the newest other sessions that searched, read afresh from their transcripts
// each time, so what a miss costs never comes from a stored total.
function otherSessionGroups(root, transcript) {
  const others = transcriptsOf(root).filter((file) => resolve(file) !== resolve(transcript))
    .map((file) => ({ file, at: modifiedAt(file) })).sort((a, b) => b.at - a.at);
  const pooled = [];
  for (const { file } of others) {
    const own = orElse(() => searchGroups(file, scoredSearches(file, root)), {});
    const groups = mergeGroups(own, helperGroups(file, root));
    if (Object.keys(groups).length) pooled.push(groups);
    if (pooled.length === POOLED_SESSIONS) break;
  }
  return pooled;
}

// The saving is an extra: whatever goes wrong while estimating it, the hit rate is already
// recorded, and the answer says why there is no figure.
function savingOf(root, transcript, searches) {
  try {
    const main = searchGroups(transcript, searches);
    const helpers = helperGroups(transcript, root);
    return estimateSaving({ main, helpers }, mergeGroups(main, helpers, ...otherSessionGroups(root, transcript)));
  } catch (error) {
    return { main: null, helpers: null, why: `the saving could not be estimated: ${error.message}` };
  }
}

/**
 * Scores the newest session and records it once. Returns the session's figure, the goal,
 * whether the last few sessions all fell short of it, and the estimated saving in dollars.
 */
export function recordSession(root, { goal = DEFAULT_GOAL, transcript = newestTranscript(root) } = {}) {
  if (!transcript) return { error: "No session transcript found for this folder." };
  try {
    checkOwnFolder(root);
  } catch (error) {
    return { error: error.message };
  }
  const session = transcript.replace(/^.*[\\/]/, "").replace(/\.jsonl$/, "");
  const score = tally(sessionSearches(transcript, root));
  const past = history(root).filter((h) => h.session !== session);
  const now = new Date().toISOString();
  const entry = { session, date: now.slice(0, 10), at: now, ...score };
  // A second close of the same session replaces its line instead of adding one.
  if (score.scored) {
    mkdirSync(dirname(logFile(root)), { recursive: true });
    writeFileSync(logFile(root), [...past, entry].map((h) => JSON.stringify(h) + "\n").join(""));
  }
  return {
    rate: score.scored ? Math.round(rateOf(entry)) : null,
    scored: score.scored,
    goal,
    assess: fellShort(sinceFit(root, [...past, ...(score.scored ? [entry] : [])]), goal),
    saved: savingOf(root, transcript, scoredSearches(transcript, root)),
  };
}

// Why one wanted file was not in the answer. A regex answer is exact, so `find`'s ranking and the
// file's symbols cannot explain a regex miss: it gets the reason `regex`, which no config change
// addresses.
function diagnose(db, miss, model) {
  const file = db.prepare("SELECT kind, symbols FROM files WHERE path = ?").get(miss.wanted);
  if (!file) return { reason: "not-indexed", path: miss.wanted };
  if (file.kind === UNREADABLE) return { reason: "binary", path: miss.wanted };
  if (miss.tool === "search") return { reason: "regex", path: miss.wanted };
  const rank = find(db, { query: miss.query, limit: 200, model }).findIndex((f) => f.path === miss.wanted);
  if (rank >= 0) return { reason: "ranked-low", path: miss.wanted, rank: rank + 1 };
  if (file.symbols === 0) return { reason: "no-symbols", path: miss.wanted, kind: file.kind };
  return { reason: "no-shared-words", path: miss.wanted };
}

const extensionOf = (path) => (path.match(/\.[^./]+$/)?.[0] ?? path.replace(/^.*\//, ""));

/**
 * The misses of the recorded sessions, sorted by cause, with the changes that would address them:
 * config changes, or advice on the search call where the config has no setting. Nothing is
 * changed: the person decides. A miss recorded for a file outside the repo, a catalogued repo's
 * included, is left out, since this repo's index can never hold it, and so is one for a file the
 * index leaves out, such as a git-ignored note.
 */
export function assess(db, root, model = null) {
  const inside = history(root).flatMap((h) => h.misses)
    .filter((m) => m.repo === undefined && isInsideRepo(String(m.wanted ?? "")));
  const wanted = [...new Set(inside.map((m) => String(m.wanted)))];
  const cannotHold = orElse(() => unindexable(root, readConfig(root), wanted), new Set());
  const misses = inside.filter((m) => !cannotHold.has(String(m.wanted)));
  const causes = misses.map((m) => ({ ...m, ...diagnose(db, m, model) }));
  const count = (reason) => causes.filter((c) => c.reason === reason);
  const suggestions = [];
  const asGlob = (path) => (path.includes("/") ? `${path.split("/")[0]}/**` : path);
  const globs = [...new Set(count("not-indexed").map((c) => asGlob(c.path)))];
  if (globs.length) suggestions.push({ change: "include", globs, why: "files the session opened are not indexed" });
  for (const ext of new Set(count("no-symbols").map((c) => extensionOf(c.path)))) {
    suggestions.push({ change: "rule", glob: `**/*${ext}`, why: `${ext} files yield no symbols; run /findwright:fit to write rules for them` });
  }
  const low = count("ranked-low");
  if (low.length) {
    // The answer limit is an argument of each `find` call; the config has no setting for it.
    const ranks = low.map((c) => c.rank).sort((a, b) => a - b);
    suggestions.push({
      change: "query",
      limit: ranks[Math.floor(ranks.length * 0.8)],
      why: "the wanted file was found but listed past the answer's end: pass a larger limit on find calls that ask"
        + " this broadly, or word the query with names the file holds. The config has no answer-limit setting.",
    });
  }
  return { misses: causes.length, byCause: Object.fromEntries(["not-indexed", "no-symbols", "ranked-low", "no-shared-words", "binary", "regex"].map((r) => [r, count(r).length])), suggestions };
}
