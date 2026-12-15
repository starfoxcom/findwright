import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHome } from "../src/home.mjs";
import { guidancePath, refreshGuidance } from "../src/guidance.mjs";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const HOOK_PATH = fileURLToPath(new URL("../hooks/findwright-first.mjs", import.meta.url));
const COMMAND = `node "${HOOK_PATH.replaceAll("\\", "/")}"`;
const MATCHER = "Grep|Glob|Bash|PowerShell";
const OUR_HOOK = { type: "command", command: COMMAND, timeout: 10 };

const dir = mkdtempSync(join(tmpdir(), "findwright-home-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function fileWith(name, text) {
  const file = join(dir, `${name}.json`);
  if (text !== undefined) writeFileSync(file, text);
  return file;
}
// The guidance file and the helper path it names stay inside the test folder too.
const isolated = { CLAUDE_CONFIG_DIR: join(dir, "config"), FINDWRIGHT_HOME: join(dir, "findwright") };
const envFor = (file) => ({ FINDWRIGHT_SETTINGS: file, ...isolated });
const readText = (file) => readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(readText(file));

test("the hook script the command points at exists", () => {
  assert.ok(existsSync(HOOK_PATH));
});

test("status on a missing settings file reports no hook and creates nothing", () => {
  const file = fileWith("missing");
  assert.deepEqual(runHome("status", envFor(file)), {
    ok: true,
    json: { settings: file, hook: false, others: [], autoUpdate: null, guidance: "missing" },
  });
  assert.equal(existsSync(file), false);
});

test("install-hook creates a missing settings file with the hook entry", () => {
  const file = fileWith("create");
  assert.deepEqual(runHome("install-hook", envFor(file)), {
    ok: true,
    json: { settings: file, installed: true, backup: null },
  });
  assert.deepEqual(readJson(file), {
    hooks: { PreToolUse: [{ matcher: MATCHER, hooks: [OUR_HOOK] }] },
  });
  assert.ok(readText(file).endsWith("}\n"));
});

test("install-hook is idempotent and leaves the file's bytes alone", () => {
  const file = fileWith("twice");
  runHome("install-hook", envFor(file));
  const before = readText(file);
  assert.deepEqual(runHome("install-hook", envFor(file)), {
    ok: true,
    json: { installed: false, already: true },
  });
  assert.equal(readText(file), before);
});

test("install-hook keeps other keys, hooks and entries, and backs the file up first", () => {
  const original = {
    model: "opus",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "notify" }] }],
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] },
        { matcher: MATCHER, hooks: [{ type: "command", command: "keep-me" }] },
      ],
    },
  };
  const text = JSON.stringify(original, null, 4);
  const file = fileWith("keep", text);
  assert.deepEqual(runHome("install-hook", envFor(file)), {
    ok: true,
    json: { settings: file, installed: true, backup: `${file}.bak` },
  });
  assert.equal(readText(`${file}.bak`), text);
  const expected = structuredClone(original);
  expected.hooks.PreToolUse.push({ matcher: MATCHER, hooks: [OUR_HOOK] });
  assert.deepEqual(readJson(file), expected);
});

test("install-hook refuses a file that is not valid JSON and leaves it untouched", () => {
  const text = '{"model": "opus",';
  const file = fileWith("broken", text);
  const result = runHome("install-hook", envFor(file));
  assert.equal(result.ok, false);
  assert.match(result.json.error, /not valid JSON/);
  assert.equal(readText(file), text);
  assert.equal(existsSync(`${file}.bak`), false);
});

test("remove-hook takes out our hook and the entry it leaves empty", () => {
  const file = fileWith("remove-created");
  runHome("install-hook", envFor(file));
  assert.deepEqual(runHome("remove-hook", envFor(file)), {
    ok: true,
    json: { settings: file, removed: true, backup: `${file}.bak` },
  });
  assert.deepEqual(readJson(file), { hooks: { PreToolUse: [] } });
});

