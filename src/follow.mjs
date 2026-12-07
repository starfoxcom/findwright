// Installs the helper release the plugin pins. Each plugin version pins one helper release by its
// SHA-256 in its helper.json; setup and /findwright:update download that release, check it, install
// it into a staging folder of its own and swap it in. Nothing else installs the helper: a server
// that finds its helper behind the plugin only says so. A failed or interrupted install leaves the
// installed helper as it was. Runs at once each stage in a folder of their own, and the swap itself
// runs under a lock, so only one run moves folders.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync }
  from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { claudeConfigDir, findwrightHome } from "./paths.mjs";

const RELEASES = "https://github.com/starfoxcom/findwright/releases/download/";
const DOWNLOAD_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 2 * 60 * 1000;
// Older than a whole download and install, so the run that made it has ended.
const STAGING_AGE_MS = 10 * 60 * 1000;
const STAGING_PREFIX = ".staging-";
const OLD_SUFFIX = ".old-";
const SWAP_LOCK = ".swap-lock.sqlite";
const SQLITE_BUSY = 5;
const SWAP_WAIT_MS = 10_000;

const noticeFile = (env) => join(findwrightHome(env), "behind-notice.json");
const installedEntry = (folder, ...parts) => join(folder, "node_modules", "findwright", ...parts);

/** The folder setup installs the helper into: `<FindWright home>/helper`. */
export function helperFolder(env = process.env) {
  return join(findwrightHome(env), "helper");
}

const realPath = (path) => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

