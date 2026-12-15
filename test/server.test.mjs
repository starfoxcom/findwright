import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
// An empty FindWright home, so the counts read as off and the server never sends for real.
const env = { ...process.env, FINDWRIGHT_HOME: mkdtempSync(join(tmpdir(), "findwright-home-")) };

test("a message that is not an object gets an error, and the next one is still answered", () => {
  const input = ["null", "[]", "7", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })].join("\n") + "\n";
  const run = spawnSync(process.execPath, [server], { input, encoding: "utf8", timeout: 10_000, env });
  const replies = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(replies.slice(0, 3).map((r) => r.error?.code), [-32600, -32600, -32600]);
  assert.equal(replies[3].id, 1);
  assert.ok(replies[3].result.tools.length > 0);
});

test("the server starts and answers with sharing on and a project folder that does not exist", () => {
  const home = mkdtempSync(join(tmpdir(), "findwright-home-"));
  writeFileSync(join(home, "counts.json"), JSON.stringify({ asked: true, share: true, projects: {} }));
  const missingRoot = join(home, "no-such-repo");
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n";
  const run = spawnSync(process.execPath, [server],
    { input, encoding: "utf8", timeout: 10_000, env: { ...env, FINDWRIGHT_HOME: home, FINDWRIGHT_ROOT: missingRoot } });
  assert.equal(JSON.parse(run.stdout.trim()).id, 1);
});

