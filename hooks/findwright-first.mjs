// PreToolUse hook: routes Grep, Glob and shell searches to FindWright when the
// folder sits inside a project that has an index. Advisory, not a security
// boundary. Any failure lets the call through, since a broken hook must not
// block every search in every project.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  programOf, readCommand, simpleCommands, SPLIT, UNKNOWN, WILDCARD,
} from "./shell-reading.mjs";

const BYPASS_MARKER = "FINDWRIGHT_BYPASS:";
const SHELL_TOOLS = ["Bash", "PowerShell"];
// Where a shell may start a command, read without regard to quotes: the check that decides
// whether a command is a search at all, which the shell reading may only relax.
const COMMAND_SPLITTERS = ["|", "&&", "||", ";", "\n", "$(", "`", "xargs ", "-exec "];
// A quoted command string another shell runs (`bash -c "..."`) can also start one after a lone `&`.
const STRING_SPLITTERS = /\|\||&&|\||&|;|\n|\$\(|`|xargs |-exec /;
// `|&` pipes the error output too.
const PIPES = ["|", "|&"];
const SEARCH_TOOLS = ["grep", "rg", "ag", "ack", "ripgrep", "findstr"];
const SEARCH_PHRASES = ["git grep"];
// The options a search may take and still read only its input, per tool:
// - flags: single letters that take no value.
// - values: letters whose value every version of the tool requires, so a value not glued to
//   the letter is the next word.
// - counts: letters whose number is optional in some version (ack and ag -A/-B/-C, BSD grep
//   -C), taken only with the digits glued on (`-C3`), since a bare one leaves the next word to
//   the pattern.
// - long, longValues: long options without a value, and those that require one (`=value` or
//   the next word).
// - longGlued: long options whose value is optional, taken only as `--name=value`.
// - isCountFlag: a bare count (`-20`) is a line count.
// Long options are matched whole, since GNU tools also take any unambiguous prefix. Any other
// option may name a file, walk folders or give the pattern (grep -r, -e and -f, ack -x), so the
// search is judged by the places it reads.
const names = (list = "") => list.split(" ").filter(Boolean);
const stageOptions = ({
  flags = "", values = "", counts = "", isCountFlag = false, long, longValues, longGlued,
}) => ({
  flags, values, counts, isCountFlag,
  long: names(long), longValues: names(longValues), longGlued: names(longGlued),
});
const GREP_LONG = "ignore-case invert-match count line-number only-matching word-regexp"
  + " line-regexp extended-regexp fixed-strings perl-regexp basic-regexp quiet silent no-filename"
  + " with-filename files-with-matches files-without-match null-data byte-offset text color colour";
const RG = stageOptions({
  flags: "ivcnNowxFsSqHIlUaz", values: "mABCE",
  long: `${GREP_LONG} smart-case case-sensitive no-line-number no-heading heading column vimgrep`
    + " multiline trim",
  longValues: "max-count after-context before-context context encoding colors", longGlued: "color",
});
const STAGE_OPTIONS = {
  grep: stageOptions({
    flags: "ivcnowxEFGPqshHlLzab", values: "mAB", counts: "C", isCountFlag: true, long: GREP_LONG,
    longValues: "max-count after-context before-context", longGlued: "context color colour",
  }),
  rg: RG,
  ripgrep: RG,
  ack: stageOptions({
    flags: "ivcwhHlLoQIs", values: "m", counts: "ABC",
    long: "ignore-case invert-match count word-regexp no-filename with-filename files-with-matches"
      + " files-without-matches literal color colour nocolor nocolour",
    longValues: "max-count", longGlued: "after-context before-context context",
  }),
  ag: stageOptions({
    flags: "ivcwlLoQsS", values: "m", counts: "ABC",
    long: "ignore-case invert-match count word-regexp files-with-matches files-without-matches"
      + " only-matching literal case-sensitive smart-case color nocolor",
    longValues: "max-count", longGlued: "after before context",
  }),
};
const BLOCK_EXIT_CODE = 2;

function findIndexFolder(start) {
  let folder = resolve(start);
  while (!existsSync(join(folder, ".findwright", "index.db"))) {
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return join(folder, ".findwright");
}

function nonEmptyString(value) {
  return typeof value === "string" && value !== "" ? value : undefined;
}

const GLOB_WILDCARDS = "*?[{";
const hasWildcard = (segment) => [...segment].some((character) => GLOB_WILDCARDS.includes(character));

// The folders of an absolute Glob pattern before its first wildcard segment. A bare drive
// such as "C:" keeps its separator, since Windows reads "C:" as the working folder on C.
function globBase(payload) {
  const pattern = payload.tool_name === "Glob" ? nonEmptyString(payload.tool_input?.pattern) : undefined;
  if (!pattern || !isAbsolute(pattern)) return undefined;
  const segments = pattern.split(/[\\/]/);
  const wildcard = segments.findIndex(hasWildcard);
  const base = segments.slice(0, wildcard < 0 ? -1 : wildcard).join("/");
  return /^[A-Za-z]:$/.test(base) ? `${base}/` : base || "/";
}

// Where a search runs: the place a Grep or Glob call names, since it searches only there, and
// the working folder otherwise. A Glob with an absolute pattern searches from that pattern's
// folders whatever its path says.
function searchFolder(payload, cwd) {
  const target = globBase(payload) ?? nonEmptyString(payload.tool_input?.path);
  return target ? resolve(cwd, target) : cwd;
}

// The index of the project the session works in, when `place` holds that whole project, such
// as its parent folder or a drive root.
function indexWithin(place, cwd) {
  const indexFolder = findIndexFolder(cwd);
  if (!indexFolder) return null;
  const rel = relative(place, dirname(indexFolder));
  const outside = isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..";
  return outside ? null : indexFolder;
}

function hasBypassMarker(command) {
  return command.split("\n").some((line) => {
    const marker = line.indexOf(BYPASS_MARKER);
    const hash = line.indexOf("#");
    return marker >= 0 && hash >= 0 && hash < marker;
  });
}

function startsWithSearchTool(token) {
  const isTool = SEARCH_TOOLS.some(
    (name) => token === name || token.startsWith(`${name} `) || token.startsWith(`${name}\t`),
  );
  const isPhrase = SEARCH_PHRASES.some(
    (phrase) => token === phrase || token.startsWith(`${phrase} `),
  );
  return isTool || isPhrase;
}

function splitOn(parts, splitter) {
  return parts.flatMap((part) => part.split(splitter));
}

function startsSearch(command) {
  return COMMAND_SPLITTERS.reduce(splitOn, [command]).some((part) => startsWithSearchTool(part.trimStart()));
}

function namesSearch(text) {
  return text.split(STRING_SPLITTERS).some((part) => startsWithSearchTool(part.trimStart()));
}

// Whether a command could name a search tool at all, before the reading spends time on it.
const MAYBE_SEARCH = new RegExp(SEARCH_TOOLS.join("|"), "i");

// A command runs a search when any of its words is a search tool, which also covers one run
// through another command (`xargs grep`, `find -exec grep`).
function runsSearch(words) {
  return words.some((word, at) => SEARCH_TOOLS.includes(word.toLowerCase())
    || (word === "git" && words[at + 1] === "grep"));
}

// Whether `option` is one the stage allows, and whether it takes the next word as its value;
// null when the stage does not allow it. A value inside the option word has a strict shape
// (digits glued to a letter, a plain word after `=`), since a tool may read a looser one as
// more options, as ack reads `-Cx` as `-C` and `-x`.
function readOption(options, option) {
  if (option.startsWith("--")) {
    const [name, value] = option.slice(2).split(/=(.*)/s);
    const takesValue = options.longValues.includes(name) || options.longGlued.includes(name);
    if (value !== undefined) return takesValue && /^[\w-]+$/.test(value) ? { takesNext: false } : null;
    if (options.long.includes(name)) return { takesNext: false };
    return options.longValues.includes(name) ? { takesNext: true } : null;
  }
  if (options.isCountFlag && /^-\d+$/.test(option)) return { takesNext: false };
  for (let at = 1; at < option.length; at++) {
    const isValue = options.values.includes(option[at]);
    if (isValue || options.counts.includes(option[at])) {
      const glued = option.slice(at + 1);
      if (isValue && glued === "") return { takesNext: true };
      return /^\d+$/.test(glued) ? { takesNext: false } : null;
    }
    if (!options.flags.includes(option[at])) return null;
  }
  return { takesNext: false };
}

// A stage's name and the words it takes as patterns or files; null when it is not a stage the
// hook knows, or takes an option its list does not allow.
function readStage([tool = "", ...args]) {
  const name = tool.toLowerCase();
  if (!Object.hasOwn(STAGE_OPTIONS, name)) return null;
  const operands = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "--") return { name, operands: [...operands, ...args.slice(at + 1)] };
    if (!(arg.startsWith("-") && arg !== "-")) {
      operands.push(arg);
      continue;
    }
    const option = readOption(STAGE_OPTIONS[name], arg);
    if (!option) return null;
    if (option.takesNext) at++;
  }
  return { name, operands };
}

// A search reads only its input when its one operand is the pattern, and that pattern is a word
// the reading knows: an unknown value or a glob could turn into options or file names.
function isInputSearch(words) {
  const read = readStage(words);
  return read !== null && read.operands.length === 1 && !hasMarker(read.operands[0]);
}

const hasMarker = (word) => word.includes(UNKNOWN) || word.includes(WILDCARD);

// Commands that run the command after their own words, each with its options that take the next
// word as their value. Leading `NAME=value` words are settings, and timeout's first other word is
// its duration.
const WRAPPERS = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t"], nice: ["-n"],
  timeout: ["-s", "-k"], env: ["-u", "-C", "-S"], nohup: [], time: ["-f", "-o"], stdbuf: [],
  exec: ["-a"], wsl: ["-d", "-u", "--distribution", "--user", "--cd"],
  "wsl.exe": ["-d", "-u", "--distribution", "--user", "--cd"],
};
const SHELLS = ["sh", "bash", "zsh", "dash", "ksh"];
// A shell, however its program is spelled: `bash`, `/bin/bash`, `bash.exe`.
const isShell = (name) => SHELLS.includes(name.split(/[\\/]/).at(-1).replace(/\.exe$/i, ""));

// The command a simple command runs once its settings and wrappers are taken off.
function unwrap(words) {
  let at = 0;
  while (/^\w+=/.test(words[at] ?? "")) at++;
  while (Object.hasOwn(WRAPPERS, words[at])) {
    const [wrapper, values] = [words[at], WRAPPERS[words[at]]];
    at++;
    while (at < words.length && (words[at].startsWith("-") || /^\w+=/.test(words[at]))) {
      if (words[at] === "--") { at++; break; }
      at += values.includes(words[at]) ? 2 : 1;
    }
    if (wrapper === "timeout") at++;
  }
  return words.slice(at);
}

// A search behind a wrapper (`sudo grep`, `timeout 5 rg`).
function runsWrappedSearch(words) {
  const [name = "", ...rest] = unwrap(words);
  return runsSearch([name, rest[0] ?? ""].slice(0, name === "git" ? 2 : 1));
}

const isScriptOption = (word) => /^-[a-z]*c$/.test(word);

// The command text a shell named by any word of a command runs with `-c` (`flock f bash -c '...'`),
// or that `eval` runs; undefined for any other command.
function shellString(words) {
  const evalAt = words.indexOf("eval");
  if (evalAt >= 0) return words.slice(evalAt + 1).join(" ");
  const shellAt = words.findIndex(isShell);
  const rest = shellAt < 0 ? [] : words.slice(shellAt + 1);
  const script = rest.findIndex(isScriptOption);
  return script >= 0 ? rest[script + 1] ?? "" : undefined;
}

// The grep and rg options a search may carry and still have its places read, each taking the
// same value in every version of the tool:
// - flags, switches: letters and long options that take no value.
// - values, long: letters and long options that take the next word as their value.
// - counts: letters whose number is optional in some version (BSD grep -C), read only with the
//   digits glued on.
// - longGlued: long options whose value is optional in some version, read only as `--name=value`.
// Any other option makes the places unreadable: a value taken for an operand would move the
// pattern into a path's slot, and GNU grep also reads any long option it abbreviates.
// `-e` and `-f` (`--regexp`, `--file`) give the pattern, and `-f` names a file read.
const placeOptions = ({ flags, values, counts = "", long, switches, longGlued = "" }) => ({
  flags, values, counts, long: names(long), switches: names(switches), longGlued: names(longGlued),
});
const PLACE_OPTIONS = {
  grep: placeOptions({
    flags: "ivcnowxEFGPqshHlLzabrRUI", values: "efmABdD", counts: "C",
    long: "regexp file max-count after-context before-context include exclude exclude-from"
      + " exclude-dir directories devices label binary-files",
    switches: `${GREP_LONG} recursive dereference-recursive no-messages initial-tab null`,
    longGlued: "context",
  }),
  rg: placeOptions({
    flags: "abcFHIiLlNnoPpqSsUuvwxz0.", values: "efgtTmABCEjMrd",
    long: "regexp file glob iglob type type-not max-count after-context before-context context"
      + " encoding threads max-columns replace max-depth max-filesize sort sortr type-add pre"
      + " pre-glob ignore-file path-separator color colors",
    switches: `${RG.long.join(" ")} hidden no-ignore follow`,
  }),
};
// Git Bash names a drive as `/c/...`.
const MSYS_DRIVE = /^\/([A-Za-z])(\/|$)/;
// Files of these kinds hold docs, data, settings, logs or binaries, not code: a search that reads
// one by name is not code research, wherever it sits.
const NON_CODE_EXTENSIONS = new Set(("md markdown txt rst adoc log out err json jsonl ndjson yml"
  + " yaml toml ini cfg conf csv tsv lock xml diff patch exe dll so dylib o obj lib pdb bin raw png"
  + " jpg jpeg gif webp mp4 zip").split(" ").map((name) => `.${name}`));

// The absolute path a word names; null on Windows for any other path from `/`, which Git Bash
// maps through its own mount table (`/tmp`, `/usr`) or reads as a network share (`//host`).
function absolutePath(folder, word) {
  if (process.platform !== "win32") return resolve(folder, word);
  if (word.startsWith("/") && !MSYS_DRIVE.test(word)) return null;
  return resolve(folder, word.replace(MSYS_DRIVE, "$1:/"));
}


// A file with no extension holds data (`VERSION`, `.gitignore`) unless it is one of these build
// files; one that does not exist may be a folder a search walks once it does.
const CODE_NAMES = new Set(("makefile gnumakefile dockerfile justfile rakefile gemfile vagrantfile"
  + " build workspace").split(" "));
const isNonCodeName = (path) => NON_CODE_EXTENSIONS.has(extname(path).toLowerCase());
// A path's stats; undefined when they cannot be read: a path that does not exist, a name too long
// for the file system, or a folder the user may not open. Such a path is judged by its name.
function statOf(path) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}
const isNonCodeFile = (path) => {
  const stat = statOf(path);
  if (stat?.isDirectory()) return false;
  if (extname(path) !== "") return isNonCodeName(path);
  return Boolean(stat?.isFile()) && !CODE_NAMES.has(basename(path).toLowerCase());
};
// A last path part whose only wildcards are `*` and `?`.
const SIMPLE_GLOB = new RegExp(`^[^${WILDCARD}]*(${WILDCARD}[*?][^${WILDCARD}]*)*$`);

