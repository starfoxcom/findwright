import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assess, fellShort, recordSession, scoredSearches, sinceFit, transcriptsOf } from "../src/hits.mjs";
import { find } from "../src/find.mjs";
import { openIndex, refresh } from "../src/store.mjs";

const short = (n, fields) => ({ session: `s${n}`, scored: 10, hits: 5, misses: [], ...fields });

function repoFittedAt(when) {
  const root = mkdtempSync(join(tmpdir(), "findwright-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, ".findwright"));
  const config = join(root, ".findwright", "config.json");
  writeFileSync(config, JSON.stringify({ rules: [] }));
  utimesSync(config, when, when);
  return root;
}

test("transcripts are read from Claude Code's config folder when CLAUDE_CONFIG_DIR names one", () => {
  const config = mkdtempSync(join(tmpdir(), "findwright-config-"));
  const root = mkdtempSync(join(tmpdir(), "findwright-"));
  const folder = join(config, "projects", resolve(root).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "session.jsonl"), "");
  const saved = {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    FINDWRIGHT_TRANSCRIPTS: process.env.FINDWRIGHT_TRANSCRIPTS,
  };
  process.env.CLAUDE_CONFIG_DIR = config;
  delete process.env.FINDWRIGHT_TRANSCRIPTS;
  try {
    assert.deepEqual(transcriptsOf(root), [join(folder, "session.jsonl")]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(config, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("only sessions recorded since the config last changed count, by their time or an older line's date", () => {
  const root = repoFittedAt(new Date("2026-06-15T12:00:00Z"));
  const kept = sinceFit(root, [
    short(1, { at: "2026-06-15T13:00:00.000Z" }),
    short(2, { at: "2026-06-15T11:00:00.000Z" }),
    short(3, { date: "2026-06-16" }),
    short(4, { date: "2026-06-15" }),
    short(5, {}),
  ]).map((session) => session.session);
  assert.deepEqual(kept, ["s1", "s3"]);
  rmSync(root, { recursive: true, force: true });
});

// A file outside the repo: on another drive on Windows, where a relative path stays absolute.
function outsideFile(root) {
  if (process.platform !== "win32") return "/plugins/cache/skill/SKILL.md";
  return `${root[0].toUpperCase() === "Z" ? "Y" : "Z"}:/plugins/cache/skill/SKILL.md`;
}

// Each call is made as it is written, after the files a test set up, as in a real session.
const toolUse = (id, name, input, at = new Date()) => JSON.stringify({
  type: "assistant", timestamp: at.toISOString(),
  message: { id: `r-${id}`, content: [{ type: "tool_use", id, name, input }] },
});
const toolResult = (id, text, isError = false) => JSON.stringify({
  type: "user", timestamp: new Date().toISOString(),
  message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] },
});

test("a file opened outside the repo is skipped and the next one inside is scored", () => {
  const root = repoFittedAt(new Date());
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, [
    toolUse("1", "mcp__findwright__find", { query: "hit scoring" }),
    toolResult("1", "src/hits.mjs\n"),
    toolUse("2", "Read", { file_path: outsideFile(root) }),
    toolUse("3", "Read", { file_path: join(root, "src", "hits.mjs") }),
  ].join("\n"));
  const scored = scoredSearches(transcript, root).map(({ hit, wanted }) => ({ hit, wanted }));
  assert.deepEqual(scored, [{ hit: true, wanted: "src/hits.mjs" }]);
  rmSync(root, { recursive: true, force: true });
});

test("a later copy of the request that blanks a result leaves the answer the session got", () => {
  const root = repoFittedAt(new Date());
  const transcript = join(root, "session.jsonl");
  const requestCopy = JSON.stringify({
    type: "api-request-blob",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "[Result not shown]" }] },
  });
  writeFileSync(transcript, [
    toolUse("1", "mcp__findwright__find", { query: "hit scoring" }),
    toolResult("1", "src/hits.mjs\n"),
    requestCopy,
    toolUse("2", "Read", { file_path: join(root, "src", "hits.mjs") }),
  ].join("\n"));
  const scored = scoredSearches(transcript, root).map(({ hit, wanted }) => ({ hit, wanted }));
  assert.deepEqual(scored, [{ hit: true, wanted: "src/hits.mjs" }]);
  rmSync(root, { recursive: true, force: true });
});

