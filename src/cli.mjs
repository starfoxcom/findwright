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
//   findwright counts status|share on|share off|project <kind> [<label>|--label-file <path>]|send
//                                  (opt-in usage counts)
//   findwright model               (download the meaning model, check its pinned SHA-256, load it)
//   findwright try <rules.json>    (what draft rules would name, without writing the config)
//   findwright repos [add|remove <folder>]   (the catalog of other repos a search may name)
// Runs from the repo root (or any folder inside it).

import { launch } from "./launch.mjs";

await launch(new URL("./commands.mjs", import.meta.url).href);