// The names in `folder` a simple glob matches, as Bash expands it: `*` and `?` never match a
// leading dot.
function matchingNames(folder, glob) {
  const [literal, ...rest] = glob.split(WILDCARD);
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = rest.map((chunk) => (chunk[0] === "*" ? "[^/]*" : ".") + escape(chunk.slice(1)));
  const matches = new RegExp(`^${escape(literal)}${pattern.join("")}$`);
  let names = [];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const showsHidden = literal.startsWith(".");
  return names.filter((name) => matches.test(name) && (showsHidden || !name.startsWith(".")));
}

// The places a word names: each path, and whether it is a file that holds no code; null when the
// places cannot be told. A word whose only marks are quoted unknown values and whose known end
// has a non-code extension names such a file wherever those values put it (`"$LOGS/run-$n.log"`).
// A glob whose wildcards are `*` and `?` in its last part names the files it matches. An unquoted
// value may split into other words, so it leaves the places unknown. Any other glob, and a word
// whose last part alone holds an unknown value, names the folder before that part.
function placesOfWord(folder, word) {
  const parts = word.split(/(?<=[\\/])/);
  const marked = parts.findIndex(hasMarker);
  if (marked < 0) {
    const path = absolutePath(folder, word);
    if (path) return [{ path, isNonCode: isNonCodeFile(path) }];
    return isNonCodeName(word) ? [{ path: folder, isNonCode: true }] : null;
  }
  if (word.includes(SPLIT)) return null;
  const last = parts.at(-1);
  // A word that ends in a separator names folders, which are never files without code.
  const namesFiles = !/[\\/]$/.test(last);
  const tail = last.slice(Math.max(last.lastIndexOf(WILDCARD) + 2, last.lastIndexOf(UNKNOWN) + 1));
  const isGlob = marked === parts.length - 1 && !last.includes(UNKNOWN) && SIMPLE_GLOB.test(last);
  // A glob or brace can expand to a folder whose name ends in that extension, which a search walks.
  if (namesFiles && !word.includes(WILDCARD) && isNonCodeName(`name${tail}`)) {
    return [{ path: folder, isNonCode: true }];
  }
  if (parts.slice(0, -1).some((part) => part.includes(UNKNOWN)) || parts[0].startsWith(UNKNOWN)) {
    return null;
  }
  // A `..` past the first marked part may climb out of the folder before it.
  if (parts.slice(marked).join("").includes("..")) return null;
  const base = absolutePath(folder, parts.slice(0, marked).join("") || ".");
  if (!base) return null;
  if (isGlob && namesFiles) {
    const paths = matchingNames(base, last).map((name) => join(base, name));
    // A glob that matches nothing reaches the search as its own text, a file that does not exist,
    // so only its name can tell what it is.
    if (!paths.length) return isNonCodeName(`name${tail}`) ? [{ path: folder, isNonCode: true }] : null;
    return paths.map((path) => ({ path, isNonCode: isNonCodeFile(path) }));
  }
  return [{ path: base, isNonCode: false }];
}