test("a tool run from a script is read by the answer its row keeps beside the empty content", () => {
  const root = repoFittedAt(new Date());
  writeFileSync(join(root, "a.mjs"), "export const a = 1;\n");
  const aMinuteAgo = new Date(Date.now() - 60 * 1000);
  utimesSync(join(root, "a.mjs"), aMinuteAgo, aMinuteAgo);
  const transcript = join(root, "session.jsonl");
  const resultRow = (id, content, toolUseResult) => JSON.stringify({
    type: "user", timestamp: new Date().toISOString(), toolUseResult,
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  });
  const readAnswer = { type: "text", file: { filePath: "a.mjs", content: "export const a = 1;\n", numLines: 1 } };
  const find = ["mcp__findwright__find", { query: "q" }];
  const search = ["mcp__findwright__search", { patterns: ["zzz"] }];
  const hit = [{ hit: true, wanted: "a.mjs" }];
  const miss = [{ hit: false, wanted: "a.mjs" }];
  const cases = [
    ["a string is the answer", find, "", "a.mjs\n", hit],
    ["an array's text parts are the answer", find, "",
      [{ type: "text", text: "b.mjs" }, { type: "text", text: "a.mjs" }], hit],
    ["an object is no answer", find, "", { text: "a.mjs", ...readAnswer }, miss],
    ["a row with content keeps it", find, "b.mjs\n", "a.mjs\n", miss],
    ["a complete regex answer rules out a file that lacks the text", search, "", "No matches.", []],
  ];
  for (const [name, call, content, toolUseResult, expected] of cases) {
    writeFileSync(transcript, [
      toolUse("1", ...call), resultRow("1", content, toolUseResult),
      toolUse("2", "Read", { file_path: join(root, "a.mjs") }), resultRow("2", "", readAnswer),
    ].join("\n"));
    const scored = scoredSearches(transcript, root).map(({ hit, wanted }) => ({ hit, wanted }));
    assert.deepEqual(scored, expected, name);
  }
  rmSync(root, { recursive: true, force: true });
});