test("a server open past the day's wait tries the counts send again on its next tool call", async () => {
  const home = mkdtempSync(join(tmpdir(), "findwright-home-"));
  const repo = mkdtempSync(join(tmpdir(), "findwright-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const stateFile = join(home, "counts.json");
  const writeLastTry = (lastTry) => writeFileSync(stateFile, JSON.stringify({ asked: true, share: true,
    projects: { [realpathSync.native(repo)]: { id: "a".repeat(32), kind: "game", lastTry } } }));
  const lastTry = () => Object.values(JSON.parse(readFileSync(stateFile, "utf8")).projects)[0].lastTry;
  writeLastTry(Date.now());
  const child = spawn(process.execPath, [server], { env: { ...env, FINDWRIGHT_HOME: home,
    FINDWRIGHT_ROOT: repo, FINDWRIGHT_TRANSCRIPTS: mkdtempSync(join(tmpdir(), "findwright-transcripts-")),
    FINDWRIGHT_COUNTER_URL: "http://127.0.0.1:1" } });
  const lines = createInterface({ input: child.stdout });
  const request = async (id, method, params) => {
    const reply = once(lines, "line");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return JSON.parse((await reply)[0]);
  };
  try {
    await request(1, "tools/list");
    const dayAgo = Date.now() - 25 * 60 * 60 * 1000;
    writeLastTry(dayAgo);
    assert.equal((await request(2, "tools/call", { name: "coverage", arguments: {} })).id, 2);
    for (let waited = 0; lastTry() === dayAgo && waited < 10_000; waited += 100) await sleep(100);
    assert.ok(lastTry() > dayAgo, "the tool call started a send, which records its try");
  } finally {
    child.stdin.end();
  }
});

// A git repo, with `.findwright/config.json` holding `config` when one is given.
function fittedRepo(config) {
  const repo = mkdtempSync(join(tmpdir(), "findwright-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  if (config) {
    mkdirSync(join(repo, ".findwright"));
    writeFileSync(join(repo, ".findwright", "config.json"), JSON.stringify(config));
  }
  return repo;
}

function instructionsAt(repo, home = env.FINDWRIGHT_HOME) {
  const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`;
  const run = spawnSync(process.execPath, [server],
    { input, encoding: "utf8", timeout: 10_000, env: { ...env, FINDWRIGHT_HOME: home, FINDWRIGHT_ROOT: repo } });
  return JSON.parse(run.stdout.trim()).result.instructions;
}

test("a session is sent to /findwright:fit when the repo has no rules, or its last sessions fell short", () => {
  assert.match(instructionsAt(fittedRepo()), /findwright:fit/, "no config");
  assert.equal(instructionsAt(fittedRepo({ rules: [] })), undefined, "fitted with no rules");
  const short = fittedRepo({ rules: [], goal: 90 });
  const log = (at) => writeFileSync(join(short, ".findwright", "hits.jsonl"), [1, 2, 3]
    .map((n) => JSON.stringify({ session: `s${n}`, at, scored: 10, hits: 5, misses: [] }) + "\n").join(""));
  log(new Date(Date.now() + 60_000).toISOString());
  assert.match(instructionsAt(short), /less often than the goal/, "three sessions at 50%");
  log("2020-01-01T00:00:00.000Z");
  assert.equal(instructionsAt(short), undefined, "the same sessions, then a fit saved after them");
  const refused = fittedRepo();
  mkdirSync(join(refused, ".findwright", "linked"), { recursive: true });
  assert.equal(instructionsAt(refused), undefined, "a .findwright folder holding more than plain files");
});

// Each call's answer, sent in order to a server running in `repo`.
function callTools(repo, calls) {
  const input = calls.map(([name, args], i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call",
    params: { name, arguments: args } })).join("\n") + "\n";
  const run = spawnSync(process.execPath, [server],
    { input, encoding: "utf8", timeout: 30_000, env: { ...env, FINDWRIGHT_ROOT: repo } });
  return run.stdout.trim().split("\n").map((line) => JSON.parse(line).result);
}

// The linear engine refuses `ignoreCase`, so these searches run on the full engine under a deadline.
test("a search the linear engine refuses answers from the server and the CLI, and the server stays up", () => {
  const repo = fittedRepo({ rules: [] });
  writeFileSync(join(repo, "notes.txt"), "a needle in the notes\n");
  spawnSync("git", ["add", "notes.txt"], { cwd: repo });
  const [ignoringCase, next] = callTools(repo,
    [["search", { patterns: ["NEEDLE"], ignoreCase: true }], ["search", { patterns: ["needle"] }]]);
  assert.match(ignoringCase?.content[0].text ?? "", /notes\.txt/, "the server's search that ignores case");
  assert.match(next?.content[0].text ?? "", /notes\.txt/, "the server's next search");
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [cli, "search", "NEEDLE", "-i"],
    { cwd: repo, encoding: "utf8", timeout: 30_000, env });
  assert.equal(run.status, 0, `the CLI's search that ignores case exits cleanly: ${run.stderr}`);
  assert.match(run.stdout, /notes\.txt/, "the CLI's search that ignores case");
});

test("a call with a bad argument names it and never opens the index", () => {
  const cases = [
    ["an argument the tool does not take", "outline", { file: "a.js" },
      /outline has no argument `file`; it takes `path` \(a string\)/],
    ["a missing required argument", "outline", {}, /outline needs `path`, a string/],
    ["a null required argument", "find", { query: null }, /find needs `query`, a string/],
    ["a string where a list belongs", "search", { patterns: "x" }, /`patterns` in search must be a list of strings/],
    ["a list holding a number", "search", { patterns: ["x", 1] }, /`patterns` in search must be a list of strings/],
    ["a number given as text", "symbols", { query: "x", limit: "3" }, /`limit` in symbols must be a number/],
    ["arguments that are not an object", "coverage", [], /coverage takes its arguments as an object/],
    ["a tool name the object inherits", "constructor", {}, /No tool named constructor/],
  ];
  const repo = fittedRepo({ rules: [] });
  const answers = callTools(repo, cases.map(([, name, args]) => [name, args]));
  cases.forEach(([label, , , message], i) => {
    assert.equal(answers[i].isError, true, label);
    assert.match(answers[i].content[0].text, message, label);
  });
  assert.deepEqual(readdirSync(join(repo, ".findwright")), ["config.json"], "no index was built");
  const [nullOptional] = callTools(repo, [["symbols", { query: "x", kind: null, globs: null }]]);
  assert.equal(nullOptional.isError, undefined, "a null optional argument counts as left out");
});

test("a search names another repo from the catalog and answers from that repo's index", () => {
  const parent = mkdtempSync(join(tmpdir(), "findwright-repos-"));
  const [here, there, bare] = ["here", "there", "bare"].map((name) => join(parent, name));
  for (const repo of [here, there, bare]) {
    mkdirSync(repo);
    spawnSync("git", ["init", "-q"], { cwd: repo });
  }
  for (const repo of [here, there]) {
    mkdirSync(join(repo, ".findwright"));
    writeFileSync(join(repo, ".findwright", "config.json"), JSON.stringify({ rules: [] }));
  }
  writeFileSync(join(there, "notes.txt"), "the needle is here\n");
  spawnSync("git", ["add", "notes.txt"], { cwd: there });
  const home = mkdtempSync(join(tmpdir(), "findwright-home-"));
  writeFileSync(join(home, "repos.json"), JSON.stringify({ folders: [parent] }));
  const input = [{ patterns: ["needle"], repo: "there" }, { patterns: ["needle"], repo: "bare" }]
    .map((args, i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call",
      params: { name: "search", arguments: args } })).join("\n") + "\n";
  const serverEnv = { ...env, FINDWRIGHT_HOME: home, FINDWRIGHT_ROOT: here };
  const run = spawnSync(process.execPath, [server], { input, encoding: "utf8", timeout: 30_000, env: serverEnv });
  const [found, refused] = run.stdout.trim().split("\n").map((line) => JSON.parse(line).result);
  assert.match(found.content[0].text, /^In there at .*there; its paths are relative to that folder\.$/);
  assert.match(found.content[1].text, /^notes\.txt\n {2}1: the needle is here/);
  assert.equal(refused.isError, true, "a repo without FindWright is not in the catalog");
  assert.match(refused.content[0].text, /No catalogued repo named bare; the repos are here, there\./);
  assert.equal(existsSync(join(here, ".findwright", "index.db")), false, "the session's own index stays unopened");
  const ownInput = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "search", arguments: { patterns: ["needle"], repo: "here" } } })}\n`;
  const own = spawnSync(process.execPath, [server],
    { input: ownInput, encoding: "utf8", timeout: 30_000, env: serverEnv });
  assert.match(JSON.parse(own.stdout).result.content[0].text, /^In here at /, "naming its own repo still says where");
});

test("a server whose helper was replaced under it says so in every answer", async () => {
  const copy = mkdtempSync(join(tmpdir(), "findwright-helper-"));
  cpSync(fileURLToPath(new URL("../src", import.meta.url)), join(copy, "src"), { recursive: true });
  const packageFile = join(copy, "package.json");
  writeFileSync(packageFile, JSON.stringify({ name: "findwright", version: "2.0.0", type: "module" }));
  const child = spawn(process.execPath, [join(copy, "src", "server.mjs")],
    { env: { ...env, FINDWRIGHT_ROOT: fittedRepo({ rules: [] }) } });
  const lines = createInterface({ input: child.stdout });
  const firstText = async (id) => {
    const reply = once(lines, "line");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
      params: { name: "coverage", arguments: {} } })}\n`);
    return JSON.parse((await reply)[0]).result.content[0].text;
  };
  try {
    assert.doesNotMatch(await firstText(1), /reconnect/, "the copy on disk is the one running");
    writeFileSync(packageFile, JSON.stringify({ name: "findwright", version: "2.1.0", type: "module" }));
    assert.match(await firstText(2), /FindWright 2\.1\.0 is installed, but this session's server still runs 2\.0\.0/);
  } finally {
    child.stdin.end();
  }
});

