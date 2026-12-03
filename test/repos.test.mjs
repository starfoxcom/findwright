import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addFolder, catalogFolders, catalogRepos, removeFolder } from "../src/repos.mjs";

// A folder holding `.git`, and `.findwright` when it uses FindWright.
function repoAt(path, usesFindwright = true) {
  mkdirSync(join(path, ".git"), { recursive: true });
  if (usesFindwright) mkdirSync(join(path, ".findwright"));
  return path;
}

test("the catalog holds each folder once and lists the repos in it that use FindWright", () => {
  const env = { FINDWRIGHT_HOME: mkdtempSync(join(tmpdir(), "findwright-home-")) };
  const first = mkdtempSync(join(tmpdir(), "findwright-repos-"));
  const second = mkdtempSync(join(tmpdir(), "findwright-repos-"));
  const app = repoAt(join(first, "app"));
  repoAt(join(first, "plain"), false);
  mkdirSync(join(first, "notes"));
  repoAt(join(second, "app"));
  const lone = repoAt(mkdtempSync(join(tmpdir(), "findwright-lone-")));

  addFolder(first, env);
  addFolder(first, env);
  addFolder(second, env);
  addFolder(lone, env);
  assert.deepEqual(catalogFolders(env), [first, second, lone], "a folder added twice is held once");
  assert.deepEqual(catalogRepos(env).map((repo) => repo.root), [app, lone],
    "a repo without FindWright and a plain folder are left out, and the first folder keeps a shared name");

  assert.deepEqual(removeFolder(first, env), [second, lone]);
  assert.equal(catalogRepos(env)[0].root, join(second, "app"), "the other repo of that name takes it");
  const file = join(first, "file.txt");
  writeFileSync(file, "");
  assert.throws(() => addFolder(file, env), /is not a folder/);
});