test("install then remove leaves every existing entry as it was, whatever its shape", () => {
  const shapes = {
    "hooks not a list": { matcher: MATCHER, hooks: { command: "x" } },
    "no hooks": { matcher: MATCHER },
    "empty hooks": { matcher: MATCHER, hooks: [] },
    "extra keys": { matcher: MATCHER, hooks: [{ type: "command", command: "y" }], note: "mine" },
  };
  for (const [name, entry] of Object.entries(shapes)) {
    const original = { hooks: { PreToolUse: [entry] } };
    const file = fileWith(`shape-${name.replaceAll(" ", "-")}`, JSON.stringify(original));
    runHome("install-hook", envFor(file));
    assert.deepEqual(readJson(file).hooks.PreToolUse[0], entry, `${name}: install`);
    runHome("remove-hook", envFor(file));
    assert.deepEqual(readJson(file), original, `${name}: remove`);
  }
});

test("our hook moved by hand into another entry comes out without deleting that entry", () => {
  const moved = { matcher: MATCHER, hooks: [OUR_HOOK], note: "mine" };
  const file = fileWith("moved", JSON.stringify({ hooks: { PreToolUse: [moved] } }));
  runHome("remove-hook", envFor(file));
  assert.deepEqual(readJson(file), { hooks: { PreToolUse: [{ ...moved, hooks: [] }] } });
});

test("remove-hook keeps the other hooks in a shared matcher entry", () => {
  const original = {
    hooks: { PreToolUse: [{ matcher: MATCHER, hooks: [{ type: "command", command: "keep-me" }] }] },
  };
  const file = fileWith("remove-shared", JSON.stringify(original));
  runHome("install-hook", envFor(file));
  runHome("remove-hook", envFor(file));
  assert.deepEqual(readJson(file), original);
});

test("remove-hook without our hook changes nothing and creates nothing", () => {
  const text = '{"model": "x"}\n';
  const file = fileWith("none", text);
  assert.deepEqual(runHome("remove-hook", envFor(file)), {
    ok: true,
    json: { settings: file, removed: false, backup: null },
  });
  assert.equal(readText(file), text);
  const missing = fileWith("no-file");
  assert.equal(runHome("remove-hook", envFor(missing)).json.removed, false);
  assert.equal(existsSync(missing), false);
});

test("status lists other -first hook scripts, not ours and not other hooks", () => {
  const bindwright = {
    type: "command",
    command: "P:/Environment/python/python.exe",
    args: ["-I", "-c", "import runpy", "C:/Users/me/.claude/hooks/findwright-first.py"],
    timeout: 10,
  };
  const pushGuard = { type: "command", command: "python.exe", args: ["C:/x/push-guard.py"] };
  const pretool = [
    { matcher: "Grep|Glob|Bash", hooks: [bindwright] },
    { matcher: "Bash", hooks: [pushGuard] },
  ];
  const file = fileWith("others", JSON.stringify({ hooks: { PreToolUse: pretool } }));
  assert.deepEqual(runHome("status", envFor(file)).json, {
    settings: file,
    hook: false,
    others: ["findwright-first.py"],
    autoUpdate: null,
    guidance: "missing",
  });
  runHome("install-hook", envFor(file));
  assert.deepEqual(runHome("status", envFor(file)).json, {
    settings: file,
    hook: true,
    others: ["findwright-first.py"],
    autoUpdate: null,
    guidance: "missing",
  });
});