test("a file in a catalogued repo is scored by the searches that ran there", () => {
  const root = repoFittedAt(new Date());
  const other = mkdtempSync(join(tmpdir(), "findwright-other-"));
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, [
    toolUse("1", "Read", { file_path: join(other, "src", "c.mjs") }),
    toolUse("2", "mcp__findwright__find", { query: "q", repo: "other" }),
    toolResult("2", `In other at ${other}; its paths are relative to that folder.\nsrc/c.mjs\nsrc/a.mjs\n`),
    toolUse("3", "Read", { file_path: join(root, "src", "x.mjs") }),
    toolUse("4", "Read", { file_path: join(other, "src", "c.mjs") }),
    toolUse("5", "Read", { file_path: join(other, "src", "a.mjs") }),
    toolUse("6", "mcp__findwright__find", { query: "q" }),
    toolResult("6", "src/a.mjs\n"),
    toolUse("7", "Read", { file_path: join(other, "src", "b.mjs") }),
    toolUse("8", "Read", { file_path: join(root, "src", "a.mjs") }),
  ].join("\n"));
  const scored = scoredSearches(transcript, root).map(({ hit, wanted, repo }) => ({ hit, wanted, repo }));
  assert.deepEqual(scored, [
    { hit: true, wanted: "src/a.mjs", repo: other },
    { hit: true, wanted: "src/a.mjs", repo: undefined },
  ], "an open where no search of the run ran keeps the run in both directions, a file opened before"
    + " the search there is no first open, and the same path here is its own first open");
  rmSync(root, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

test("a nested catalogued repo, a null repo and a drive letter's case each score one way", () => {
  const root = repoFittedAt(new Date());
  const sub = join(root, "packages", "sub");
  const recase = (path, change) => change(path[0]) + path.slice(1);
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, [
    toolUse("1", "Read", { file_path: recase(join(root, "src", "c.mjs"), (c) => c.toLowerCase()) }),
    toolUse("2", "mcp__findwright__find", { query: "q", repo: "sub" }),
    toolResult("2", `In sub at ${sub}; its paths are relative to that folder.\nsrc/a.mjs\n`),
    toolUse("3", "Read", { file_path: join(sub, "src", "a.mjs") }),
    toolUse("4", "mcp__findwright__find", { query: "q", repo: null }),
    toolResult("4", "src/c.mjs\nsrc/b.mjs\n"),
    toolUse("5", "Read", { file_path: recase(join(root, "src", "c.mjs"), (c) => c.toUpperCase()) }),
    toolUse("6", "Read", { file_path: join(root, "src", "b.mjs") }),
  ].join("\n"));
  const scored = scoredSearches(transcript, root).map(({ hit, wanted, repo }) => ({ hit, wanted, repo }));
  assert.deepEqual(scored, [
    { hit: true, wanted: "src/a.mjs", repo: sub },
    { hit: true, wanted: "src/b.mjs", repo: undefined },
  ], "the innermost repo holds the file, a null repo is this one, and a re-open in another case is no first open");
  rmSync(root, { recursive: true, force: true });
});

test("only lookups in this repo decide whether its sessions fell short", () => {
  const sessions = (fields) => [1, 2, 3].map((n) => short(n, fields));
  assert.equal(fellShort(sessions({}), 90), true, "half the lookups here missed");
  assert.equal(fellShort(sessions({ scored: 4, hits: 2, elsewhere: { scored: 2, hits: 0 } }), 90), false,
    "every miss was in another repo");
  assert.equal(fellShort(sessions({ scored: 2, hits: 0, elsewhere: { scored: 2, hits: 0 } }), 90), false,
    "no lookup here at all");
});

// The session's scored searches as `[{ hit, wanted }]`, from calls written as
// [id, tool, input, result, failed, at], each call made at `at`, or when it is written.
function scoredOf(root, steps) {
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, steps.flatMap(([id, name, input, result, failed, at]) => (result === undefined
    ? [toolUse(id, name, input, at)]
    : [toolUse(id, name, input, at), toolResult(id, result, failed)])).join("\n"));
  return scoredSearches(transcript, root).map(({ hit, wanted }) => ({ hit, wanted }));
}

test("only the first open of a file that already exists scores a search", () => {
  const root = repoFittedAt(new Date());
  const file = (name) => join(root, name);
  const find = (id, answer) => [id, "mcp__findwright__find", { query: "q" }, answer];
  const cases = [
    ["a first read is scored", [find("1", "a.mjs\n"), ["2", "Read", { file_path: file("a.mjs") }]],
      [{ hit: true, wanted: "a.mjs" }]],
    ["a first edit is scored", [find("1", "b.mjs\n"), ["2", "Edit", { file_path: file("a.mjs") }]],
      [{ hit: false, wanted: "a.mjs" }]],
    ["a file already open before the search is not scored", [
      ["1", "Read", { file_path: file("a.mjs") }], find("2", "b.mjs\n"),
      ["3", "Edit", { file_path: file("a.mjs") }]], []],
    ["a written file is not scored", [find("1", "a.mjs\n"), ["2", "Write", { file_path: file("new.mjs") }]], []],
    ["a written file read back later is not a first open", [
      ["1", "Write", { file_path: file("new.mjs") }], find("2", "a.mjs\n"),
      ["3", "Read", { file_path: file("new.mjs") }]], []],
    ["a re-open is passed over and the next first open is scored", [
      ["1", "Read", { file_path: file("a.mjs") }], find("2", "b.mjs\n"),
      ["3", "Edit", { file_path: file("a.mjs") }], ["4", "Read", { file_path: file("b.mjs") }]],
      [{ hit: true, wanted: "b.mjs" }]],
  ];
  for (const [name, steps, expected] of cases) assert.deepEqual(scoredOf(root, steps), expected, name);
  rmSync(root, { recursive: true, force: true });
});

