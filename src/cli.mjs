#!/usr/bin/env node
// findwright: build and query the project index from the shell.
//   findwright refresh
//   findwright search <regex> [<regex> ...] [--glob G] [-i] [-C N] [--all]
//   findwright symbols <name> [--kind K] [--glob G]
//   findwright outline <path>
//   findwright coverage
//   findwright find <question or name>
//   findwright hits [transcript]   (score the newest session, record it, say when to assess,
//                                   and estimate what its searches saved)
//   findwright assess              (why recorded searches missed, and what would fix it)
//   findwright home status|install-hook|remove-hook   (the search hook in Claude Code's settings)
//   findwright home auto-update on|off   (Claude Code's auto-update for the wrights marketplace)
//   findwright home install-guidance|remove-guidance   (the agent guidance in Claude Code's rules)
//   findwright follow [--plugin <folder>]   (install the helper release the plugin pins, then its model)
//   findwright counts status|share on|share off|project <kind>|send   (opt-in usage counts)
//   findwright model               (download the meaning model, check its pinned SHA-256, load it)
//   findwright try <rules.json>    (what draft rules would name, without writing the config)
//   findwright repos [add|remove <folder>]   (the catalog of other repos a search may name)
// Runs from the repo root (or any folder inside it).

import { gitRoot, openIndex, readConfig, refresh } from "./store.mjs";
import { coverage, outline, PATH_ONLY_NOTE, search, symbols } from "./query.mjs";
import { find } from "./find.mjs";
import { assess, DEFAULT_GOAL, recordSession } from "./hits.mjs";
import { send, setProject, setShare, status } from "./counts.mjs";
import { meaningModel } from "./meaning.mjs";
import { ensureModel, loadModel, MODEL } from "./embed.mjs";
import { runHome } from "./home.mjs";
import { readFileSync } from "node:fs";
import { tryRules } from "./trial.mjs";
import { addFolder, catalogFolders, catalogRepos, removeFolder } from "./repos.mjs";
import { followPlugin, helperFolder, installedVersion, modelStep, pinAt, pluginPin } from "./follow.mjs";

function parse(argv) {
  const opts = { positional: [], globs: [], ignoreCase: false, context: 0, all: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--glob") opts.globs.push(argv[++i]);
    else if (arg === "--kind") opts.kind = argv[++i];
    else if (arg === "-i") opts.ignoreCase = true;
    else if (arg === "--all") opts.all = true;
    else if (arg === "-C") opts.context = Number(argv[++i]);
    else opts.positional.push(arg);
  }
  return opts;
}

function printSearch(result) {
  for (const file of result.files) {
    console.log(file.path);
    if (!file.hits.length) console.log(`  ${PATH_ONLY_NOTE}`);
    for (const h of file.hits) {
      for (const c of h.context.filter((c) => c.line < h.line)) console.log(`  ${c.line}- ${c.text}`);
      console.log(`  ${h.line}: ${h.text}${h.symbol ? `   [${h.symbol}]` : ""}`);
      for (const c of h.context.filter((c) => c.line > h.line)) console.log(`  ${c.line}- ${c.text}`);
    }
  }
  if (result.truncated) console.log("(more matches; narrow the search)");
}

function printRepos([action, folder]) {
  if ((action === "add" || action === "remove") && folder) {
    (action === "add" ? addFolder : removeFolder)(folder);
  } else if (action !== undefined) {
    throw new Error("Usage: findwright repos [add|remove <folder>]");
  }
  console.log(JSON.stringify({ folders: catalogFolders(), repos: catalogRepos() }, null, 1));
}

function printHome(action) {
  const { ok, json } = runHome(action);
  console.log(JSON.stringify(json));
  process.exitCode = ok ? 0 : 1;
}

async function countsAction(action, value) {
  if (action === "status") return status(gitRoot());
  if (action === "share" && (value === "on" || value === "off")) return setShare(value === "on");
  const root = gitRoot();
  if (!root) return { error: "counts project and send work inside a git repository" };
  if (action === "project") return setProject(root, value);
  if (action === "send") return send(root);
  return { error: "usage: findwright counts status | share on|off | project <kind> | send" };
}

async function printCounts([action, value]) {
  const result = await countsAction(action, value);
  console.log(JSON.stringify(result));
  if (result.error) process.exitCode = 1;
}