test("our hook written through a link counts as ours; another copy of the script does not", () => {
  // A junction on Windows, a directory symlink elsewhere: the path a home folder link gives.
  const link = join(dir, "linked-hooks");
  symlinkSync(dirname(HOOK_PATH), link, "junction");
  const throughLink = `node "${join(link, "findwright-first.mjs").replaceAll("\\", "/")}"`;
  const linked = { matcher: MATCHER, hooks: [{ ...OUR_HOOK, command: throughLink }] };
  const file = fileWith("linked", JSON.stringify({ hooks: { PreToolUse: [linked] } }));
  const status = runHome("status", envFor(file)).json;
  assert.deepEqual([status.hook, status.others], [true, []], "status");
  assert.equal(runHome("install-hook", envFor(file)).json.already, true, "install adds no second entry");
  runHome("remove-hook", envFor(file));
  assert.deepEqual(readJson(file), { hooks: { PreToolUse: [] } }, "remove takes it out");

  const copy = join(dir, "other-copy", "hooks", "findwright-first.mjs");
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, "");
  const other = { matcher: MATCHER, hooks: [{ ...OUR_HOOK, command: `node "${copy}"` }] };
  const otherFile = fileWith("other-copy", JSON.stringify({ hooks: { PreToolUse: [other] } }));
  const otherStatus = runHome("status", envFor(otherFile)).json;
  assert.deepEqual([otherStatus.hook, otherStatus.others], [false, ["findwright-first.mjs"]], "copy");
});

test("an unknown home action is refused with usage", () => {
  const result = runHome("bogus", envFor(fileWith("unknown")));
  assert.equal(result.ok, false);
  assert.match(result.json.error, /status/);
});

test("the CLI prints the status as one line of JSON", () => {
  const file = fileWith("cli");
  const result = spawnSync(process.execPath, [CLI, "home", "status"], {
    env: { ...process.env, FINDWRIGHT_SETTINGS: file, ...isolated },
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout),
    { settings: file, hook: false, others: [], autoUpdate: null, guidance: "missing" });
});

test("auto-update turns on for the wrights marketplace, keeps a user's entry and other keys, and turns off", () => {
  const theirs = { source: { source: "github", repo: "starfoxcom/wrights", ref: "main" } };
  const rows = [
    ["no settings file", undefined, { source: { source: "github", repo: "starfoxcom/wrights" }, autoUpdate: true }],
    ["an entry the user added", JSON.stringify({ extraKnownMarketplaces: { wrights: theirs } }),
      { ...theirs, autoUpdate: true }],
  ];
  for (const [index, [name, text, expected]] of rows.entries()) {
    const file = fileWith(`auto-${index}`, text);
    assert.equal(runHome("auto-update on", envFor(file)).json.changed, true, name);
    assert.deepEqual(readJson(file).extraKnownMarketplaces.wrights, expected, name);
    assert.equal(runHome("status", envFor(file)).json.autoUpdate, true, name);
  }
  const other = { source: {} };
  const file = fileWith("auto-keep", JSON.stringify({ theme: "dark", extraKnownMarketplaces: { other } }));
  runHome("auto-update on", envFor(file));
  assert.equal(runHome("auto-update on", envFor(file)).json.changed, false, "a second on changes nothing");
  runHome("auto-update off", envFor(file));
  const settings = readJson(file);
  assert.equal(settings.theme, "dark");
  assert.deepEqual(settings.extraKnownMarketplaces.other, { source: {} });
  assert.equal(runHome("status", envFor(file)).json.autoUpdate, false, "an off reads as false, not as never set");
});

test("the guidance is written naming the installed helper, kept current, and removed", () => {
  const env = envFor(fileWith("guidance"));
  const file = guidancePath(env);
  const status = () => runHome("status", env).json.guidance;
  assert.equal(refreshGuidance(env), false, "a refresh never writes guidance setup did not");
  assert.equal(existsSync(file), false);
  assert.deepEqual(runHome("install-guidance", env).json, { guidance: file, written: true });
  const helper = join(isolated.FINDWRIGHT_HOME, "helper", "node_modules", "findwright").replaceAll("\\", "/");
  assert.ok(readText(file).includes(`node "${helper}/src/cli.mjs" hits`), "the close step names the helper");
  assert.ok(!readText(file).includes("{{"), "no placeholder is left");
  assert.equal(status(), "current");
  assert.equal(runHome("install-guidance", env).json.written, false, "a second install changes nothing");
  writeFileSync(file, "an older text");
  assert.equal(status(), "outdated");
  assert.equal(refreshGuidance(env), true);
  assert.equal(status(), "current");
  assert.deepEqual(runHome("remove-guidance", env).json, { guidance: file, removed: true });
  assert.equal(status(), "missing");
});
