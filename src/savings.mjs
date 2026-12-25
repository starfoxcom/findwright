// The estimated saving of a session's FindWright searches, in dollars. A search that names the file
// the session opens next saves the extra model turns a miss costs before the file is found. That
// cost is measured from this project's own sessions: the turns between a missed search and the
// file open, minus the turns after a hit, averaged per model and effort of the turn that searched,
// and priced at each turn's own model. Only those turns count, not what their output adds to later
// turns, so the estimate errs low.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { linesOf } from "./lines.mjs";
import { costOf, priceOf, tokensOf } from "./prices.mjs";

const TOKEN_CLASSES = ["input", "write5m", "write1h", "read", "output"];
const zeroTokens = () => Object.fromEntries(TOKEN_CLASSES.map((c) => [c, 0]));
const addTokens = (into, from) => TOKEN_CLASSES.forEach((c) => { into[c] += from[c]; });
const isEmpty = (tokens) => TOKEN_CLASSES.every((c) => tokens[c] === 0);

/** The transcripts of the helper sessions a session started, next to its own transcript. */
export function helperTranscripts(transcript) {
  const folder = join(transcript.replace(/\.jsonl$/, ""), "subagents");
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((f) => f.endsWith(".jsonl")).map((f) => join(folder, f));
}

// A response's tokens. Some rows carry their usage only in `iterations`, one entry per model call.
function responseTokens(usage) {
  const tokens = tokensOf(usage);
  if (!isEmpty(tokens) || !Array.isArray(usage?.iterations)) return tokens;
  const sum = zeroTokens();
  for (const step of usage.iterations) addTokens(sum, tokensOf(step));
  return sum;
}

// The model Claude Code names on an assistant row it writes itself, such as a tool call made from
// inside a script: no model ran for it, so it is no turn.
const NO_MODEL = "<synthetic>";

function responseOf({ message, perTurnEffort, effort }) {
  const tokens = responseTokens(message.usage);
  const fast = message.usage?.speed === "fast";
  return {
    model: String(message.model ?? "unknown"), effort: String(perTurnEffort ?? effort ?? "unknown"),
    fast, tokens, cost: isEmpty(tokens) ? 0 : costOf(message.model, tokens, { fast }),
  };
}

const toolCallIds = ({ content }) =>
  (Array.isArray(content) ? content : []).filter((part) => part?.type === "tool_use").map((part) => part.id);

/**
 * The model responses of a transcript in order, as `{ list, places }`. `list` holds one entry per
 * response id: the model and effort that ran it, whether it ran in fast mode, its tokens and its
 * cost (null when unpriced). `places` maps the id on every assistant row to indexes in `list`: `at`
 * is the newest response when the row was written and `ranBy` the response that made its calls.
 * Both are the response itself, except for a call made from inside a script: the script can run on
 * while later responses are written, and the row names the call that started it.
 */