function placesOf(folder, words) {
  const places = words.map((word) => placesOfWord(folder, word));
  return places.includes(null) ? null : places.flat();
}

// One option word of a search: its name, and its value when the word or the next one holds it;
// null when the option cannot be read for sure.
function readPlaceOption(options, arg, next) {
  if (arg.startsWith("--")) return readLongPlaceOption(options, arg, next);
  for (let at = 1; at < arg.length; at++) {
    const letter = arg[at];
    if (options.flags.includes(letter)) continue;
    const glued = arg.slice(at + 1);
    if (options.counts.includes(letter)) {
      return /^\d+$/.test(glued) ? { name: letter, value: glued, takesNext: false } : null;
    }
    if (!options.values.includes(letter)) return null;
    return { name: letter, value: glued || next, takesNext: glued === "" };
  }
  return { name: "", takesNext: false };
}

function readLongPlaceOption(options, arg, next) {
  const [name, value] = arg.slice(2).split(/=(.*)/s);
  const takesNext = options.long.includes(name);
  const isGlued = options.longGlued.includes(name) && value !== undefined;
  if (!takesNext && !isGlued && !options.switches.includes(name)) return null;
  if (value !== undefined) return { name, value, takesNext: false };
  return { name, value: takesNext ? next : undefined, takesNext };
}