test("an open written as a Git Bash path scores its search", { skip: process.platform !== "win32" }, () => {
  const root = repoFittedAt(new Date());
  const drivePath = root.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  const gitBash = `${drivePath}/a.mjs`.replaceAll("\\", "/");
  const steps = [["1", "mcp__findwright__find", { query: "q" }, "a.mjs\n"], ["2", "Read", { file_path: gitBash }]];
  assert.deepEqual(scoredOf(root, steps), [{ hit: true, wanted: "a.mjs" }]);
  rmSync(root, { recursive: true, force: true });
});

test("back-to-back searches score once, a hit when any of them named the file", () => {
  const root = repoFittedAt(new Date());
  const read = (id) => [id, "Read", { file_path: join(root, "a.mjs") }];
  // The pattern names a.mjs by its path, so every run below is a lookup of the file read.
  const search = (id, answer) => [id, "mcp__findwright__search", { patterns: ["a\\.mjs"] }, answer];
  const cases = [
    ["the first search named it", [search("1", "a.mjs\n  3: x"), search("2", "b.mjs\n  9: x"), read("3")], true],
    ["the last search named it", [search("1", "No matches."), search("2", "a.mjs\n  3: x"), read("3")], true],
    ["none named it", [search("1", "b.mjs\n  3: x"), search("2", "c.mjs\n  9: x"), read("3")], false],
    ["a shell call between them keeps the run", [
      search("1", "a.mjs\n  3: x"), ["2", "Bash", { command: "npm test" }],
      search("3", "b.mjs\n  9: x"), read("4")], true],
  ];
  for (const [name, steps, hit] of cases) assert.deepEqual(scoredOf(root, steps), [{ hit, wanted: "a.mjs" }], name);
  const shellCalls = (count) => Array.from({ length: count }, (_, i) => [`b${i}`, "Bash", { command: "ls" }]);
  const searchAfter = (count) =>
    [search("1", "a.mjs\n  3: x"), ...shellCalls(count), search("2", "b.mjs\n  9: x"), read("3")];
  const boundary = [
    ["a search at the eighth call joins the run", searchAfter(7), [{ hit: true, wanted: "a.mjs" }]],
    ["a search at the ninth call starts a new run", searchAfter(8), [{ hit: false, wanted: "a.mjs" }]],
    ["an open at the ninth call is not scored", [search("1", "a.mjs\n  3: x"), ...shellCalls(8), read("2")], []],
  ];
  for (const [name, steps, expected] of boundary) assert.deepEqual(scoredOf(root, steps), expected, name);
  rmSync(root, { recursive: true, force: true });
});