/** True when `file` belongs to the helper setup installed, not a checkout or another copy. */
export function isInstalledHelper(file, env = process.env) {
  const path = relative(realPath(installedEntry(helperFolder(env))), realPath(file));
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

// Compared in the form fetch requests, so `..` segments cannot lead outside the releases.
const isReleaseUrl = (url) => {
  try {
    return typeof url === "string" && new URL(url).href === url && url.startsWith(RELEASES);
  } catch {
    return false;
  }
};

// The version reaches the session's start notice, so it must be a plain version and nothing more.
const PLAIN_VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;

const isPin = (pin) => typeof pin?.version === "string" && PLAIN_VERSION.test(pin.version)
  && typeof pin.node?.file === "string"
  && /^[\w.+-]+\.tgz$/.test(pin.node.file) && isReleaseUrl(pin.node.url) && typeof pin.node.sha256 === "string"
  && /^[0-9a-f]{64}$/.test(pin.node.sha256);

function rankInstalls(a, b) {
  const scope = (install) => (install.scope === "user" ? 1 : 0);
  const time = (install) => Date.parse(install.lastUpdated) || 0;
  return scope(b) - scope(a) || time(b) - time(a);
}

/**
 * The helper release the plugin in `pluginRoot` pins (`{ version, node: { file, url, sha256 } }`),
 * read from its `helper.json`, or null when the folder holds no pin or the pin is not a release's.
 */
export function pinAt(pluginRoot) {
  try {
    const pin = JSON.parse(readFileSync(join(pluginRoot, "helper.json"), "utf8"));
    return isPin(pin) ? pin : null;
  } catch {
    return null;
  }
}

/**
 * The helper release the installed FindWright plugin pins, read from Claude Code's list of installed
 * plugins, or null when no plugin is installed or its pin cannot be read. A user-scope install wins
 * over others; among equals, the newest update.
 */
export function pluginPin(env = process.env) {
  const config = claudeConfigDir(env);
  let installs;
  try {
    const plugins = JSON.parse(readFileSync(join(config, "plugins", "installed_plugins.json"), "utf8")).plugins;
    installs = Object.entries(plugins ?? {})
      .filter(([key, list]) => key.startsWith("findwright@") && Array.isArray(list))
      .flatMap(([, list]) => list)
      .filter((install) => typeof install?.installPath === "string");
  } catch {
    return null;
  }
  // An install whose folder is gone or holds no pin is skipped.
  return installs.sort(rankInstalls).map((install) => pinAt(install.installPath)).find(Boolean) ?? null;
}

/** The version of the helper installed under `folder`, or null when none is. */
export function installedVersion(folder) {
  try {
    return JSON.parse(readFileSync(installedEntry(folder, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
}

/** The npm that ships with this Node, run by Node itself, so no shell parses the arguments. */
function npmCli() {
  const nodeFolder = dirname(process.execPath);
  const candidates = [
    join(nodeFolder, "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeFolder, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const cli = candidates.find((file) => existsSync(file));
  if (!cli) throw new Error("npm was not found next to Node");
  return cli;
}

/** Installs a downloaded release file into `folder`, with setup's npm line. */
export function installRelease(folder, file) {
  const args = [npmCli(), "install", "--prefix", folder, "--no-save", "--ignore-scripts", "--no-audit",
    "--no-fund", "--offline", file];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
      timeout: INSTALL_TIMEOUT_MS });
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else if (signal) reject(new Error(`npm install was stopped (${signal}) after its two-minute limit`));
      else reject(new Error(`npm install failed: ${errors.trim().split("\n").at(-1) || `exit ${code}`}`));
    });
  });
}

async function download(pin, fetchRelease) {
  const response = await fetchRelease(pin.node.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`the download failed (HTTP ${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== pin.node.sha256) {
    throw new Error("the download does not match the SHA-256 the plugin pins");
  }
  return bytes;
}

const removeQuietly = (path) => {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // One that cannot be removed now is tried again on the next run.
  }
};

const isOlderThan = (path, ms) => {
  try {
    return Date.now() - statSync(path).mtimeMs > ms;
  } catch {
    return false;
  }
};

/**
 * Runs `swap` holding the helper's swap lock and returns what it returns. The lock is an exclusive
 * transaction on a SQLite file in the helper folder, so it rests on the operating system's file lock,
 * which the system drops when the process holding it ends: a run stopped mid-swap leaves no lock to
 * take over. Another run's swap ends within milliseconds, so this waits for it. `swap` runs
 * synchronously, so the lock is never held across an await.
 */
export async function withSwapLock(helper, swap) {
  mkdirSync(helper, { recursive: true });
  const lock = new DatabaseSync(join(helper, SWAP_LOCK));
  try {
    for (let waited = 0; ; waited += 100) {
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (error.errcode !== SQLITE_BUSY) throw error;
        if (waited >= SWAP_WAIT_MS) throw new Error("another update kept the helper locked");
        await sleep(100);
      }
    }
    return swap();
  } finally {
    // Nothing was written; closing the connection ends the transaction and releases the lock.
    lock.close();
  }
}

// Puts the staged helper in place with two renames, putting the old one back when the second
// fails, and clears old copies a stopped swap left. Runs only under the swap lock, so no other run
// is moving folders. Returns false when another run already put the same version in place.
function swapIn(helper, staging) {
  const live = installedEntry(helper);
  const modules = dirname(live);
  mkdirSync(modules, { recursive: true });
  for (const name of readdirSync(modules).filter((n) => n.startsWith(`findwright${OLD_SUFFIX}`))) {
    removeQuietly(join(modules, name));
  }
  if (installedVersion(helper) === installedVersion(staging)) return false;
  const old = `${live}${OLD_SUFFIX}${randomUUID()}`;
  const hadOld = existsSync(live);
  if (hadOld) renameSync(live, old);
  try {
    renameSync(installedEntry(staging), live);
  } catch (error) {
    if (hadOld) renameSync(old, live);
    throw error;
  }
  removeQuietly(old);
  return true;
}

// Staging folders a stopped run left behind, once no run can still be using them.
function clearStaging(helper) {
  let names;
  try {
    names = readdirSync(helper);
  } catch {
    return;
  }
  for (const name of names.filter((n) => n.startsWith(STAGING_PREFIX))) {
    const path = join(helper, name);
    if (isOlderThan(path, STAGING_AGE_MS)) removeQuietly(path);
  }
}

/**
 * Brings the helper to the version `pin` names: `{ from, to }` once this run installed it,
 * `{ from, to, error }` when the download or the install failed (the old helper stays), or null when
 * there was nothing to do, another run having installed it included. Only the run that installed it
 * reports it.
 */
export async function followPlugin({ pin, ownVersion, helper, fetchRelease = fetch, install = installRelease }) {
  if (!pin || pin.version === ownVersion) return null;
  const outcome = { from: ownVersion, to: pin.version };
  const staging = join(helper, `${STAGING_PREFIX}${randomUUID()}`);
  try {
    clearStaging(helper);
    mkdirSync(staging, { recursive: true });
    const file = join(staging, pin.node.file);
    writeFileSync(file, await download(pin, fetchRelease));
    await install(staging, file);
    const staged = installedVersion(staging);
    if (staged !== pin.version) throw new Error(`the install left version ${staged ?? "none"}`);
    return (await withSwapLock(helper, () => swapIn(helper, staging))) ? outcome : null;
  } catch (error) {
    // A run that failed while another one installed the same release has nothing left to report.
    if (installedVersion(helper) === pin.version) return null;
    return { ...outcome, error: error.name === "TimeoutError" ? "the download timed out" : error.message };
  } finally {
    removeQuietly(staging);
  }
}

/**
 * Runs the installed helper's model step, which fetches the meaning model it pins, as setup does,
 * and resolves to the step's line of JSON.
 */
export function modelStep(helper) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [installedEntry(helper, "src", "cli.mjs"), "model"],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => resolve({ error: error.message }));
    child.on("close", () => {
      try {
        resolve(JSON.parse(output.trim().split("\n").at(-1)));
      } catch {
        resolve({ error: "the model step printed no result" });
      }
    });
  });
}

// The day the behind notice was last given, or null when it never was or its file cannot be read.
function noticeGivenOn(env) {
  try {
    return JSON.parse(readFileSync(noticeFile(env), "utf8")).givenOn ?? null;
  } catch {
    return null;
  }
}

/**
 * The session's start notice for a helper at another version than the one `pin` names, once a day:
 * the first call on a day marks it given, so later calls that day return undefined, as do calls with
 * no pin or with the helper at the pinned version. It only reports; /findwright:update installs.
 */
export function behindNotice(pin, ownVersion, env = process.env, now = Date.now()) {
  if (!pin || pin.version === ownVersion) return undefined;
  const today = new Date(now).toLocaleDateString("en-CA");
  if (noticeGivenOn(env) === today) return undefined;
  mkdirSync(findwrightHome(env), { recursive: true });
  writeFileSync(noticeFile(env), JSON.stringify({ givenOn: today }));
  return `Tell the user in one line: FindWright's helper is ${ownVersion}, but the plugin pins `
    + `${pin.version}; /findwright:update installs the pinned release.`;
}