// The pattern-or-path operands of a search and the pattern files it reads; null on a `-` operand,
// which reads the input by name, on an option that cannot be read for sure, and on an option word
// whose value is unknown.
function readSearchOperands(options, args) {
  const operands = [];
  const files = [];
  let givesPattern = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "-" || (arg.startsWith("-") && hasMarker(arg))) return null;
    if (arg === "--") {
      operands.push(...args.slice(at + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      operands.push(arg);
      continue;
    }
    const option = readPlaceOption(options, arg, args[at + 1]);
    if (!option) return null;
    if (["e", "f", "regexp", "file"].includes(option.name)) givesPattern = true;
    const readsFile = option.name === "f" || option.name === "file";
    if (readsFile && option.value !== undefined) files.push(option.value);
    if (option.takesNext) at++;
  }
  return { operands, files, givesPattern };
}

// What a grep or rg run in `folder` reads: the paths it names, or the folder itself, which a
// recursive search walks, and its pattern files; null when that cannot be told. A pattern the
// reading does not know can be an option or a path.
function placesRead(words, folder) {
  const [tool = "", ...args] = unwrap(words);
  const options = PLACE_OPTIONS[tool.toLowerCase()];
  const read = options && readSearchOperands(options, args);
  if (!read) return null;
  const [pattern = "", ...rest] = read.operands;
  if (!read.givesPattern && hasMarker(pattern)) return null;
  const paths = read.givesPattern ? read.operands : rest;
  const searched = paths.length ? placesOf(folder, paths) : [{ path: folder, isNonCode: false }];
  const patternFiles = placesOf(folder, read.files);
  return searched && patternFiles && [...searched, ...patternFiles];
}