test("a run of complete regex answers scores a file it named, or one not known to lack the text", () => {
  const root = repoFittedAt(new Date());
  writeFileSync(join(root, "plain.mjs"), "export const plain = 1;\n");
  writeFileSync(join(root, "holds.mjs"), "const q = 1;\n");
  // Each edited file holds what the session's edit left in it.
  writeFileSync(join(root, "renamed.mjs"), "export const renamed = 1;\n");
  writeFileSync(join(root, "added.mjs"), "export const plain = 1;\nconst q = 2;\n");
  writeFileSync(join(root, "later.mjs"), "export const plain = 1;\n");
  writeFileSync(join(root, "fresh.mjs"), "export const plain = 1;\n");
  // The files were last written well before the session, as a session finds them, except
  // later.mjs, written again after the open, and fresh.mjs, written just before it.
  const aMinuteAgo = new Date(Date.now() - 60 * 1000);
  for (const name of ["plain.mjs", "holds.mjs", "renamed.mjs", "added.mjs"]) {
    utimesSync(join(root, name), aMinuteAgo, aMinuteAgo);
  }
  const anHourOn = new Date(Date.now() + 60 * 60 * 1000);
  utimesSync(join(root, "later.mjs"), anHourOn, anHourOn);
  // fresh.mjs is opened a second after it was written, however long the cases before it take.
  const freshOpen = new Date(statSync(join(root, "fresh.mjs")).mtimeMs + 1000);
  const edit = (id, name, old, now) =>
    [id, "Edit", { file_path: join(root, name), old_string: old, new_string: now }, "ok"];
  const addQ = (id) => edit(id, "added.mjs", "plain = 1;", "plain = 1;\nconst q = 2;");
  const shown = (text) => text.split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n");
  const read = (id, { name = "a.mjs", text = "export const a = 1;", input = {} } = {}) =>
    [id, "Read", { file_path: join(root, name), ...input }, shown(text)];
  const search = (id, input, answer, failed = false) => [id, "mcp__findwright__search", input, answer, failed];
  const miss = [{ hit: false, wanted: "a.mjs" }];
  const longName = `${"a".repeat(32)}.mjs`;
  const cases = [
    ["a complete answer of other files is not scored",
      [search("1", { patterns: ["q"] }, "b.mjs\n  3: q"), read("2")], []],
    ["no matches is not scored", [search("1", { patterns: ["q"] }, "No matches."), read("2")], []],
    ["a note the harness appends after the file's lines is not the file's",
      [search("1", { patterns: ["q"] }, "No matches."),
        ["2", "Read", { file_path: join(root, "a.mjs") }, `${shown("export const a = 1;")}\n\nnote: q`]], []],
    ["a complete answer naming the file is a hit",
      [search("1", { patterns: ["q"] }, "a.mjs\n  3: q"), read("2")], [{ hit: true, wanted: "a.mjs" }]],
    ["a file whose lines the session saw hold the text is scored",
      [search("1", { patterns: ["q"] }, "No matches."), read("2", { text: "const q = 1;" })], miss],
    ["a pattern naming the path scores the file",
      [search("1", { patterns: ["y", "a\\.mjs"] }, "b.mjs\n  3: a.mjs"), read("2")], miss],
    ["an ignore-case pattern naming the path scores the file",
      [search("1", { patterns: ["A\\.MJS"], ignoreCase: true }, "No matches."), read("2")], miss],
    ["an ignore-case pattern naming neither is not scored",
      [search("1", { patterns: ["zzz"], ignoreCase: true }, "No matches."), read("2")], []],
    ["a file the search's globs leave out is not scored",
      [search("1", { patterns: ["q"], globs: ["src/**"] }, "No matches."), read("2", { text: "q" })], []],
    ["a read of part of the file is scored",
      [search("1", { patterns: ["q"] }, "No matches."), read("2", { input: { offset: 10 } })], miss],
    ["a read as long as a Read returns at most is scored",
      [search("1", { patterns: ["q"] }, "No matches."), read("2", { text: "y\n".repeat(1999) + "y" })], miss],
    ["an edit as the first open is scored", [search("1", { patterns: ["q"] }, "No matches."),
      ["2", "Edit", { file_path: join(root, "a.mjs") }, "The file was updated."]], miss],
    ["a part read of a file that holds none of the text is not scored",
      [search("1", { patterns: ["q"] }, "No matches."), read("2", { name: "plain.mjs", input: { offset: 1 } })], []],
    ["an edit as the first open leaves a file the session changed, so it is scored",
      [search("1", { patterns: ["q"] }, "No matches."), edit("2", "renamed.mjs", "plain", "renamed")],
      [{ hit: false, wanted: "renamed.mjs" }]],
    ["a part read of a file that holds the text is scored", [search("1", { patterns: ["q"] }, "No matches."),
      read("2", { name: "holds.mjs", input: { offset: 1 } })], [{ hit: false, wanted: "holds.mjs" }]],
    ["a part read followed by the session's edit is scored", [search("1", { patterns: ["q"] }, "No matches."),
      read("2", { name: "added.mjs", input: { offset: 1 } }), addQ("3")], [{ hit: false, wanted: "added.mjs" }]],
    ["text the session added after a whole read is not held", [search("1", { patterns: ["q"] }, "No matches."),
      read("2", { name: "added.mjs", text: "export const plain = 1;" }), addQ("3")], []],
    ["a file something else changed after the open is scored", [search("1", { patterns: ["q"] }, "No matches."),
      read("2", { name: "later.mjs", input: { offset: 1 } }),
      ["3", "Bash", { command: "make" }, "ok", false, new Date(Date.now() + 2 * 60 * 60 * 1000)]],
      [{ hit: false, wanted: "later.mjs" }]],
    ["a file written less than 2 s before the open is scored", [search("1", { patterns: ["q"] }, "No matches."),
      [...read("2", { name: "fresh.mjs", input: { offset: 1 } }), false, freshOpen]],
      [{ hit: false, wanted: "fresh.mjs" }]],
    ["an answer cut short is scored",
      [search("1", { patterns: ["q"] }, "b.mjs\n  3: q\n(more matches; narrow the search)"), read("2")], miss],
    ["an answer stopped by the time limit is scored",
      [search("1", { patterns: ["q"] }, "(stopped after 2 s: this pattern is slow)"), read("2")], miss],
    ["an answer in another shape is scored",
      [search("1", { patterns: ["q"] }, "Output too large; saved to a file."), read("2")], miss],
    ["a failed search is scored",
      [search("1", { patterns: ["q"] }, "Invalid regular expression", true), read("2")], miss],
    ["a search with no recorded answer is scored",
      [["1", "mcp__findwright__search", { patterns: ["q"] }], read("2")], miss],
    ["a pattern that runs out of time counts as matching",
      [search("1", { patterns: ["^(a+)+$"], ignoreCase: true }, "No matches."), read("2", { name: longName })],
      [{ hit: false, wanted: longName }]],
    ["a run with a find is scored", [
      ["1", "mcp__findwright__find", { query: "x" }, "b.mjs\n"],
      search("2", { patterns: ["q"] }, "No matches."), read("3")], miss],
  ];
  for (const [name, steps, expected] of cases) assert.deepEqual(scoredOf(root, steps), expected, name);
  rmSync(root, { recursive: true, force: true });
});

