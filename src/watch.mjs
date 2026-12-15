// Watches a repo's working tree between tool calls, so the next call can bring the index up to date
// from the paths that changed instead of listing and checking every file. It works the way Watchman
// and git's builtin file monitor do. Before each call it writes a cookie file and waits for that
// file's event, and since events arrive in order, every change made before the call has been seen
// once the cookie has. Whenever the watcher cannot vouch for what it saw, the call checks everything.

import { unlinkSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

// Linux's recursive watch walks every folder with inotify and runs into the system's watch limits,
// so there every call keeps checking every file.
const WATCHED_PLATFORMS = new Set(["win32", "darwin"]);
// Past this many changed paths, checking every file costs less than checking each one.
const MAX_CHANGED_PATHS = 256;
// A full check at least this often, for the changes no event in the tree reports: a global
// excludes file, or git starting or stopping to track a file without the file changing.
const FULL_CHECK_EVERY_MS = 5 * 60 * 1000;
// How long a cookie's event may take; one that never comes gives the watcher up for the session.
const COOKIE_TIMEOUT_MS = 1000;
// New files git does not list, remembered until the next full check, so a build writing into an
// ignored folder does not send every call to git.
const MAX_UNLISTED = 10_000;

const FULL = Object.freeze({ full: true });

/**
 * Starts watching `root`, or returns null where watching is not supported or fails to start.
 * `changes()` resolves to `{ full: true }` when the next refresh must check every file, or to
 * `{ full: false, paths }`: each path that changed since the last call, mapped to whether it was
 * created, deleted or renamed. The watcher never keeps the process alive.
 */
export function watchTree(root, { platform = process.platform } = {}) {
  if (!WATCHED_PLATFORMS.has(platform)) return null;
  try {
    return new TreeWatcher(root);
  } catch {
    return null;
  }
}

class TreeWatcher {
  #root;
  #handle;
  #paths = new Map();
  #needsFull = true;
  #lastFull = 0;
  #isBroken = false;
  #cookies = new Map();
  #cookieCount = 0;
  #unlisted = new Set();

  constructor(root) {
    this.#root = root;
    this.#handle = watch(root, { recursive: true, persistent: false },
      (type, name) => this.#onChange(type, name));
    this.#handle.on("error", () => this.#giveUp());
  }

  async changes() {
    if (this.#isBroken) return FULL;
    if (!(await this.#sync())) {
      this.#giveUp();
      return FULL;
    }
    const paths = this.#paths;
    this.#paths = new Map();
    if (this.#needsFull || Date.now() - this.#lastFull >= FULL_CHECK_EVERY_MS) {
      this.#needsFull = false;
      this.#lastFull = Date.now();
      this.#unlisted.clear();
      return FULL;
    }
    return { full: false, paths };
  }

  // A refresh that failed leaves the index's state unknown, so the next call checks everything.
  reset() {
    this.#needsFull = true;
  }

  // New files the refresh found git does not list: their next changes are left out.
  remember(unlisted) {
    for (const path of unlisted) {
      if (this.#unlisted.size >= MAX_UNLISTED) return;
      this.#unlisted.add(path);
    }
  }

  close() {
    this.#handle.close();
  }

  #giveUp() {
    this.#isBroken = true;
    this.#handle.close();
  }

  // An event with no file name says something changed but not what: Node never promises the name,
  // and an overflow, where the system dropped events it could not hold, reports none.
  #onChange(type, name) {
    if (name == null) {
      this.#needsFull = true;
      return;
    }
    const path = String(name).replaceAll("\\", "/");
    if (path === ".git" || path.startsWith(".git/")) {
      // The excludes and attributes files in .git/info change what git lists; the rest of .git,
      // rewritten by every status and commit, leaves the working tree's files as they were.
      if (path.startsWith(".git/info/")) this.#needsFull = true;
      return;
    }
    if (path === ".findwright" || path.startsWith(".findwright/")) {
      const file = path.slice(".findwright/".length);
      this.#cookies.get(file)?.();
      if (file === "config.json") this.#needsFull = true;
      return;
    }
    const file = path.slice(path.lastIndexOf("/") + 1);
    if (file === ".gitignore" || file === ".gitattributes") this.#needsFull = true;
    if (this.#needsFull || this.#unlisted.has(path)) return;
    this.#paths.set(path, type === "rename" || this.#paths.get(path) === true);
    if (this.#paths.size > MAX_CHANGED_PATHS) {
      this.#needsFull = true;
      this.#paths.clear();
    }
  }

  // Writes a cookie file and resolves to whether its event came in time.
  #sync() {
    const name = `cookie-${process.pid}-${++this.#cookieCount}`;
    const file = join(this.#root, ".findwright", name);
    return new Promise((resolve) => {
      const finish = (isSeen) => {
        clearTimeout(timer);
        this.#cookies.delete(name);
        try { unlinkSync(file); } catch { /* never written, or already gone */ }
        resolve(isSeen);
      };
      const timer = setTimeout(() => finish(false), COOKIE_TIMEOUT_MS);
      this.#cookies.set(name, () => finish(true));
      try {
        writeFileSync(file, "");
      } catch {
        finish(false);
      }
    });
  }
}