// The files a search that reads only its input gets: those `<` names, those `<` feeds the command
// before it in the pipe, and those the `cat` before it writes into the pipe; null when a `cat`
// anywhere else in that command may write files the reading cannot tell (`xargs cat`). Any other
// input is output of another command, or text the command gives it, which is no code research.
function inputPlaces(commands, index, folder) {
  const { inputs, operator } = commands[index];
  if (inputs.length) return placesOf(folder, inputs);
  if (!PIPES.includes(operator)) return [];
  const source = commands[index - 1];
  if (!source.words.includes("cat")) return placesOf(folder, source.inputs);
  const [name = "", ...args] = unwrap(programOf(source.words));
  if (name !== "cat") return null;
  return placesOf(folder, [...source.inputs, ...args.filter((arg) => !arg.startsWith("-"))]);
}

const readsInput = (command) => PIPES.includes(command.operator) || command.readsText
  || command.inputs.length > 0;

// The folders a `cd` may move to, from each folder the command may run in; null when one cannot
// be told: `cd -`, `popd`, a `pushd` that turns the folder stack, or a target the reading does not
// know.
function cdTargets([name, ...args], folders) {
  if (name === "popd" || args.length > 1) return null;
  if (args.length === 0) return name === "cd" ? [homedir()] : null;
  const [target] = args;
  if (target === "-" || hasMarker(target)) return null;
  if (name === "pushd" && /^[+-]\d+$/.test(target)) return null;
  const places = folders.map((folder) => absolutePath(folder, target));
  return places.includes(null) ? null : places;
}