test("a file reached through a symlink is never read, so its lookup stays scored", (t) => {
  const root = repoFittedAt(new Date());
  const outside = mkdtempSync(join(tmpdir(), "findwright-outside-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  writeFileSync(join(outside, "target.mjs"), "export const plain = 1;\n");
  try {
    symlinkSync(join(outside, "target.mjs"), join(root, "linked.mjs"));
  } catch {
    t.skip("this system does not let the test make a symlink");
    return;
  }
  const steps = [["1", "mcp__findwright__search", { patterns: ["q"] }, "No matches."],
    ["2", "Read", { file_path: join(root, "linked.mjs"), offset: 1 }, "1\texport const plain = 1;"]];
  assert.deepEqual(scoredOf(root, steps), [{ hit: false, wanted: "linked.mjs" }]);
});

test("assess gives a regex miss its own cause and no find limit to raise", () => {
  const root = repoFittedAt(new Date());
  writeFileSync(join(root, "a.mjs"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: root });
  const misses = [{ query: "a\\.mjs", tool: "search", wanted: "a.mjs" }];
  writeFileSync(join(root, ".findwright", "hits.jsonl"), `${JSON.stringify(short(1, { misses }))}\n`);
  const db = openIndex(root);
  refresh(db, root);
  const report = assess(db, root);
  db.close();
  assert.deepEqual({ regex: report.byCause.regex, suggestions: report.suggestions }, { regex: 1, suggestions: [] });
  rmSync(root, { recursive: true, force: true });
});

// A repo that ignores notes/ and marks gen/ generated, with `config` as its FindWright config and
// a file in each place the tests open.
function repoKeepingOut(config = {}) {
  const root = repoFittedAt(new Date());
  writeFileSync(join(root, ".gitignore"), "notes/\n");
  writeFileSync(join(root, ".gitattributes"), "gen/** linguist-generated\n");
  writeFileSync(join(root, ".findwright", "config.json"), JSON.stringify({ rules: [], ...config }));
  for (const path of ["notes/handoff.md", "gen/out.js", "src/skip.mjs", "src/b.mjs"]) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "export const plain = 1;\n");
  }
  return root;
}