export function responses(transcript, { helper = false } = {}) {
  const list = [];
  const places = new Map();
  const callers = new Map();
  for (const line of linesOf(transcript)) {
    if (!line.includes('"assistant"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const id = row.type === "assistant" ? row.message?.id : null;
    if (!id || (row.isSidechain && !helper)) continue;
    if (row.message.model === NO_MODEL) {
      const at = list.length - 1;
      if (at >= 0) places.set(id, { at, ranBy: callers.get(row.ranByToolUseId) ?? at });
      continue;
    }
    // A response is written once per content block; the last copy carries its final usage.
    const at = places.get(id)?.at ?? list.length;
    list[at] = responseOf(row);
    places.set(id, { at, ranBy: at });
    for (const call of toolCallIds(row.message)) callers.set(call, at);
  }
  return { list, places };
}

const emptySide = () => ({ count: 0, turns: 0, cost: 0, tokens: zeroTokens() });
const emptyGroup = (model, effort) => ({ model, effort, hits: emptySide(), misses: emptySide() });

// Model and effort are both free text from a transcript, so the key encodes them as a JSON pair
// rather than joining them with a separator either could contain.
const groupKey = (model, effort) => JSON.stringify([model, effort]);

function addSide(into, side) {
  into.count += side.count;
  into.turns += side.turns;
  into.cost += side.cost;
  addTokens(into.tokens, side.tokens);
}

// The responses written after a search and before the file open it led to, without the one that made
// the open. That one can stand before the last of them when its script ran on in the background.
const turnsBetween = (list, from, to) =>
  list.slice(from.at + 1, to.at + 1).filter((turn) => turn !== list[to.ranBy]);

/**
 * The searches of one transcript sorted into groups by the model and effort of the response that
 * searched, or that ran the script the search was made from: `{ <key>: { model, effort, hits,
 * misses } }`, each side holding how many searches it saw and the turns, tokens and cost between
 * each search and the file open. A turn on a model with no known price adds its tokens but no cost.
 */
export function searchGroups(transcript, searches, { helper = false } = {}) {
  if (!searches.length) return {};
  const { list, places } = responses(transcript, { helper });
  const groups = {};
  for (const search of searches) {
    const from = places.get(search.from);
    const to = places.get(search.to);
    if (!from || !to) continue;
    const { model, effort } = list[from.ranBy];
    const group = (groups[groupKey(model, effort)] ??= emptyGroup(model, effort));
    const side = search.hit ? group.hits : group.misses;
    side.count += 1;
    for (const turn of turnsBetween(list, from, to)) {
      addSide(side, { count: 0, turns: 1, cost: turn.cost ?? 0, tokens: turn.tokens });
    }
  }
  return groups;
}

/** Several sets of groups added together, one group per model and effort. */
export function mergeGroups(...sets) {
  const merged = {};
  for (const groups of sets) {
    for (const group of Object.values(groups)) {
      const into = (merged[groupKey(group.model, group.effort)] ??= emptyGroup(group.model, group.effort));
      addSide(into.hits, group.hits);
      addSide(into.misses, group.misses);
    }
  }
  return merged;
}

// The hits and misses of several groups summed, whatever their model and effort.
function summed(groups) {
  const total = { hits: emptySide(), misses: emptySide() };
  for (const group of groups) {
    addSide(total.hits, group.hits);
    addSide(total.misses, group.misses);
  }
  return total;
}

const perSearch = (side, field) => (side.count ? side[field] / side.count : 0);

// The fewest misses a group needs before its own miss cost is trusted. The turns between a search
// and its file open often range from 0 to 11, so a few misses with short gaps can look cheaper than
// the hits and clamp the group's whole saving to $0. At ten, no single gap moves the mean by more
// than a tenth of its size; a group with fewer misses borrows from the pooled groups.
const MIN_OWN_MISSES = 10;

const hasOwnMeasure = (group) => (group?.misses.count ?? 0) >= MIN_OWN_MISSES;

// A miss's extra cost measured in its own group, in dollars.
function measured(group) {
  return Math.max(0, perSearch(group.misses, "cost") - perSearch(group.hits, "cost"));
}

// A miss's extra cost for a group with too few misses of its own: the extra turns the pooled
// groups measured, with their average tokens per turn, priced at this group's model. The groups at
// the same effort are the source once they hold MIN_OWN_MISSES misses, the bar a group's own
// measure meets; otherwise every group is.
function borrowed(model, effort, pooled) {
  const all = Object.values(pooled);
  const sameEffort = summed(all.filter((g) => g.effort === effort));
  const source = hasOwnMeasure(sameEffort) ? sameEffort : summed(all);
  if (!source.misses.count) return 0;
  const extraTurns = Math.max(0, perSearch(source.misses, "turns") - perSearch(source.hits, "turns"));
  const turns = source.misses.turns;
  const perTurn = Object.fromEntries(TOKEN_CLASSES.map((c) => [c, turns ? source.misses.tokens[c] / turns : 0]));
  const turnCost = costOf(model, perTurn);
  return turnCost === null ? null : extraTurns * turnCost;
}

const round = (dollars) => Math.round(dollars * 100) / 100;

/**
 * The estimated saving of a session's main and helper searches: `{ main, helpers, groups,
 * unpriced }` in dollars, or `{ main: null, helpers: null, why }` when no miss exists yet to
 * measure what a miss costs. `pooled` holds the groups the estimate measures from: this session's
 * and those of the other sessions the caller read. `groups` lists each model and effort with its
 * hits and the cost of a miss.
 */
export function estimateSaving({ main, helpers }, pooled) {
  if (!Object.values(pooled).some((g) => g.misses.count)) {
    return { main: null, helpers: null, why: "no missed search is recorded yet, so what a miss costs is unmeasured" };
  }
  const unpriced = new Set();
  const detail = [];
  const total = (groups, role) => {
    let dollars = 0;
    for (const group of Object.values(groups)) {
      if (!group.hits.count) continue;
      const { model, effort } = group;
      const own = pooled[groupKey(model, effort)];
      const isMeasured = hasOwnMeasure(own);
      const cost = isMeasured ? measured(own) : borrowed(model, effort, pooled);
      if (cost === null || !priceOf(model)) { unpriced.add(model); continue; }
      dollars += group.hits.count * cost;
      detail.push({ role, model, effort, hits: group.hits.count, perMiss: round(cost), measured: isMeasured });
    }
    return round(dollars);
  };
  return { main: total(main, "main"), helpers: total(helpers, "helpers"), groups: detail, unpriced: [...unpriced] };
}
