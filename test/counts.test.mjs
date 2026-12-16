import { after, afterEach, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  failureToReport, KINDS, LEFT_OUT, MAX_LABEL_LENGTH, send, setProject, setShare, status,
} from "../src/counts.mjs";
import { checkSend, KINDS as COUNTER_KINDS } from "../counter/src/rules.js";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const HOUR = 60 * 60 * 1000;
const NOW = Date.now();
const ENV_KEYS = ["FINDWRIGHT_HOME", "FINDWRIGHT_TRANSCRIPTS", "FINDWRIGHT_COUNTER_URL"];
const HIT = "src/a.mjs\n  1: code\n";
const MISS = "src/b.mjs\n  1: code\n";
const base = mkdtempSync(join(tmpdir(), "findwright-counts-"));
const saved = {};
const received = [];
const replies = [];
let counter;
let ctx;

after(() => {
  counter.closeAllConnections();
  counter.close();
  rmSync(base, { recursive: true, force: true });
});

before(async () => {
  counter = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      received.push(JSON.parse(text));
      const reply = replies.shift() ?? { status: 200, body: { ok: true } };
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => counter.listen(0, "127.0.0.1", resolve));
});

beforeEach(() => {
  const dir = mkdtempSync(join(base, "case-"));
  ctx = {
    home: join(dir, "home"),
    transcripts: join(dir, "transcripts"),
    repo: join(dir, "repo"),
  };
  mkdirSync(ctx.transcripts, { recursive: true });
  mkdirSync(ctx.repo, { recursive: true });
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.FINDWRIGHT_HOME = ctx.home;
  process.env.FINDWRIGHT_TRANSCRIPTS = ctx.transcripts;
  process.env.FINDWRIGHT_COUNTER_URL = `http://127.0.0.1:${counter.address().port}`;
  received.length = 0;
  replies.length = 0;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const stateFile = () => join(ctx.home, "counts.json");
const readState = () => JSON.parse(readFileSync(stateFile(), "utf8"));
const projectState = () => Object.values(readState().projects)[0];

// Entry `i` opens its own copy of `opens`, named in its answer wherever `opens` is, so every
// Read is the first open of its file.
const openedBy = (entry, i) => entry.opens.replace(/\.mjs$/, `-${i}.mjs`);
const answerOf = (entry, i) => entry.answer.replaceAll(entry.opens, openedBy(entry, i));

// One search per entry: its answer, then a Read of the file it opens. The Read follows the
// search directly, so every search is scored. Each search runs `entry.ageMs` (or `ageMs`) before NOW.
// With `helperOf`, it is a helper session that session started.
function writeSession(name, entries, ageMs, { helperOf } = {}) {
  const isSidechain = Boolean(helperOf);
  const rows = entries.flatMap((entry, i) => [
    { type: "assistant", isSidechain, timestamp: new Date(NOW - (entry.ageMs ?? ageMs)).toISOString(),
      message: { content: [{ type: "tool_use", id: `${name}-s${i}`,
        name: "mcp__findwright__find", input: { query: "where" } }] } },
    { type: "user", isSidechain, message: { content: [{ type: "tool_result", tool_use_id: `${name}-s${i}`,
      content: answerOf(entry, i) }] } },
    { type: "assistant", isSidechain, message: { content: [{ type: "tool_use", id: `${name}-r${i}`,
      name: "Read", input: { file_path: join(ctx.repo, openedBy(entry, i)) } }] } },
  ]);
  const folder = helperOf ? join(ctx.transcripts, helperOf, "subagents") : ctx.transcripts;
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${name}.jsonl`);
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return file;
}

const hitSearch = { answer: HIT, opens: "src/a.mjs" };
const missSearch = { answer: MISS, opens: "src/a.mjs" };

test("nothing is sent while sharing is off, the kind is missing or the kind is none", async () => {
  writeSession("old", [hitSearch], 2 * HOUR);
  assert.equal((await send(ctx.repo, { now: NOW })).sent, false);
  assert.deepEqual(setProject(ctx.repo, "game"), { kind: "game" });
  assert.equal((await send(ctx.repo, { now: NOW })).sent, false);
  setShare(true);
  assert.deepEqual(setProject(ctx.repo, LEFT_OUT), { kind: LEFT_OUT });
  assert.equal((await send(ctx.repo, { now: NOW })).sent, false);
  assert.deepEqual(status(ctx.repo), { share: true, asked: true, kind: LEFT_OUT, label: null });
  assert.deepEqual(received, []);
});

test("a kind outside the list is refused and stored nowhere", () => {
  assert.ok(setProject(ctx.repo, "spaceship").error);
  assert.equal(status(ctx.repo).kind, null);
});

test("every kind a person can pick is one the counter accepts, and no other", () => {
  assert.deepEqual([...KINDS].sort(), [...COUNTER_KINDS].sort());
});

test("a typed label stays on this computer: shown by status, never sent, cleared by a new kind", async () => {
  writeSession("only", [hitSearch], 2 * HOUR);
  setShare(true);
  assert.deepEqual(setProject(ctx.repo, "research", "  my secret game's renderer  "),
    { kind: "research", label: "my secret game's renderer" });
  assert.equal(status(ctx.repo).label, "my secret game's renderer");
  assert.equal((await send(ctx.repo, { now: NOW })).sent, true);
  assert.equal(received.length, 1);
  assert.ok(!JSON.stringify(received[0]).includes("secret"));
  assert.deepEqual(setProject(ctx.repo, "game"), { kind: "game" });
  assert.equal(status(ctx.repo).label, null);
});

test("a label is refused unless it is 1 to the limit's characters on one line", () => {
  const cases = [
    ["empty", "", false],
    ["only spaces", "   ", false],
    ["at the limit", "x".repeat(MAX_LABEL_LENGTH), true],
    ["one past the limit", "x".repeat(MAX_LABEL_LENGTH + 1), false],
    ["a line break", "two\nlines", false],
    ["a tab", "a\tb", false],
  ];
  for (const [name, label, accepted] of cases) {
    setProject(ctx.repo, "other");
    const result = setProject(ctx.repo, "other", label);
    assert.equal(!result.error, accepted, name);
    assert.equal(status(ctx.repo).label, accepted ? label : null, name);
  }
});

// Runs `findwright counts` in the case's repo, under the case's home.
function cliCounts(...args) {
  const run = spawnSync(process.execPath, [CLI, "counts", ...args],
    { cwd: ctx.repo, env: process.env, encoding: "utf8" });
  return { code: run.status, json: JSON.parse(run.stdout) };
}

test("the CLI saves a label as written, from a file or one argument, and refuses what it does not take", () => {
  execFileSync("git", ["init", "-q"], { cwd: ctx.repo });
  const words = "a `make` wrapper for $HOME's \"build\" $(whoami)";
  const file = join(ctx.repo, "..", "label.txt");
  const byteOrderMark = String.fromCodePoint(0xfeff);
  writeFileSync(file, `${byteOrderMark}${words}\r\n`);
  const latin1 = join(ctx.repo, "..", "latin1.txt");
  writeFileSync(latin1, Buffer.from("caf\xe9 tools", "latin1"));
  assert.deepEqual(cliCounts("project", "game", "one argument").json, { kind: "game", label: "one argument" });
  assert.deepEqual(cliCounts("project", "research", "--label-file", file).json,
    { kind: "research", label: words });
  const refused = [
    ["a label as bare words", ["project", "game", "my", "words"], /^usage:/],
    ["the flag with no file", ["project", "game", "--label-file"], /^usage:/],
    ["a word after the file", ["project", "game", "--label-file", file, "more"], /^usage:/],
    ["a word after send", ["send", "now"], /^usage:/],
    ["a file that is not there", ["project", "game", "--label-file", `${file}.missing`], /label file/],
    ["a file that is not UTF-8", ["project", "game", "--label-file", latin1], /label file as UTF-8/],
  ];
  for (const [name, args, message] of refused) {
    const result = cliCounts(...args);
    assert.equal(result.code, 1, name);
    assert.match(result.json.error, message, name);
  }
  assert.deepEqual(cliCounts("status").json,
    { share: false, asked: false, kind: "research", label: words }, "a refused call changes nothing");
});

test("one send sums the searches older than an hour and covers the span up to then", async () => {
  writeSession("older", [hitSearch, missSearch], 3 * HOUR);
  writeSession("newer", [hitSearch], 2 * HOUR);
  setShare(true);
  setProject(ctx.repo, "game");
  const result = await send(ctx.repo, { now: NOW });
  const project = projectState();
  assert.equal(result.sent, true);
  assert.deepEqual(received, [{
    project: project.id,
    kind: "game",
    sessions: 2,
    searches: 3,
    hits: 2,
    bytes: 2 * Buffer.byteLength(answerOf(hitSearch, 0)) + Buffer.byteLength(answerOf(missSearch, 1)),
    from: 0,
    to: NOW - HOUR,
  }]);
  assert.equal(project.coveredTo, NOW - HOUR);
  assert.equal(project.lastTry, NOW);
});

test("a helper session's searches count with the session that started it", async () => {
  writeSession("lead", [hitSearch], 2 * HOUR);
  writeSession("agent-1", [missSearch], 2 * HOUR, { helperOf: "lead" });
  setShare(true);
  setProject(ctx.repo, "game");
  await send(ctx.repo, { now: NOW });
  assert.deepEqual(received.map(({ sessions, searches, hits }) => ({ sessions, searches, hits })),
    [{ sessions: 1, searches: 2, hits: 1 }]);
});

test("a second try within 24 hours sends nothing, even with a new search", async () => {
  writeSession("first", [hitSearch], 2 * HOUR);
  setShare(true);
  setProject(ctx.repo, "game");
  assert.equal((await send(ctx.repo, { now: NOW })).sent, true);
  writeSession("second", [hitSearch], 2 * HOUR);
  assert.equal((await send(ctx.repo, { now: NOW + 23 * HOUR })).sent, false);
  assert.equal(received.length, 1);
});

// A session goes on after a send: its later searches belong to the next span, counted once.
test("a search newer than an hour waits for the next send, also in a session already counted", async () => {
  writeSession("long", [{ ...hitSearch, ageMs: 3 * HOUR }, { ...missSearch, ageMs: HOUR / 2 }]);
  setShare(true);
  setProject(ctx.repo, "game");
  await send(ctx.repo, { now: NOW });
  assert.deepEqual([received[0].sessions, received[0].searches, received[0].hits], [1, 1, 1]);
  await send(ctx.repo, { now: NOW + 25 * HOUR });
  assert.deepEqual([received[1].sessions, received[1].searches, received[1].hits], [1, 1, 0]);
  assert.equal(received[1].from, NOW - HOUR);
});

// A 409 answers a send whose earlier copy was counted though its reply was lost.
test("a 409 resends nothing, and the next send counts only searches after the counted span", async () => {
  writeSession("older", [hitSearch], 3 * HOUR);
  writeSession("newer", [hitSearch, missSearch], 2 * HOUR);
  const coveredTo = NOW - 2.5 * HOUR;
  replies.push({ status: 409, body: { coveredTo } });
  setShare(true);
  setProject(ctx.repo, "game");
  assert.equal((await send(ctx.repo, { now: NOW })).sent, false);
  assert.equal(received.length, 1);
  assert.equal((await send(ctx.repo, { now: NOW })).sent, true);
  assert.deepEqual([received[1].sessions, received[1].searches, received[1].from], [1, 2, coveredTo]);
});

test("a 500 or an unreachable counter covers nothing and waits a day", async () => {
  writeSession("only", [hitSearch], 2 * HOUR);
  setShare(true);
  setProject(ctx.repo, "game");
  replies.push({ status: 500, body: {} });
  assert.equal((await send(ctx.repo, { now: NOW })).sent, false);
  assert.equal(projectState().coveredTo, undefined);
  assert.equal((await send(ctx.repo, { now: NOW + HOUR })).reason, "tried within the last 24 hours");
  process.env.FINDWRIGHT_COUNTER_URL = "http://127.0.0.1:1";
  assert.equal((await send(ctx.repo, { now: NOW + 25 * HOUR })).sent, false);
  assert.equal(projectState().coveredTo, undefined);
  assert.equal(projectState().lastTry, NOW + 25 * HOUR);
});

test("a failed send is reported once a day until a send gets through", async () => {
  writeSession("only", [hitSearch], 2 * HOUR);
  setShare(true);
  setProject(ctx.repo, "game");
  const morning = new Date(2030, 0, 1, 9).getTime();
  assert.equal(failureToReport(ctx.repo, morning), null, "no send failed yet");
  replies.push({ status: 500, body: {} });
  await send(ctx.repo, { now: NOW });
  assert.equal(failureToReport(ctx.repo, morning), NOW, "first session of the day");
  assert.equal(failureToReport(ctx.repo, morning + HOUR), null, "later that day");
  setShare(false);
  assert.equal(failureToReport(ctx.repo, morning + 24 * HOUR), null, "sharing off");
  setShare(true);
  assert.equal(failureToReport(ctx.repo, morning + 25 * HOUR), NOW, "next day, sharing on");
  assert.equal((await send(ctx.repo, { now: NOW + 25 * HOUR })).sent, true);
  assert.equal(failureToReport(ctx.repo, morning + 48 * HOUR), null, "a send got through");
});

test("a send with nothing left to send clears an old failure", async () => {
  setShare(true);
  setProject(ctx.repo, "game");
  process.env.FINDWRIGHT_COUNTER_URL = "http://127.0.0.1:1";
  writeSession("only", [hitSearch], 2 * HOUR);
  await send(ctx.repo, { now: NOW });
  rmSync(ctx.transcripts, { recursive: true, force: true });
  assert.equal((await send(ctx.repo, { now: NOW + 25 * HOUR })).reason, "nothing new");
  assert.equal(failureToReport(ctx.repo, new Date(2030, 0, 1, 9).getTime()), null);
});

test("a damaged counts.json reads as empty state", async () => {
  writeSession("only", [hitSearch], 2 * HOUR);
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(stateFile(), "{ not json");
  assert.deepEqual(status(ctx.repo), { share: false, asked: false, kind: null, label: null });
  assert.equal((await send(ctx.repo, { now: NOW })).reason, "sharing is off");
});

test("a run of searches with large answers sends one answer's bytes, which the counter accepts", async () => {
  const at = new Date(NOW - 2 * HOUR).toISOString();
  const big = (name) => `${name}\n${"x".repeat(40000)}`;
  const rows = [["s0", big("src/b.mjs")], ["s1", big("src/a.mjs")]].flatMap(([id, answer]) => [
    { type: "assistant", timestamp: at,
      message: { content: [{ type: "tool_use", id, name: "mcp__findwright__find", input: { query: "where" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: answer }] } },
  ]);
  const read = { type: "tool_use", id: "r0", name: "Read", input: { file_path: join(ctx.repo, "src/a.mjs") } };
  rows.push({ type: "assistant", timestamp: at, message: { content: [read] } });
  writeFileSync(join(ctx.transcripts, "run.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  setShare(true);
  setProject(ctx.repo, "game");
  await send(ctx.repo, { now: NOW });
  const { searches, hits, bytes } = received[0];
  assert.deepEqual({ searches, hits, bytes },
    { searches: 1, hits: 1, bytes: Buffer.byteLength(big("src/a.mjs")) });
  assert.equal(checkSend(received[0]).ok, true, "the counter accepts the send");
});

test("bytes count at most 65536 per answer", async () => {
  const big = { answer: `src/a.mjs\n${"x".repeat(70000)}`, opens: "src/a.mjs" };
  writeSession("sized", [big, hitSearch], 2 * HOUR);
  setShare(true);
  setProject(ctx.repo, "game");
  await send(ctx.repo, { now: NOW });
  assert.equal(received[0].bytes, 65536 + Buffer.byteLength(answerOf(hitSearch, 1)));
});