test("an open through a linked folder, which git refuses to check, leaves the other opens' check alone", (t) => {
  const root = repoKeepingOut();
  const outside = mkdtempSync(join(tmpdir(), "findwright-outside-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  writeFileSync(join(outside, "deep.mjs"), "export const plain = 1;\n");
  try {
    symlinkSync(outside, join(root, "linked"), "junction");
  } catch {
    t.skip("this system does not let the test make a linked folder");
    return;
  }
  // The linked open comes before any search, so it scores nothing itself.
  const steps = [["1", "Read", { file_path: join(root, "linked", "deep.mjs") }],
    ["2", "mcp__findwright__find", { query: "q" }, "src/a.mjs\n"],
    ["3", "Read", { file_path: join(root, "notes", "handoff.md") }],
    ["4", "Read", { file_path: join(root, "src", "b.mjs") }]];
  assert.deepEqual(scoredOf(root, steps), [{ hit: false, wanted: "src/b.mjs" }]);
});

test("a first open of a file the index can never hold leaves the run to the next open", () => {
  const cases = [
    ["a git-ignored note", "notes/handoff.md", {}, "src/b.mjs"],
    ["a file marked generated", "gen/out.js", {}, "src/b.mjs"],
    ["a file the config excludes", "src/skip.mjs", { exclude: ["src/skip.mjs"] }, "src/b.mjs"],
    ["a git-ignored note an include takes in", "notes/handoff.md", { include: ["notes/**"] }, "notes/handoff.md"],
    ["a generated file an include takes in", "gen/out.js", { include: ["gen/**"] }, "gen/out.js"],
  ];
  for (const [name, opened, config, scored] of cases) {
    const root = repoKeepingOut(config);
    const steps = [["1", "mcp__findwright__find", { query: "q" }, "src/a.mjs\n"],
      ["2", "Read", { file_path: join(root, opened) }], ["3", "Read", { file_path: join(root, "src", "b.mjs") }]];
    assert.deepEqual(scoredOf(root, steps), [{ hit: false, wanted: scored }], name);
    rmSync(root, { recursive: true, force: true });
  }
});

test("assess leaves out misses recorded for files the index can never hold", () => {
  const root = repoKeepingOut();
  const misses = ["notes/handoff.md", "gen/out.js"].map((wanted) => ({ query: "q", tool: "find", wanted }));
  writeFileSync(join(root, ".findwright", "hits.jsonl"), `${JSON.stringify(short(1, { misses }))}\n`);
  const db = openIndex(root);
  const report = assess(db, root);
  db.close();
  assert.deepEqual({ misses: report.misses, suggestions: report.suggestions }, { misses: 0, suggestions: [] });
  rmSync(root, { recursive: true, force: true });
});

test("assess answers a file ranked past the answer's end with advice on the find call, not the config", () => {
  const root = repoFittedAt(new Date());
  mkdirSync(join(root, "src"));
  for (let i = 0; i < 20; i += 1) writeFileSync(join(root, "src", `w${i}.mjs`), `export function report${i}() {}\n`);
  execFileSync("git", ["add", "."], { cwd: root });
  const db = openIndex(root);
  refresh(db, root);
  const wanted = find(db, { query: "report", limit: 200 })[13].path;
  writeFileSync(join(root, ".findwright", "hits.jsonl"),
    `${JSON.stringify(short(1, { misses: [{ query: "report", tool: "find", wanted }] }))}\n`);
  const report = assess(db, root);
  db.close();
  const advice = report.suggestions.map(({ change, limit }) => ({ change, limit }));
  assert.deepEqual(advice, [{ change: "query", limit: 14 }]);
  rmSync(root, { recursive: true, force: true });
});

test("assess suggests no include glob for misses recorded outside the repo", () => {
  const root = repoFittedAt(new Date());
  const misses = [outsideFile(root), "../scratch/probe.mjs"].map((wanted) => ({ query: "q", wanted }));
  writeFileSync(join(root, ".findwright", "hits.jsonl"), `${JSON.stringify(short(1, { misses }))}\n`);
  const db = openIndex(root);
  const report = assess(db, root);
  db.close();
  assert.deepEqual({ misses: report.misses, suggestions: report.suggestions }, { misses: 0, suggestions: [] });
  rmSync(root, { recursive: true, force: true });
});

test("closing a session after a fit does not report the short sessions from before it", () => {
  const root = repoFittedAt(new Date());
  writeFileSync(join(root, ".findwright", "hits.jsonl"),
    [1, 2, 3].map((n) => `${JSON.stringify(short(n, { at: "2020-01-01T00:00:00.000Z" }))}\n`).join(""));
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, "");
  assert.equal(recordSession(root, { transcript }).assess, false);
  rmSync(root, { recursive: true, force: true });
});
