// Starts an entry point under V8's linear regex engine. Node takes the engine's flag only from the
// command line: refused in NODE_OPTIONS, and set at run time it makes some builds (Node 26 on macOS)
// abort the process on the next V8 context, a `vm` context or a worker. So a process started
// without the flag runs the same command again with it.

import { spawn } from "node:child_process";
import { constants } from "node:os";
import { hasLinearEngine, LINEAR_ENGINE_FLAG } from "./linear.mjs";

// Stop requests the child gets too, since a stop aimed at this process would leave it running.
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Runs the module at `entry` (a URL) here when this process has the linear engine. Otherwise runs
 * this command again with the engine's flag, on the same input and output, and exits as it does.
 */
export async function launch(entry) {
  if (hasLinearEngine) {
    await import(entry);
    return;
  }
  const child = spawn(process.execPath, [...process.execArgv, LINEAR_ENGINE_FLAG, ...process.argv.slice(1)],
    { stdio: "inherit", windowsHide: true });
  for (const signal of FORWARDED_SIGNALS) process.on(signal, () => child.kill(signal));
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
  });
  process.exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
}
