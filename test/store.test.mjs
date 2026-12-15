import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkOwnFolder, globToRegExp, listFiles, normalConfig, openIndex, refresh, withTextIndexRepair,
} from "../src/store.mjs";

test("globs match paths the way their syntax says", () => {
  const cases = [
    ["*.md", "docs/a.md", true],
    ["*.md", "a.mdx", false],
    ["page/**", "page/a/b.js", true],
    ["page/*.js", "page/a/b.js", false],
    ["**/test/*.mjs", "test/x.mjs", true],
    ["a?.js", "ab.js", true],
  ];
  for (const [glob, path, expected] of cases) assert.equal(globToRegExp(glob).test(path), expected, `${glob} on ${path}`);
});

test("a hostile glob is matched at once", () => {
  const glob = Array(30).fill("**a").join("") + "**b";
  const start = performance.now();
  globToRegExp(glob).test("a".repeat(400));
  assert.ok(performance.now() - start < 200, `took ${Math.round(performance.now() - start)} ms`);
});

function repo() {
  const root = mkdtempSync(join(tmpdir(), "findwright-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

test("the .findwright folder must be FindWright's own", async (t) => {
  await t.test("a repo with no folder, or with only its config, passes", () => {
    const root = repo();
    checkOwnFolder(root);
    mkdirSync(join(root, ".findwright"));
    writeFileSync(join(root, ".findwright", "config.json"), "{}");
    execFileSync("git", ["add", ".findwright/config.json"], { cwd: root });
    checkOwnFolder(root);
    rmSync(root, { recursive: true, force: true });
  });
  await t.test("a .findwright that is a file is refused", () => {
    const root = repo();
    writeFileSync(join(root, ".findwright"), "x");
    assert.throws(() => checkOwnFolder(root), /not a plain folder/);
    rmSync(root, { recursive: true, force: true });
  });
  await t.test("a folder inside it is refused", () => {
    const root = repo();
    mkdirSync(join(root, ".findwright", "index.db"), { recursive: true });
    assert.throws(() => checkOwnFolder(root), /not a plain file/);
    rmSync(root, { recursive: true, force: true });
  });
  await t.test("an index the repo commits is refused", () => {
    const root = repo();
    mkdirSync(join(root, ".findwright"));
    writeFileSync(join(root, ".findwright", "index.db"), "");
    execFileSync("git", ["add", "-f", ".findwright/index.db"], { cwd: root });
    assert.throws(() => checkOwnFolder(root), /the repo commits/);
    rmSync(root, { recursive: true, force: true });
  });
});

test("a config of the wrong shape is read as far as it is right, never thrown on", () => {
  const cases = [
    ["null", null],
    ["a string include", { include: "src" }],
    ["an object include", { include: {} }],
    ["a string exclude", { exclude: "x" }],
    ["a number in exclude", { exclude: [5, "dist/**"] }],
    ["rules as an object", { rules: {} }],
    ["a null rule", { rules: [null, { pattern: "x", kind: "k" }] }],
    ["rule globs as a string", { rules: [{ pattern: "x", kind: "k", globs: "*.md" }] }],
    ["an object kind", { rules: [{ pattern: "x", kind: {} }] }],
    ["a goal out of range", { goal: 500 }],
  ];
  for (const [name, raw] of cases) {
    const config = normalConfig(raw);
    assert.ok(Array.isArray(config.include) && config.include.every((g) => typeof g === "string"), name);
    assert.ok(config.exclude.every((g) => typeof g === "string"), name);
    assert.ok(config.rules.every((r) => typeof r.kind === "string" && Array.isArray(r.globs)), name);
    assert.ok(config.goal === undefined || (config.goal > 0 && config.goal <= 100), name);
  }
  assert.deepEqual(normalConfig({ exclude: [5, "dist/**"] }).exclude, ["dist/**"]);
});

test("an index committed under another case of the folder name is refused", () => {
  const root = repo();
  mkdirSync(join(root, ".findwright"));
  writeFileSync(join(root, ".findwright", "index.db"), "");
  execFileSync("git", ["add", "-f", ".findwright/index.db"], { cwd: root });
  execFileSync("git", ["mv", "-f", ".findwright/index.db", ".findwright/INDEX.db"], { cwd: root });
  assert.throws(() => checkOwnFolder(root), /the repo commits/);
  rmSync(root, { recursive: true, force: true });
});

test("an include that names one file, or uses only ?, takes that file in", () => {
  const root = repo();
  mkdirSync(join(root, "gen"));
  writeFileSync(join(root, "gen", "types.d.ts"), "x");
  writeFileSync(join(root, "gen", "file1.ts"), "x");
  writeFileSync(join(root, ".gitignore"), "gen/\n");
  const files = listFiles(root, normalConfig({ include: ["gen/types.d.ts", "gen/file?.ts"] }));
  assert.ok(files.includes("gen/types.d.ts") && files.includes("gen/file1.ts"), files.join(","));
  rmSync(root, { recursive: true, force: true });
});

test("files .gitattributes marks generated stay out unless an include names them", () => {
  const root = repo();
  writeFileSync(join(root, ".gitattributes"),
    "record.json linguist-generated\nlock.json linguist-generated=true\nkept.json -linguist-generated\n");
  for (const name of ["record.json", "lock.json", "kept.json", "app.js"]) writeFileSync(join(root, name), "x");
  assert.deepEqual(listFiles(root, normalConfig({})), [".gitattributes", "app.js", "kept.json"]);
  assert.ok(listFiles(root, normalConfig({ include: ["record.json"] })).includes("record.json"));
  writeFileSync(join(root, ".gitattributes"), "lock.json linguist-generated\n");
  assert.ok(listFiles(root, normalConfig({})).includes("record.json"), "an edited mark is read again");
  rmSync(root, { recursive: true, force: true });
});

test("a new rule in the config re-reads files that did not change", () => {
  const root = repo();
  writeFileSync(join(root, "schema.sql"), "CREATE TABLE projects (id TEXT);\n");
  const db = openIndex(root);
  const tables = () => db.prepare("SELECT name FROM symbols WHERE kind = 'table'").all().map((r) => r.name);
  refresh(db, root, normalConfig({}));
  assert.deepEqual(tables(), []);
  db.prepare("INSERT INTO embedded VALUES ('schema.sql')").run();
  const rule = { globs: ["**/*.sql"], kind: "table", pattern: "^CREATE TABLE (?<name>\\w+)" };
  assert.equal(refresh(db, root, normalConfig({ rules: [rule] })).reindexed, 1);
  assert.deepEqual(tables(), ["projects"]);
  assert.ok(db.prepare("SELECT 1 FROM embedded WHERE path = 'schema.sql'").get(), "the file's vectors are kept");
  const again = refresh(db, root, normalConfig({ rules: [rule] }));
  assert.equal(again.reindexed, 0, "an unchanged config re-reads nothing");
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("only another index format rebuilds an index, and a newer one is refused", () => {
  const root = repo();
  writeFileSync(join(root, "a.md"), "# A\n");
  const db = openIndex(root);
  refresh(db, root, normalConfig({}));
  const stored = () => db.prepare("SELECT value FROM settings WHERE key = 'extraction'").get().value;
  const { format } = JSON.parse(stored());
  const stamp = (fields) => db.prepare("UPDATE settings SET value = ? WHERE key = 'extraction'")
    .run(JSON.stringify({ rules: [], ...fields }));
  stamp({ engine: "999.0.0", format: format + 1 });
  assert.throws(() => refresh(db, root, normalConfig({})), /restart the session/, "a newer format is refused");
  assert.match(stored(), /999\.0\.0/, "a refused index keeps its stamp");
  const cases = [
    ["another release at the same format keeps the index", { engine: "999.0.0", format }, 0],
    ["an older format is rebuilt", { engine: "0.0.1", format: format - 1 }, 1],
    ["a stamp from before formats is rebuilt", { engine: "2.9.2" }, 1],
  ];
  for (const [name, fields, reindexed] of cases) {
    stamp(fields);
    assert.equal(refresh(db, root, normalConfig({})).reindexed, reindexed, name);
  }
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("a copy of another release at the same format leaves the index as it found it", () => {
  const root = repo();
  writeFileSync(join(root, "a.md"), "# A\n");
  const db = openIndex(root);
  refresh(db, root, normalConfig({}));
  const other = mkdtempSync(join(tmpdir(), "findwright-copy-"));
  cpSync(new URL("../src", import.meta.url), join(other, "src"), { recursive: true });
  writeFileSync(join(other, "package.json"), JSON.stringify({ version: "999.0.0", type: "module" }));
  const store = JSON.stringify(pathToFileURL(join(other, "src", "store.mjs")).href);
  execFileSync(process.execPath, ["--enable-experimental-regexp-engine", "--input-type=module", "-e",
    `const s = await import(${store}); const db = s.openIndex(${JSON.stringify(root)});`
    + ` s.refresh(db, ${JSON.stringify(root)}, s.normalConfig({})); db.close();`]);
  const changes = () => db.prepare("SELECT total_changes() AS n").get().n;
  const before = changes();
  assert.equal(refresh(db, root, normalConfig({})).reindexed, 0, "the other release's search rebuilt nothing");
  assert.equal(changes(), before, "nothing is written back after the other release searched");
  db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

// A repo of a few files indexed once, then its full-text index damaged the way SQLite's FTS5
// secure-delete mode leaves it: index entries for a row whose stored text is gone.
function damagedIndex() {
  const root = repo();
  for (let i = 0; i < 5; i++) writeFileSync(join(root, `f${i}.txt`), `alpha line ${i}\n`.repeat(20));
  const db = openIndex(root);
  refresh(db, root);
  // Node opens SQLite in defensive mode, which keeps FTS5's own tables read-only.
  const raw = new DatabaseSync(join(root, ".findwright", "index.db"), { defensive: false });
  raw.exec("DELETE FROM body_content WHERE id = (SELECT min(id) FROM body_content)");
  raw.close();
  const isWhole = () => {
    try {
      db.exec("INSERT INTO body(body) VALUES ('integrity-check')");
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(isWhole(), false, "the fixture is damaged");
  return { root, db, isWhole };
}

test("a damaged full-text index is rebuilt by the next refresh of a new copy", () => {
  const { root, db, isWhole } = damagedIndex();
  db.exec("DELETE FROM settings WHERE key = 'checked-with'");
  refresh(db, root);
  assert.equal(isWhole(), true);
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("a search that meets a damaged full-text index rebuilds it and answers", async () => {
  const { root, db, isWhole } = damagedIndex();
  const search = () => db.prepare("SELECT path FROM body WHERE body MATCH ?").all("alpha");
  const rows = await withTextIndexRepair(db, search);
  assert.equal(rows.length, 4);
  assert.equal(isWhole(), true);
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("FTS5 secure-delete, which damages the index under many small refreshes, is turned off", () => {
  const root = repo();
  writeFileSync(join(root, "a.txt"), "alpha\n");
  const db = openIndex(root);
  db.exec("INSERT INTO body(body, rank) VALUES ('secure-delete', 1)");
  refresh(db, root);
  assert.notEqual(db.prepare("SELECT v FROM body_config WHERE k = 'secure-delete'").get()?.v, 1);
  db.close();
  rmSync(root, { recursive: true, force: true });
});
