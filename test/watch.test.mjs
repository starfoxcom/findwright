import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { openIndex, refresh, refreshPaths } from "../src/store.mjs";
import { TreeWatcher, watchTree } from "../src/watch.mjs";

const isWatched = process.platform === "win32";

// A repo with tracked files in a folder tree, an untracked .gitignore and nothing ignored yet.
function repo() {
  const root = mkdtempSync(join(tmpdir(), "findwright-watch-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, "dir", "sub"), { recursive: true });
  writeFileSync(join(root, "a.js"), "const alpha = 1;\n");
  writeFileSync(join(root, "dir", "b.js"), "const bravo = 2;\n");
  writeFileSync(join(root, "dir", "sub", "c.js"), "const charlie = 3;\n");
  writeFileSync(join(root, ".gitignore"), "build/\n*.log\n");
  execFileSync("git", ["add", "a.js", "dir"], { cwd: root });
  return root;
}

test("a refresh of the changed paths leaves the index as a full refresh would", async (t) => {
  const outside = mkdtempSync(join(tmpdir(), "findwright-outside-"));
  const cases = [
    ["an edited file", (root) => writeFileSync(join(root, "a.js"), "const alpha = 10;\n"), { "a.js": false }],
    ["an edit reported in another case", (root) => writeFileSync(join(root, "a.js"), "const alpha = 10;\n"),
      { "A.js": false }],
    ["a new file", (root) => writeFileSync(join(root, "new.js"), "x\n"), { "new.js": true }],
    ["a new ignored file", (root) => writeFileSync(join(root, "x.log"), "x\n"), { "x.log": true }],
    ["a new secret file", (root) => writeFileSync(join(root, ".env"), "TOKEN=x\n"), { ".env": true }],
    ["a deleted file", (root) => rmSync(join(root, "dir", "b.js")), { "dir/b.js": true }],
    ["a deleted folder", (root) => rmSync(join(root, "dir"), { recursive: true }), { dir: true }],
    ["a folder moved in with its own generated mark", (root) => {
      const folder = mkdtempSync(join(outside, "moved-"));
      writeFileSync(join(folder, "d.js"), "const delta = 4;\n");
      writeFileSync(join(folder, ".gitattributes"), "d.js linguist-generated\n");
      renameSync(folder, join(root, "moved"));
    }, { moved: true }],
    ["a renamed folder", (root) => renameSync(join(root, "dir"), join(root, "dir2")), { dir: true, dir2: true }],
    ["a new file in an ignored folder", (root) => {
      mkdirSync(join(root, "build"));
      writeFileSync(join(root, "build", "out.js"), "x\n");
    }, { build: true, "build/out.js": true }],
  ];
  for (const [name, change, paths] of cases) {
    await t.test(name, () => {
      const root = repo();
      const db = openIndex(root);
      try {
        refresh(db, root);
        change(root);
        refreshPaths(db, root, new Map(Object.entries(paths)));
        const after = refresh(db, root);
        assert.deepEqual([after.changed, after.removed], [0, 0], "a full refresh finds nothing left to do");
      } finally {
        db.close();
      }
    });
  }
});

test("the watcher reports every change made before the call", { skip: !isWatched }, async () => {
  const root = repo();
  mkdirSync(join(root, ".findwright"));
  const watcher = watchTree(root);
  try {
    assert.deepEqual(await watcher.changes(), { full: true }, "the first call checks everything");
    writeFileSync(join(root, "a.js"), "const alpha = 10;\n");
    writeFileSync(join(root, ".findwright", "index.db"), "x");
    const plan = await watcher.changes();
    assert.equal(plan.full, false, "an edit is reported by path");
    assert.ok(plan.paths.has("a.js"), "the edit made just before the call is in it");
    assert.ok(![...plan.paths.keys()].some((path) => path.startsWith(".findwright")), "the index's own files are not");
    writeFileSync(join(root, ".gitignore"), "*.tmp\n");
    assert.deepEqual(await watcher.changes(), { full: true }, "a .gitignore change checks everything");
    watcher.reset();
    assert.deepEqual(await watcher.changes(), { full: true }, "a failed refresh checks everything next");
  } finally {
    watcher.close();
  }
});

test("an overflow while a call waits costs that call one full check, not the watcher", async () => {
  const root = repo();
  mkdirSync(join(root, ".findwright"));
  let report;
  const watcher = new TreeWatcher(root, { watchFolder: (_folder, _options, listener) => {
    report = listener;
    return Object.assign(new EventEmitter(), { close() {} });
  } });
  const cookieEvent = () => `.findwright/${readdirSync(join(root, ".findwright"))[0]}`;
  const waiting = watcher.changes();
  report("change", null);
  assert.deepEqual(await waiting, { full: true }, "the waiting call gets a full check at once");
  const next = watcher.changes();
  report("rename", cookieEvent());
  assert.equal((await next).full, false, "the next call is still served by the watcher");
});

test("a server's search sees the edits, new files and deletes made between calls", async () => {
  const root = repo();
  const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
  const child = spawn(process.execPath, [server], { env: { ...process.env,
    FINDWRIGHT_HOME: mkdtempSync(join(tmpdir(), "findwright-home-")), FINDWRIGHT_ROOT: root } });
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  const filesWith = async (pattern) => {
    const reply = once(lines, "line");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call",
      params: { name: "search", arguments: { patterns: [pattern] } } })}\n`);
    const text = JSON.parse((await reply)[0]).result.content.map((part) => part.text).join("\n");
    return ["a.js", "new.js", "dir/b.js"].filter((path) => text.includes(path));
  };
  try {
    assert.deepEqual(await filesWith("alpha"), ["a.js"], "the first search");
    writeFileSync(join(root, "a.js"), "const echo = 5;\n");
    assert.deepEqual(await filesWith("echo"), ["a.js"], "an edit");
    writeFileSync(join(root, "new.js"), "const foxtrot = 6;\n");
    assert.deepEqual(await filesWith("foxtrot"), ["new.js"], "a new file");
    rmSync(join(root, "dir", "b.js"));
    assert.deepEqual(await filesWith("bravo"), [], "a deleted file");
  } finally {
    child.stdin.end();
    await once(child, "exit");
  }
});