// Prints `{"model", "folder"}` once the model is on disk, checked and loadable, else `{"error"}`.
async function installModel() {
  try {
    const folder = await ensureModel();
    loadModel(folder);
    console.log(JSON.stringify({ model: MODEL.name, folder }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}

// Brings the installed helper to the release the installed plugin pins, or the plugin in
// `pluginRoot` when setup names one, then runs the helper's model step, which fetches the model it
// pins. The model step runs on every run, the helper current included, so a fetch an earlier run
// left unfinished completes. Prints `{"from", "to"}` once installed or `{"current", "pinned"}` when
// nothing was due, each with `"model"` or `"modelError"`, or `{"from", "to", "error"}` when the
// install failed and the old helper stayed.
async function printFollow(pluginRoot) {
  const helper = helperFolder();
  const current = installedVersion(helper);
  const pin = pluginRoot ? pinAt(pluginRoot) : pluginPin();
  const failure = !current ? "FindWright's helper is not installed; /findwright:setup installs it"
    : pluginRoot && !pin ? `${pluginRoot} holds no helper pin` : null;
  if (failure) {
    console.log(JSON.stringify({ error: failure }));
    process.exitCode = 1;
    return;
  }
  const result = await followPlugin({ pin, ownVersion: current, helper });
  if (result?.error) {
    console.log(JSON.stringify(result));
    process.exitCode = 1;
    return;
  }
  // Read again, since another run may have installed the pinned version meanwhile.
  const installed = result ?? { current: installedVersion(helper), pinned: pin?.version ?? null };
  const model = await modelStep(helper);
  console.log(JSON.stringify(model.error ? { ...installed, modelError: model.error }
    : { ...installed, model: model.model }));
  if (model.error) process.exitCode = 1;
}

// The draft rules in `file`: a list of rules, or a config whose `rules` holds them.
function printTrial(root, file) {
  let rules;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    rules = Array.isArray(raw) ? raw : raw.rules;
    if (!Array.isArray(rules)) throw new Error("it holds no list of rules");
  } catch (error) {
    console.log(JSON.stringify({ error: `cannot read rules from ${file}: ${error.message}` }));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(tryRules(root, rules, readConfig(root)), null, 1));
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  // Home settings and counts live outside any repo, so these run before the repo lookup below.
  if (command === "home") return printHome(rest.join(" "));
  if (command === "counts") return printCounts(rest);
  // The meaning model lives outside any repo too: setup installs it with this command.
  if (command === "model") return installModel();
  if (command === "repos") return printRepos(rest);
  if (command === "follow") {
    const plugin = rest.indexOf("--plugin");
    return printFollow(plugin === -1 ? undefined : rest[plugin + 1]);
  }
  const root = gitRoot();
  if (!root) throw new Error("findwright runs inside a git repository");
  const opts = parse(rest);
  // Scoring reads the session's transcript, not the index, so it builds none.
  if (command === "hits") {
    const goal = readConfig(root).goal ?? DEFAULT_GOAL;
    console.log(JSON.stringify(recordSession(root, { goal, ...(opts.positional[0] ? { transcript: opts.positional[0] } : {}) })));
    return;
  }
  // A trial reads the draft rules and the files, never the index.
  if (command === "try") return printTrial(root, opts.positional[0]);
  const db = openIndex(root);
  const started = performance.now();
  const changes = refresh(db, root, readConfig(root));
  const refreshed = performance.now() - started;
  if (command === "refresh") console.log(JSON.stringify({ ...changes, ms: Math.round(refreshed) }));
  else if (command === "search") printSearch(search(db, { patterns: opts.positional, ...opts }));
  else if (command === "symbols") {
    for (const s of symbols(db, { query: opts.positional[0], kind: opts.kind, globs: opts.globs })) {
      console.log(`${s.path}:${s.line}-${s.end_line}  ${s.kind} ${s.name}`);
    }
  } else if (command === "outline") {
    for (const s of outline(db, opts.positional[0])) console.log(`${s.line}-${s.end_line}  ${s.kind} ${s.name}`);
  } else if (command === "coverage") console.log(JSON.stringify(coverage(db), null, 1));
  else if (command === "find" || command === "assess") {
    const model = meaningModel(db);
    if (model.error) {
      console.error(model.error);
      process.exitCode = 1;
    } else if (command === "find") {
      const query = opts.positional.join(" ");
      for (const f of find(db, { query, limit: 12, model: model.ready })) console.log(f.path);
    } else console.log(JSON.stringify(assess(db, root, model.ready), null, 1));
  }
  else console.log("Usage: see the top of src/cli.mjs");
  db.close();
}

await main();
