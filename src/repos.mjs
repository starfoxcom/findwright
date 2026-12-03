// The catalog of other repos a session may search: the folders the user added, each read as the
// repo it is or the repos directly inside it that use FindWright (a `.findwright/` folder). Each
// repo keeps its own index; the catalog only says where the indexes are.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { findwrightHome } from "./paths.mjs";

const catalogFile = (env) => join(findwrightHome(env), "repos.json");

/** The folders the user added, as absolute paths; none when the catalog is missing or unreadable. */
export function catalogFolders(env = process.env) {
  try {
    const { folders } = JSON.parse(readFileSync(catalogFile(env), "utf8"));
    return Array.isArray(folders) ? folders.filter((f) => typeof f === "string" && isAbsolute(f)) : [];
  } catch {
    return [];
  }
}

function writeFolders(folders, env) {
  mkdirSync(findwrightHome(env), { recursive: true });
  writeFileSync(catalogFile(env), `${JSON.stringify({ folders }, null, 2)}\n`);
}

const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Adds a folder to the catalog and returns the folders; throws when it is not a folder. */
export function addFolder(folder, env = process.env) {
  const path = resolve(folder);
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${path} is not a folder`);
  const folders = catalogFolders(env);
  if (!folders.some((f) => samePath(f, path))) writeFolders([...folders, path], env);
  return catalogFolders(env);
}

/** Takes a folder out of the catalog and returns the folders left. */
export function removeFolder(folder, env = process.env) {
  const path = resolve(folder);
  writeFolders(catalogFolders(env).filter((f) => !samePath(f, path)), env);
  return catalogFolders(env);
}

const usesFindwright = (folder) => existsSync(join(folder, ".git"))
  && statSync(join(folder, ".findwright"), { throwIfNoEntry: false })?.isDirectory() === true;

function reposIn(folder) {
  if (usesFindwright(folder)) return [folder];
  let names;
  try {
    names = readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return names.filter((entry) => entry.isDirectory()).map((entry) => join(folder, entry.name))
    .filter(usesFindwright);
}

/**
 * The catalogued repos, each `{ name, root }`, named by their folder. Of two repos with one name,
 * the one in the folder added first keeps it, and the other is left out until renamed.
 */
export function catalogRepos(env = process.env) {
  const repos = [];
  for (const folder of catalogFolders(env)) {
    for (const root of reposIn(folder)) {
      const name = basename(root);
      if (!repos.some((repo) => samePath(repo.name, name))) repos.push({ name, root });
    }
  }
  return repos;
}

/** The catalogued repo of that name; throws, naming the repos there are, when none has it. */
export function repoNamed(name, env = process.env) {
  const repos = catalogRepos(env);
  const repo = repos.find((r) => samePath(r.name, name));
  if (repo) return repo;
  const known = repos.map((r) => r.name).join(", ") || "none; add a folder with `findwright repos add`";
  throw new Error(`No catalogued repo named ${name}; the repos are ${known}.`);
}
