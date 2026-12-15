// Every pattern FindWright runs on a repo's files or paths goes through V8's linear-time regex engine
// (the `l` flag): it never backtracks, the same guarantee RE2 and ripgrep give, so no file, glob or
// rule a cloned repo carries can hang the index. Node turns the engine on only when started with
// its flag, which `launch.mjs` adds for every entry point.

/** The Node option that turns on the linear engine. */
export const LINEAR_ENGINE_FLAG = "--enable-experimental-regexp-engine";

/** True when this process was started with the linear engine. */
export const hasLinearEngine = (() => {
  try {
    new RegExp("", "l");
    return true;
  } catch {
    return false;
  }
})();

/** `source` compiled for the linear engine, or null when that engine cannot run it (back-references, lookarounds). */
export function linearRegExp(source, flags = "") {
  if (!hasLinearEngine) throw new Error(`FindWright needs Node started with ${LINEAR_ENGINE_FLAG}.`);
  try {
    return new RegExp(source, `${flags}l`);
  } catch {
    return null;
  }
}