const CD_COMMANDS = ["cd", "pushd", "popd"];

// Each `cd`, `pushd` or `popd` in a read command with the words after it, wherever it sits in its
// command (`command cd`, `time cd`, `{ cd`), its substitutions included.
const cdsOf = (tokens) => allCommands(tokens).flatMap(({ words }) =>
  words.flatMap((word, at) => (CD_COMMANDS.includes(word) ? [words.slice(at)] : [])));

// The most folders a read command's `cd`s may reach before the reading stops following them:
// each pass resolves every `cd` from every folder found, so the count grows with the power of
// the number of `cd`s.
const MOST_FOLDERS = 32;

// The folders the commands of a read command may run in: those it starts in, and each folder a
// `cd` in it may move to from any of them, and whether more were left out past MOST_FOLDERS. A
// `cd` never takes a folder away, and every search is judged from all of them: Bash may skip a
// `cd`, run it in a subshell, or run it before a search written ahead of it, in a loop or a
// function.
function lineFolders(tokens, startFolders) {
  const cds = cdsOf(tokens);
  let folders = startFolders;
  for (let pass = 0; pass < cds.length; pass++) {
    const targets = cds.flatMap((cd) => cdTargets(cd, folders) ?? []);
    const next = [...new Set([...folders, ...targets])];
    if (next.length > MOST_FOLDERS) return { folders, isCapped: true };
    if (next.length === folders.length) break;
    folders = next;
  }
  return { folders, isCapped: false };
}

// Whether a `cd` in a read command, or in a `-c` string it runs, moves where the reading cannot
// tell.
function movesUnplaced(tokens) {
  return cdsOf(tokens).some((cd) => !cdTargets(cd, [homedir()]))
    || allCommands(tokens).some(({ words }) => movesInScript(words));
}

function movesInScript(words) {
  const script = shellString(words);
  const tokens = script && !script.includes(UNKNOWN) && readCommand(script);
  return Boolean(tokens) && movesUnplaced(tokens);
}

// Programs that run a command line given to them as a word (`xargs sh -c '...'`, `find -exec`,
// `watch '...'`). A quoted search given to one is judged even on a line that starts no search.
const COMMAND_RUNNERS = ["xargs", "find", "watch", "parallel", "su", "script"];
const folderPlaces = (folders) => folders.map((path) => ({ path, isNonCode: false }));

// The places each search in a read command may read, from the folders it starts in. A command
// whose places cannot be told is judged by the fallback: the folders it may run in and those the
// whole Bash command started in. When a `cd` anywhere in it moves where the reading cannot tell,
// or its `cd`s reach too many folders to follow, the folder is lost, and every search in it is
// also judged by the fallback.
function placesOfTokens(tokens, startFolders, context) {
  const commands = simpleCommands(tokens);
  const lineStart = context.lineStart ?? startFolders;
  const { folders, isCapped } = lineFolders(tokens, startFolders);
  const fallback = [...new Set([...folders, ...lineStart])];
  const isLost = Boolean(context.isLost) || isCapped || movesUnplaced(tokens);
  const here = { ...context, lineStart, fallback, isLost };
  return commands.flatMap((_, index) => [
    ...nestedPlaces(commands, index, folders, here),
    ...commandPlaces(commands, index, folders, here),
  ]);
}

