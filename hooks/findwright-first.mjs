// PreToolUse hook: routes Grep, Glob and shell searches to FindWright when the
// folder sits inside a project that has an index. Advisory, not a security
// boundary. Any failure lets the call through, since a broken hook must not
// block every search in every project.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const BYPASS_MARKER = "FINDWRIGHT_BYPASS:";
const SHELL_TOOLS = ["Bash", "PowerShell"];
// Where a shell may start a command, read without regard to quotes: the check that decides
// whether a command is a search at all, which the shell reading may only relax.
const COMMAND_SPLITTERS = ["|", "&&", "||", ";", "\n", "$(", "`", "xargs ", "-exec "];
// A quoted command string another shell runs (`bash -c "..."`) can also start one after a lone `&`.
const STRING_SPLITTERS = /\|\||&&|\||&|;|\n|\$\(|`|xargs |-exec /;
// Shell operators between simple commands, and an output redirection (`>`, `>>`, `>|`, `&>`,
// `&>>`, `2>&1`).
const OPERATOR = /^(\|\||&&|\|&|\||;|\n|&(?!>))/;
const OUTPUT_REDIRECT = /^&?>[>|]?(&[\d-]*)?/;
// `>&` copies a descriptor only before a number or `-` that ends the word. Before any other word
// Bash sends both outputs to a file of that name, so the reading takes only the copy.
const DUPLICATE = /^>&(\d+-?|-)(?![^ \t\n;&|])/;
// `|&` pipes the error output too.
const PIPES = ["|", "|&"];
const SEARCH_TOOLS = ["grep", "rg", "ag", "ack", "ripgrep", "findstr"];
const SEARCH_PHRASES = ["git grep"];
// The unquoted characters the Bash reading accounts for. Any other one (`<`, `#`, `$`, `!`, a glob
// or a bracket) can redirect input, end the command early or expand to file names.
const PLAIN = /^[\w\-./=:,+@%]/;
// Stands in for a `$NAME` or `${NAME}` inside double quotes, whose value the hook cannot see.
// The reading refuses control characters, so a command cannot spell it itself.
const EXPANSION = "\0";
// Only Bash commands are read word by word. How PowerShell passes words to a program depends on
// its version and its argument-passing mode, which the command text does not show, so every
// PowerShell command that names a search stays a search.
const READ_TOOLS = ["Bash"];
// The options git status and git log may take and still print no file's text or diff.
const STATUS_OPTIONS = new RegExp("^(-(?=.)[sbz]*(u(no|normal|all)?)?|--(short|branch|porcelain(=v[12])?"
  + "|untracked-files(=(no|normal|all))?|ignored(=\\w+)?|(no-)?ahead-behind|show-stash|no-renames))$");
const LOG_OPTIONS = new RegExp("^(-\\d+|-n\\d*|-s|-[iE]+|--(oneline|graph|all|branches|tags|first-parent"
  + "|(no-)?merges|reverse|abbrev-commit|follow|no-patch|name-only|name-status|stat|shortstat|numstat"
  + "|all-match|invert-grep|regexp-ignore-case|extended-regexp|(no-)?decorate(=\\w+)?)"
  + "|--(max-count|skip|format|pretty|date|grep|author|committer|since|until|after|before)=.*)$");
// Each entry takes the words after a command's name and says whether that use never prints a
// file's text.
const always = () => true;
const subcommands = (table) => ([subcommand = "", ...rest]) => {
  const use = subcommand.toLowerCase();
  return Object.hasOwn(table, use) && table[use](rest);
};
const actions = (list) => ([action = ""]) => list.includes(action);
const optionsMatch = (pattern) => (rest) => {
  const end = rest.includes("--") ? rest.indexOf("--") : rest.length;
  return rest.slice(0, end).every((word) => !word.startsWith("-") || pattern.test(word));
};
// A program file run as the first word after an interpreter's name, with nothing before it, so no
// inline code, no preloaded module and no program read from the pipe. What the program prints is
// its own output. A path that starts with a quoted variable and a slash (`"$SCRIPTS/x.py"`) still
// names one file, since quoting keeps the value one word; the hook guards habits, not intent, so
// it does not weigh a variable set on purpose to an option.
const SCRIPT_START = new RegExp(`^([\\w./\\\\]|${EXPANSION}[/\\\\])`);
const runsFile = (extension) => ([script = ""]) => extension.test(script) && SCRIPT_START.test(script);
const PYTHON_FILE = runsFile(/\.py$/i);
// A package script named plainly after `run`, with no option word before a `--`: npm reads such
// words as its own settings (`--node-options` preloads a module), and only what follows `--`
// reaches the script.
const NO_OPTIONS = optionsMatch(/(?!)/);
const runsPackageScript = ([name = "", ...rest]) => /^\w[\w:.-]*$/.test(name) && NO_OPTIONS(rest);
// The options git commit may take and still print only its summary and its hooks' output, never
// a diff (`-v`, `--dry-run`, `-p`) or a message read from a file (`-F`).
const COMMIT_OPTIONS = new RegExp("^(-(?=.)[aqsnS]*m?|--(all|quiet|signoff|amend|no-edit|no-verify"
  + "|allow-empty|allow-empty-message|no-gpg-sign|gpg-sign|(message|author|date|gpg-sign)=.*))$");
const GIT_SUBCOMMANDS = subcommands({
  status: optionsMatch(STATUS_OPTIONS), log: optionsMatch(LOG_OPTIONS),
  commit: optionsMatch(COMMIT_OPTIONS),
  ...Object.fromEntries("ls-files branch remote tag worktree push fetch pull".split(" ")
    .map((name) => [name, always])),
});
// git's own options that may come before a listed subcommand: `-C <folder>`, `--no-pager` and
// `-P`. Any other one, `-c` above all, which can define an alias on the spot, leaves the use
// unknown.
function gitUse(rest) {
  let at = 0;
  while (rest[at]?.startsWith("-")) {
    if (rest[at] === "-C") at += 2;
    else if (rest[at] === "--no-pager" || rest[at] === "-P") at += 1;
    else return false;
  }
  return GIT_SUBCOMMANDS(rest.slice(at));
}
const NODE_FILE = runsFile(/\.[cm]?js$/i);
const INTERPRETED_FILES = {
  node: NODE_FILE, python: PYTHON_FILE, python3: PYTHON_FILE, py: PYTHON_FILE,
};
const NODE_TEST_RUN = subcommands({ "--test": optionsMatch(/^--test(-[a-z-]+)?(=.*)?$/) });
// The options each test runner and package listing may take and still only run the tests or list
// packages. Any other one may preload code (npm `--node-options`, pytest `-p`), read a config
// that does (cargo `--config`), or run another program (go test `-exec`).
const NPM_LIST_OPTIONS = /^(-[aglp]|--(all|global|long|parseable|json|depth=\d+|omit=[\w-]+))$/;
const PYTEST_OPTIONS = new RegExp("^(-[qvxsn]+|-r\\w*|-[km]|--(quiet|verbose|exitfirst|lf|last-failed"
  + "|ff|failed-first|co|collect-only|no-header|tb=\\w+|maxfail=\\d+|durations=\\d+))$");
const CARGO_TEST_OPTIONS = new RegExp("^(-[qvpF]|--(release|lib|bins|tests|doc|workspace|all-features"
  + "|no-default-features|quiet|verbose|no-fail-fast|offline|locked|frozen|package|test|features)"
  + "(=[\\w,:.-]+)?)$");
const GO_TEST_OPTIONS = new RegExp("^--?(v|race|short|cover|failfast|json|benchmem|count|run|skip"
  + "|timeout|bench|parallel|p|cpu|tags)(=.*)?$");
const DOTNET_TEST_OPTIONS = new RegExp("^(-[cfvl]|--(no-build|no-restore|nologo|blame|filter"
  + "|configuration|framework|verbosity|logger)(=.*)?)$");
// Commands whose output is never a file's text, so a search piped after them filters that output:
// listings, test runs, a program file run by its interpreter, a package script, and the git, gh
// and claude uses that print no file's text. A test run or a script can print lines of code in
// its own messages; that is the program's output, not a file the session reads through it. Any
// other command, use or option may print a file (cat, sed, find -exec, node -e, git show,
// git log -p, gh pr diff), so a search after it stays a search.
const OUTPUT_SOURCES = {
  ls: always, dir: always, echo: always, ps: always, pytest: optionsMatch(PYTEST_OPTIONS),
  ...INTERPRETED_FILES, node: (rest) => NODE_FILE(rest) || NODE_TEST_RUN(rest),
  npm: subcommands({
    run: runsPackageScript, test: NO_OPTIONS, ls: optionsMatch(NPM_LIST_OPTIONS),
    outdated: optionsMatch(NPM_LIST_OPTIONS),
  }),
  pnpm: subcommands({ run: runsPackageScript }),
  cargo: subcommands({ test: optionsMatch(CARGO_TEST_OPTIONS) }),
  go: subcommands({ test: optionsMatch(GO_TEST_OPTIONS) }),
  dotnet: subcommands({ test: optionsMatch(DOTNET_TEST_OPTIONS) }),
  git: gitUse,
  gh: subcommands({
    run: actions(["list", "view"]), pr: actions(["list", "view", "checks", "status"]),
    issue: actions(["list", "view", "status"]), release: actions(["list", "view"]),
    workflow: actions(["list"]),
  }),
  claude: subcommands({
    plugin: ([action = "", ...rest]) => action === "list"
      || (action === "test" && NO_OPTIONS(rest)),
    mcp: actions(["list", "get"]),
  }),
};
// Stages that reshape the output fed to them, taking options only, so any other word is a file
// they read. Scripted tools (sed, awk) can read files and are left out.
const RESHAPERS = ["sort", "uniq", "head", "tail", "cut", "wc"];
// The options a stage after the pipe may take and still read only its input, per tool:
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
// option may name a file, walk folders or give the pattern (grep -r, -e and -f, ack -x, sort
// --files0-from), so the command stays a search.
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
const LINES = { values: "nc", isCountFlag: true, long: "quiet silent verbose zero-terminated",
  longValues: "lines bytes" };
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
  sort: stageOptions({
    flags: "bdfghiMnRrsuVz", values: "kt",
    long: "ignore-leading-blanks dictionary-order ignore-case general-numeric-sort"
      + " human-numeric-sort ignore-nonprinting month-sort numeric-sort random-sort reverse stable"
      + " unique version-sort zero-terminated",
    longValues: "key field-separator",
  }),
  uniq: stageOptions({
    flags: "cdDiuz", values: "fsw",
    long: "count repeated all-repeated ignore-case unique zero-terminated",
    longValues: "skip-fields skip-chars check-chars",
  }),
  head: stageOptions({ ...LINES, flags: "qvz" }),
  tail: stageOptions({ ...LINES, flags: "qvzf" }),
  cut: stageOptions({
    flags: "sz", values: "bcdf", long: "complement only-delimited zero-terminated",
    longValues: "bytes characters delimiter fields output-delimiter",
  }),
  wc: stageOptions({ flags: "clmwL", long: "bytes chars lines words max-line-length" }),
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

const NAME_EXPANSION = /\$(\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/g;
// `$HOME` or `${HOME}`, which every shell expands to the home folder wherever it stands in a word,
// so the reading takes it as that folder, the way it takes a leading `~`.
const HOME_VARIABLE = /^\$(?:HOME(?!\w)|\{HOME\})/;
const HOME_VARIABLE_ANYWHERE = /\$(?:HOME(?!\w)|\{HOME\})/g;
// A `$` that starts any other expansion: a positional or special parameter (`"$@"` yields several
// words), `${...}` with an operator, `$(...)`, `$[...]` arithmetic, or one of zsh's (`"$=name"`
// splits into words). A `$` before any other character, such as a regex's end anchor
// (`"feature$|main"`, `"^remote: *$"`), stays literal in every shell.
const OTHER_EXPANSION = /\$(?=[\w{([@*#?$!\-=~^+])/;

// The quoted text starting at `at` as the shell reads it, with where it ends; undefined when no
// quote starts there, null when it never closes, holds an expansion other than a plain variable
// inside double quotes, or a backtick, which can run a command or yield several words, or joins
// two lines with a backslash, which Bash removes. `$HOME` and `${HOME}` become the home folder;
// each other plain variable is one EXPANSION in the text: quoting keeps its value one word, but
// that word is unknown.
function readQuoted(command, at) {
  const quote = command[at];
  if (quote !== "'" && quote !== '"') return undefined;
  const escapes = quote === '"';
  let end = at + 1;
  while (end < command.length && command[end] !== quote) end += escapes && command[end] === "\\" ? 2 : 1;
  if (end >= command.length) return null;
  const text = command.slice(at + 1, end);
  if (quote === "'") return { text, end };
  const named = text.replace(HOME_VARIABLE_ANYWHERE, () => homedir()).replace(NAME_EXPANSION, EXPANSION);
  if (/`|\\\n/.test(named) || OTHER_EXPANSION.test(named)) return null;
  return { text: named.replace(/\\(["\\])/g, "$1"), end };
}

// Characters a reader can take for a word break or miss while Bash keeps them in a word: control
// characters and Unicode spaces, other than space, tab and newline.
const UNREAD_CHARACTER = /(?![ \t\n])[\p{Cc}\p{Cf}\p{Z}]/u;

// The command's words, operators and output redirections, read the way Bash reads quotes; null
// when it holds what cannot be read word by word: an unclosed quote, an expansion other than a
// plain variable in double quotes, a backslash before a line break, an unread character
// anywhere, or any unquoted character the reading does not account for. A word spelled with a
// quote or a backslash says so, since a quoted string can be a command another shell runs. A
// lone `~` that starts a word, or one before a slash, is the home folder, as Bash expands it, and
// so is an unquoted `$HOME` or `${HOME}` anywhere in a word.
function tokenize(command) {
  if (UNREAD_CHARACTER.test(command)) return null;
  const tokens = [];
  let word = null;
  let isQuoted = false;
  const endWord = () => {
    if (word !== null) tokens.push({ word, isQuoted });
    word = null;
    isQuoted = false;
  };
  for (let at = 0; at < command.length; at++) {
    const rest = command.slice(at);
    const quoted = readQuoted(command, at);
    if (quoted === null) return null;
    const operator = OPERATOR.exec(rest)?.[0];
    const redirect = quoted ? undefined : OUTPUT_REDIRECT.exec(rest)?.[0];
    if (quoted) {
      word = (word ?? "") + quoted.text;
      isQuoted = true;
      at = quoted.end;
    } else if (operator || redirect) {
      // An unquoted digit glued to `>` names a file descriptor. Any other word stays one: Bash
      // passes `"2">out`, `2&>out` and a number too large for a descriptor as an argument, and a
      // longer descriptor only counts a word too many.
      if (redirect?.includes(">&") && !DUPLICATE.test(rest)) return null;
      if (redirect?.startsWith(">") && !isQuoted && /^\d$/.test(word ?? "")) word = null;
      endWord();
      tokens.push(operator ? { operator } : { redirect: !redirect.includes(">&") });
      at += (operator ?? redirect).length - 1;
    } else if (rest[0] === " " || rest[0] === "\t") {
      endWord();
    } else if (rest[0] === "\\") {
      if (rest.length < 2 || rest[1] === "\n") return null;
      word = (word ?? "") + rest[1];
      isQuoted = true;
      at++;
    } else if (PLAIN.test(rest)) {
      word = (word ?? "") + rest[0];
    } else if (word === null && /^~(?=$|[/ \t\n;&|])/.test(rest)) {
      word = homedir();
    } else if (HOME_VARIABLE.test(rest)) {
      word = (word ?? "") + homedir();
      at += HOME_VARIABLE.exec(rest)[0].length - 1;
    } else {
      return null;
    }
  }
  endWord();
  return tokens;
}

// Simple commands, each with its words and the operator before it; a redirection's target
// is dropped, since output written to a file is no file read. A target never crosses an
// operator.
function simpleCommands(tokens) {
  const commands = [{ operator: null, words: [] }];
  let dropsNextWord = false;
  for (const token of tokens) {
    if (token.operator) {
      commands.push({ operator: token.operator, words: [] });
      dropsNextWord = false;
    } else if ("redirect" in token) dropsNextWord = token.redirect;
    else if (dropsNextWord) dropsNextWord = false;
    else commands.at(-1).words.push(token.word);
  }
  return commands;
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

// A search reads only its input when its one operand is the pattern.
function isInputSearch(words) {
  const read = readStage(words);
  return read !== null && SEARCH_TOOLS.includes(read.name) && read.operands.length === 1;
}

function isReshaper(words) {
  const read = readStage(words);
  if (read && RESHAPERS.includes(read.name)) return read.operands.length === 0;
  return isInputSearch(words);
}

// A source passes when OUTPUT_SOURCES lists its command and says that use never prints a file, or
// when the program is asked only for its version or its help.
function isOutputSource([command = "", ...rest]) {
  if (rest.length === 1 && (rest[0] === "--version" || rest[0] === "--help")) return true;
  const name = command.toLowerCase();
  return Object.hasOwn(OUTPUT_SOURCES, name) && OUTPUT_SOURCES[name](rest);
}

// Whether a word holding a variable's unknown value stands where the reading can still answer:
// only as the program file an interpreter runs, which runsFile checks.
function isReadableExpansion(words, at) {
  const name = words[0]?.toLowerCase();
  return at === 1 && Object.hasOwn(INTERPRETED_FILES, name) && INTERPRETED_FILES[name](words.slice(1));
}

// A search filters output, not code, when its `|` or `|&` pipeline starts with a command that never
// prints a file's text, every stage between only reshapes that output, and the search reads only
// its input. git grep ignores its input.
function isOutputFilter(commands, index) {
  const stages = [];
  for (let at = index; PIPES.includes(commands[at].operator); at--) stages.unshift(commands[at - 1].words);
  const search = commands[index].words;
  if (stages.length === 0 || !isInputSearch(search)) return false;
  const [source, ...between] = stages;
  return isOutputSource(source) && between.every(isReshaper);
}

// Commands that run the command after their own words, each with its options that take the next
// word as their value. Leading `NAME=value` words are settings, and timeout's first other word is
// its duration.
const WRAPPERS = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t"], nice: ["-n"],
  timeout: ["-s", "-k"], env: ["-u", "-C", "-S"], nohup: [], time: ["-f", "-o"], stdbuf: [],
  exec: ["-a"],
};
const SHELLS = ["sh", "bash", "zsh", "dash", "ksh"];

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

// A search behind a wrapper (`sudo grep`, `timeout 5 rg`), in the string a shell runs with `-c`,
// or in what `eval` runs.
function runsWrappedSearch(words) {
  const [name = "", ...rest] = unwrap(words);
  if (runsSearch([name, rest[0] ?? ""].slice(0, name === "git" ? 2 : 1))) return true;
  if (name === "eval") return namesSearch(rest.join(" "));
  const script = rest.findIndex((word) => /^-[a-z]*c$/.test(word));
  return SHELLS.includes(name) && script >= 0 && namesSearch(rest[script + 1] ?? "");
}

// Heuristic on purpose: a false positive only asks for a bypass marker, while a missed
// search silently skips the index. A command is a search when a shell command in it starts with
// a search tool. The shell reading only lets one of those through: when it reads every word, the
// command holds no quoted string that names a search, which another shell may run, and every
// command in it that runs a search filters output. A command it cannot read keeps that first
// answer. A command the reading can follow is also a search when one of its commands runs one
// behind a wrapper, through a shell's `-c` or `eval`, or after a lone `&`.
function isGrepLikeShell(command, isRead) {
  const tokens = isRead && MAYBE_SEARCH.test(command) ? tokenize(command) : null;
  const isFirstAnswer = startsSearch(command);
  if (!tokens) return isFirstAnswer;
  if (isFirstAnswer && tokens.some(namesQuotedSearch)) return true;
  const runs = isFirstAnswer ? runsSearch : runsWrappedSearch;
  const commands = simpleCommands(tokens);
  if (commands.some(hidesWord)) return isFirstAnswer;
  return commands.some(({ words }, index) => runs(words) && !isOutputFilter(commands, index));
}

const namesQuotedSearch = ({ word, isQuoted }) => isQuoted && namesSearch(word);
const hidesWord = ({ words }) => words.some((word, at) => word.includes(EXPANSION)
  && !isReadableExpansion(words, at));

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

// The absolute path a word names; null on Windows for any other path from `/`, which Git Bash
// maps through its own mount table (`/tmp`, `/usr`) or reads as a network share (`//host`).
function placeOf(folder, word) {
  if (process.platform !== "win32") return resolve(folder, word);
  if (word.startsWith("/") && !MSYS_DRIVE.test(word)) return null;
  return resolve(folder, word.replace(MSYS_DRIVE, "$1:/"));
}

function placesOf(folder, words) {
  const places = words.map((word) => placeOf(folder, word));
  return places.includes(null) ? null : places;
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
// which reads the input by name, and on an option that cannot be read for sure.
function readSearchOperands(options, args) {
  const operands = [];
  const files = [];
  let givesPattern = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "-") return null;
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

// The files a lone `cat` writes into the pipe before a search, which reads only those.
function pipedFiles(commands, index, folder) {
  const source = commands[index - 1];
  const [name = "", ...args] = source.words;
  if (PIPES.includes(source.operator) || name !== "cat" || args.includes("-")) return null;
  const files = args.filter((arg) => !arg.startsWith("-"));
  return files.length ? placesOf(folder, files) : null;
}

// What a grep or rg run in `folder` reads: the paths it names, the files piped into it, or the
// folder itself, which a recursive search walks; null when that cannot be told.
function placesRead(commands, index, folder) {
  const [tool = "", ...args] = commands[index].words;
  const options = PLACE_OPTIONS[tool.toLowerCase()];
  const read = options && readSearchOperands(options, args);
  if (!read) return null;
  const paths = read.givesPattern ? read.operands : read.operands.slice(1);
  const searched = searchedPlaces(commands, index, folder, paths);
  const patternFiles = placesOf(folder, read.files);
  return searched && patternFiles && [...searched, ...patternFiles];
}

// The places a search walks, apart from its pattern files: its paths, the files piped into it, or
// the folder. Only a search whose every option keeps it on its input reads the pipe: `-r` walks
// the folder.
function searchedPlaces(commands, index, folder, paths) {
  if (paths.length) return placesOf(folder, paths);
  if (!PIPES.includes(commands[index].operator)) return [folder];
  return isInputSearch(commands[index].words) ? pipedFiles(commands, index, folder) : [folder];
}

// The working folder after a command. A `cd` to an absolute path moves it only for the commands
// `&&` joins to it, which run only when it worked; one in a pipe or behind `&` runs in a subshell
// and moves nothing. A `cd` that can fail before `;` or a line break, a relative target, which
// can resolve through CDPATH, `cd -`, `pushd`, `popd`, and a `cd` after `&&` or `||`, which may
// be skipped, leave the folder unknown (null).
function nextFolder(commands, index, folder) {
  const { words, operator } = commands[index];
  if (!["cd", "pushd", "popd"].includes(words[0])) return folder;
  const after = commands[index + 1]?.operator;
  if (PIPES.includes(operator) || PIPES.includes(after) || after === "&") return folder;
  if (operator === "&&" || operator === "||" || after !== "&&") return null;
  const target = words[0] === "cd" && words.length === 2 ? placeOf(folder ?? "/", words[1]) : null;
  return target !== null && isAbsolute(words[1].replace(MSYS_DRIVE, "$1:/")) ? target : null;
}

// A `;`, `&`, `||` or line break ends the `&&` chain a `cd` moved the folder for.
const ENDS_CHAIN = [";", "\n", "&", "||"];

// The places a Bash search reads, as absolute paths; null when the reading cannot name every one,
// and the search is then judged by the working folder.
function searchPlaces(command, cwd) {
  const tokens = tokenize(command);
  if (!tokens || tokens.some(namesQuotedSearch)) return null;
  const commands = simpleCommands(tokens);
  if (commands.some(hidesWord)) return null;
  const places = [];
  let folder = cwd;
  for (let index = 0; index < commands.length; index++) {
    const { words, operator } = commands[index];
    if (folder !== cwd && ENDS_CHAIN.includes(operator)) folder = null;
    if ((runsSearch(words) || runsWrappedSearch(words)) && !isOutputFilter(commands, index)) {
      const read = folder && placesRead(commands, index, folder);
      if (!read) return null;
      places.push(...read);
    }
    folder = nextFolder(commands, index, folder);
  }
  return places.length ? places : null;
}

function isShellSearch(payload) {
  const command = payload.tool_input?.command;
  if (typeof command !== "string") return false;
  if (hasBypassMarker(command)) return false;
  return isGrepLikeShell(command, READ_TOOLS.includes(payload.tool_name));
}

function isSearch(payload) {
  if (payload.tool_name === "Grep" || payload.tool_name === "Glob") return true;
  return SHELL_TOOLS.includes(payload.tool_name) && isShellSearch(payload);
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
// or holds the one the session works in. A Bash search is judged by the paths it reads when the
// reading can name them all, and any other search by the place it runs.
function blockReason(payload) {
  if (!isSearch(payload)) return null;
  const cwd = nonEmptyString(payload.cwd) ?? process.cwd();
  const places = READ_TOOLS.includes(payload.tool_name)
    ? searchPlaces(payload.tool_input.command, cwd) : null;
  for (const place of places ?? [searchFolder(payload, cwd)]) {
    const indexFolder = findIndexFolder(place) ?? indexWithin(place, cwd);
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