test("a session started after a failed counts send is told once a day", () => {
  const home = mkdtempSync(join(tmpdir(), "findwright-home-"));
  const repo = fittedRepo({ rules: [] });
  const project = { id: "a".repeat(32), kind: "game", lastTry: Date.now(), failedAt: Date.now() };
  writeFileSync(join(home, "counts.json"), JSON.stringify({ asked: true, share: true,
    projects: { [realpathSync.native(repo)]: project } }));
  assert.match(instructionsAt(repo, home), /last send failed/);
  assert.equal(instructionsAt(repo, home), undefined, "a second session the same day");
});

// A helper at `version` where setup installs it under `home`, running this checkout's code.
function installedHelper(home, version) {
  const helper = join(home, "helper", "node_modules", "findwright");
  cpSync(fileURLToPath(new URL("../src", import.meta.url)), join(helper, "src"), { recursive: true });
  writeFileSync(join(helper, "package.json"), JSON.stringify({ name: "findwright", version, type: "module" }));
  return helper;
}

// A Claude Code config folder whose installed FindWright plugin pins the helper at `version`.
function configPinning(version) {
  const config = mkdtempSync(join(tmpdir(), "findwright-config-"));
  const plugin = join(config, "plugins", "cache", "findwright");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "helper.json"), JSON.stringify({ version, node: { file: `findwright-${version}.tgz`,
    url: `https://github.com/starfoxcom/findwright/releases/download/v${version}/findwright-${version}.tgz`,
    sha256: "0".repeat(64) } }));
  writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2,
    plugins: { "findwright@wrights": [{ scope: "user", installPath: plugin }] } }));
  return config;
}

test("a server behind the plugin's pin downloads nothing and names /findwright:update once a day", async () => {
  const home = mkdtempSync(join(tmpdir(), "findwright-home-"));
  const helper = installedHelper(home, "2.1.0");
  const repo = fittedRepo({ rules: [] });
  const serverEnv = { ...env, FINDWRIGHT_HOME: home, FINDWRIGHT_ROOT: repo,
    CLAUDE_CONFIG_DIR: configPinning("99.0.0") };
  const instructions = () => {
    const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`;
    const run = spawnSync(process.execPath, [join(helper, "src", "server.mjs")],
      { input, encoding: "utf8", timeout: 10_000, env: serverEnv });
    return JSON.parse(run.stdout.trim()).result.instructions;
  };
  assert.match(instructions(), /helper is 2\.1\.0, but the plugin pins 99\.0\.0; \/findwright:update installs/);
  // Long enough for a background install to have made its staging folder or saved its result.
  await sleep(2000);
  assert.deepEqual(readdirSync(join(home, "helper")), ["node_modules"], "no staging folder or swap lock");
  assert.equal(JSON.parse(readFileSync(join(helper, "package.json"), "utf8")).version, "2.1.0");
  assert.equal(existsSync(join(home, "follow.json")), false, "no install result was saved");
  assert.equal(instructions(), undefined, "a second session start the same day");
});
