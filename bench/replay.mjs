// Replays harvested searches through the baseline tool (its CLI, against today's index)
// and through the code index prototype, and scores each answer against the files
// the session went on to use.
//   node replay.mjs events.jsonl results.jsonl

import { launch } from "../src/launch.mjs";

await launch(new URL("./replay-run.mjs", import.meta.url).href);