// Every simple command of a read command, those its substitutions run included.
function allCommands(tokens) {
  return simpleCommands(tokens).flatMap((command) => [command,
    ...command.nested.flatMap((nested) => (nested ? allCommands(nested) : []))]);
}

// The context with what any command of the line may do with a here-document: a shell that may read
// one as commands, or a program that may run one.
function withRunners(tokens, context) {
  const commands = allCommands(tokens);
  return {
    ...context,
    hasShellInput: context.hasShellInput || commands.some(({ words }) => isShellInput(words)),
    runsDocuments: context.runsDocuments || commands.some(({ words }) => runsDocument(words)),
  };
}

// The places read by the commands a substitution runs, and by a here-document a shell runs.
// Text the reading skips (an expansion's operand, arithmetic, a here-document whose expansions run
// or that may run some other way) is judged by the fallback folders when it names a search. A
// here-document a shell on the line may read is read as commands.
function nestedPlaces(commands, index, folders, context) {
  const command = commands[index];
  const skipped = (text) => (namesSearch(text) ? folderPlaces(context.fallback) : []);
  const documents = command.documents.flatMap((document) => {
    if (context.hasShellInput) return textPlaces(document.body, folders, context);
    const mayRun = context.runsDocuments || PIPES.includes(commands[index + 1]?.operator);
    return document.expands || mayRun ? skipped(document.body) : [];
  });
  return [
    ...command.nested.flatMap((tokens) => (tokens ? placesOfTokens(tokens, folders, context)
      : folderPlaces(context.isFirstAnswer ? context.fallback : []))),
    ...command.unread.flatMap(skipped),
    ...documents,
  ];
}

// A shell named by any word of a command that reads its commands from its input.
// A wrapper given no command to run (`sudo -s`, `sudo -i`, a bare `wsl`) starts a shell that reads
// its commands from its input.
const startsShell = (words) => Object.hasOwn(WRAPPERS, programOf(words)[0] ?? "")
  && unwrap(programOf(words)).length === 0;
const isShellInput = (words) => startsShell(words) || words.some((word, at) => isShell(word)
  && !words.slice(at + 1).some(isScriptOption));

const DOCUMENT_RUNNERS = ["source", ".", "eval", ...COMMAND_RUNNERS];
// Whether a command may run the text of a here-document anywhere on its line, its substitutions
// included, or a file the line wrote one into: any word of it that names a shell, a program that
// runs command lines, a program by its path, or one the reading cannot tell. A here-document piped
// to another command may run there too.
const runsDocument = (words) => startsShell(words) || words.some((word) => hasMarker(word)
  || isShell(word) || DOCUMENT_RUNNERS.includes(word) || /[\\/]/.test(word));

// The places a script another shell runs reads.
function textPlaces(text, folders, context) {
  const tokens = readCommand(text);
  if (tokens) return placesOfTokens(tokens, folders, withRunners(tokens, context));
  return namesSearch(text) ? folderPlaces(context.fallback ?? folders) : [];
}

// The places the words of a command name, each read alone; a word whose place cannot be told
// names none.
const namedPlaces = (words, folders) => folders.flatMap((folder) => words
  .filter((word) => !word.startsWith("-")).flatMap((word) => placesOfWord(folder, word) ?? []));

// The places one simple command's search reads. A search that reads only its input reads no file
// of the project, unless `<` or a lone `cat` feeds it one. A quoted string that names a search is
// judged by the fallback on a line that starts a search, on a line where a shell reads its commands
// from its input, and given to a program that runs command lines; so is every search whose places
// cannot be told, and every search once the folder is lost. The fallback is added beside the
// places the command's words name, never in place of them.
function commandPlaces(commands, index, folders, context) {
  const command = commands[index];
  const unknown = () => [...folderPlaces(context.fallback), ...namedPlaces(command.words, folders)];
  const runs = context.isFirstAnswer ? runsSearch : runsWrappedSearch;
  const script = runs(command.words) ? undefined : shellString(command.words);
  if (script?.includes(UNKNOWN)) {
    return context.isFirstAnswer || namesSearch(script) ? unknown() : [];
  }
  if (script !== undefined) return textPlaces(script, folders, context);
  const mayRunQuoted = context.isFirstAnswer || context.hasShellInput
    || command.words.some((word) => COMMAND_RUNNERS.includes(word));
  if (mayRunQuoted && command.quoted.some(namesSearch)) return unknown();
  if (!runs(command.words)) return [];
  const isFilter = readsInput(command) && isInputSearch(unwrap(command.words));
  const reads = folders.map((folder) => (isFilter ? inputPlaces(commands, index, folder)
    : placesRead(command.words, folder)));
  // A filter fed by another command's output reads no file, wherever it runs.
  const readsFile = !isFilter || reads[0]?.length !== 0;
  const isUnknown = reads.includes(null) || (context.isLost && readsFile);
  return [...reads.flatMap((read) => read ?? []), ...(isUnknown ? unknown() : [])];
}

// The places a Bash command's searches read. Heuristic on purpose: a false positive only asks
// for a bypass marker, while a missed search silently skips the index. A command is a search
// when a shell command in it starts with a search tool, a check that reads no quotes. The shell
// reading only narrows that answer: each command in it that runs a search is judged by the places
// it reads. A command the reading cannot follow at all is judged by the working folder.
function bashPlaces(command, cwd) {
  const isFirstAnswer = startsSearch(command);
  const tokens = readCommand(command);
  if (!tokens) return isFirstAnswer ? folderPlaces([cwd]) : [];
  return placesOfTokens(tokens, [cwd], withRunners(tokens, { isFirstAnswer }));
}

// Where a call searches. Only Bash commands are read word by word: how PowerShell passes words to
// a program depends on its version and its argument-passing mode, which the command text does not
// show, so a PowerShell command that names a search is judged by the working folder.
function placesSearched(payload, cwd) {
  if (payload.tool_name === "Grep" || payload.tool_name === "Glob") {
    return folderPlaces([searchFolder(payload, cwd)]);
  }
  const command = payload.tool_input?.command;
  if (!SHELL_TOOLS.includes(payload.tool_name) || typeof command !== "string") return [];
  if (hasBypassMarker(command) || !MAYBE_SEARCH.test(command)) return [];
  if (payload.tool_name !== "Bash") return startsSearch(command) ? folderPlaces([cwd]) : [];
  return bashPlaces(command, cwd);
}

function blockMessage(indexFolder) {
  return [
    `FindWright available at ${indexFolder}.`,
    "",
    "Code research must route through FindWright first, not Grep / Glob / raw grep / rg:",
    "  • find: a plain-English question or a name; the files that answer it, best first.",
    "  • search: regexes over every tracked file, with globs and context lines.",
    "  • symbols / outline: names by kind, and a file's symbols with line ranges.",
    "",
    "Fall back to Grep/Glob/raw grep ONLY when:",
    "  1. You've tried FindWright with 2+ keyword variants and got nothing usable.",
    "  2. You're searching non-code content (markdown, binaries, .gitignored).",
    "  3. FindWright's tools are missing from this session.",
    "",
    `Bypass (a Bash, PowerShell or Monitor command): include \`# ${BYPASS_MARKER} <reason>\` in it.`,
    "The Grep and Glob tools have no bypass: run the same search with grep or rg in Bash,",
    "with the marker.",
  ].join("\n");
}

// A search counts when a place it reads and an indexed project overlap: the place is inside one,
// or holds the one the session works in. A file that holds no code never counts.
function blockReason(payload) {
  const cwd = nonEmptyString(payload.cwd) ?? process.cwd();
  for (const { path, isNonCode } of placesSearched(payload, cwd)) {
    if (isNonCode) continue;
    const indexFolder = findIndexFolder(path) ?? indexWithin(path, cwd);
    if (indexFolder) return blockMessage(indexFolder);
  }
  return null;
}

// Returns the message to block with, or null to let the call through.
function decide(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  return payload && typeof payload === "object" ? blockReason(payload) : null;
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main() {
  try {
    const reason = decide(await readStdin());
    if (reason) {
      process.stderr.write(`${reason}\n`);
      process.exitCode = BLOCK_EXIT_CODE;
    }
  } catch {
    // Fail open: the exit code stays 0 and the call goes ahead.
  }
}

await main();
