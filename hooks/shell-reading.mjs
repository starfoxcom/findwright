// Reads a Bash command into simple commands the way Bash splits it, for the search hook. A part
// whose value the command text does not show (a variable set neither earlier in the command nor in
// the environment, a command substitution, arithmetic, a positional parameter) reads as UNKNOWN,
// and an unquoted glob or brace character as WILDCARD followed by that character, since either
// can turn into other words or file names. The commands a substitution runs are read too, and
// kept beside the command that holds it, so each can be judged on its own.
import { homedir } from "node:os";

// The reading refuses control characters in the command, so a command cannot spell either marker.
export const UNKNOWN = "\0";
export const WILDCARD = "\u0001";

// Characters a reader can take for a word break or miss while Bash keeps them in a word: control
// characters and Unicode spaces, other than space, tab and newline.
const UNREAD_CHARACTER = /(?![ \t\n])[\p{Cc}\p{Cf}\p{Z}]/u;
// Shell operators between simple commands, and an output redirection (`>`, `>>`, `>|`, `&>`,
// `&>>`, `2>&1`).
const OPERATOR = /^(\|\||&&|\|&|\||;|\n|&(?!>)|\(|\))/;
const OUTPUT_REDIRECT = /^&?>[>|]?(&[\d-]*)?/;
// `>&` copies a descriptor only before a number or `-` that ends the word. Before any other word
// Bash sends both outputs to a file of that name, so the reading takes only the copy.
const DUPLICATE = /^>&(\d+-?|-)(?![^ \t\n;&|])/;
const GLOB_CHARACTERS = "*?[]{}";
const NAME = /^[A-Za-z_]\w*/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=(.*)$/s;
// Operators before a command that may skip it or run it in a subshell, and after one that run it
// in a subshell.
const ISOLATING_BEFORE = ["&&", "||", "|", "|&"];
const ISOLATING_AFTER = ["|", "|&", "&"];
// Variables a `cd` changes, whose value the hook's own environment does not show.
const FOLDER_VARIABLES = ["PWD", "OLDPWD"];
// A `$` before any of these starts an expansion; before any other character it stays literal.
const EXPANSION_START = /^\$[\w{([@*#?$!\-=~^+]/;
// A word that ends where one of these starts.
const WORD_END = /^($|[ \t\n;&|<>()])/;
// Words that open or close a compound command, and those that start a simple command without
// being its program.
const RESERVED = ["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "{", "}", "!",
  "time"];
const DECLARATIONS = ["export", "local", "declare", "readonly", "typeset"];

// What one reading learns about the whole line, nested commands included. A line is flat when it
// holds no group, compound command or function, inside which Bash may skip, repeat, isolate or
// delay a command, and no `eval`, `source` or `.`, which change the shell in ways the text does
// not show. `touched` counts the commands that touch each name. `multiTouched` names the variables
// a second reading of a line that is not flat keeps unknown wherever they are set.
const newLine = (multiTouched = new Set()) => ({
  isFlat: true, changesState: false, hidesValues: false, touched: new Map(), multiTouched,
});
const STATE_CHANGERS = ["eval", "source", "."];

class Reader {
  // `closesAt`: the reading ends at the `)` that closes a substitution. `isSubshell`: what the
  // commands set stays in them.
  constructor(command, variables, { start = 0, closesAt = false, isSubshell = false, line }) {
    this.command = command;
    this.variables = variables;
    this.at = start;
    this.isNested = closesAt;
    this.isSubshell = isSubshell || closesAt;
    this.line = line;
    // Each loop variable with whether its loop surely runs.
    this.loops = [];
    this.tokens = [];
    this.word = null;
    this.isQuoted = false;
    this.commandWords = [];
    this.pendingDocuments = [];
    this.depth = 0;
    this.compound = 0;
    this.isAnsiQuote = false;
  }

  // The tokens up to the end of the command, or up to the `)` that closes a nested one, with
  // where it ends; null when the command cannot be read.
  read() {
    while (this.at < this.command.length) {
      const step = this.step();
      if (step === null) return null;
      if (step === "closed") return this.finish();
    }
    return this.isNested ? null : this.finish();
  }

  finish() {
    this.endWord();
    this.endCommand(null);
    return { tokens: this.tokens, end: this.at };
  }

  append(text) {
    this.word = (this.word ?? "") + text;
  }

  endWord() {
    if (this.word !== null) {
      this.tokens.push({ word: this.word, isQuoted: this.isQuoted });
      this.commandWords.push(this.word);
    }
    this.word = null;
    this.isQuoted = false;
  }

  // A variable set where Bash may skip it or runs it in a subshell (beside `&&`, `||`, a pipe or
  // `&`, inside a group, a compound command or a substitution) is unknown afterwards. A loop
  // variable holds its loop's words from its `for` on, and is unknown after a loop that may not
  // have run.
  endCommand(after) {
    const before = this.tokens.findLast((token) => token.operator)?.operator;
    const rest = withoutReserved(this.commandWords);
    const leading = this.commandWords.slice(0, this.commandWords.length - rest.length);
    const delta = compoundDelta(leading, rest[0]);
    this.noteStructure(leading.length > 0 || delta !== 0, programOf(rest)[0]);
    const isConditional = this.isSubshell || this.depth > 0 || this.compound > 0 || leading.length > 0
      || ISOLATING_BEFORE.includes(before) || ISOLATING_AFTER.includes(after);
    for (const name of recordAssignments(rest, this.variables, isConditional)) {
      this.line.touched.set(name, (this.line.touched.get(name) ?? 0) + 1);
      if (this.line.multiTouched.has(name)) this.variables.set(name, null);
    }
    this.recordLoop(rest, leading, isConditional);
    this.compound = Math.max(0, this.compound + delta);
    this.commandWords = [];
  }

  noteStructure(isCompound, program) {
    if (this.depth > 0 || this.compound > 0 || isCompound || program === "function") {
      this.line.isFlat = false;
    }
    if (STATE_CHANGERS.includes(program)) {
      this.line.isFlat = false;
      this.line.changesState = true;
    }
  }

  recordLoop(words, leading, isConditional) {
    if (leading.includes("done")) {
      for (const [name, surelyRuns] of this.loops) if (!surelyRuns) this.variables.set(name, null);
    }
    const name = ["for", "select"].includes(words[0]) && NAME.test(words[1] ?? "") ? words[1] : null;
    if (!name || this.line.multiTouched.has(name)) return;
    this.variables.set(name, loopValue(words.slice(3), words[2] === "in"));
    this.loops.push([name, !isConditional]);
  }

  rest() {
    return this.command.slice(this.at);
  }

  // Reads what starts at the current place; "closed" at the `)` that ends a nested command, null
  // when the command cannot be read.
  step() {
    const character = this.command[this.at];
    if (character === "'" || character === '"') return this.readQuote(character);
    if (character === "$") return this.readDollar(false);
    if (character === "`") return this.readBackticks();
    if (/^[<>]\(/.test(this.rest())) return this.readSubstitution(this.at + 2);
    if (character === "#" && this.word === null) return this.skipComment();
    if (character === "\\") return this.readEscape();
    const operator = OPERATOR.exec(this.rest())?.[0];
    if (operator) return this.readOperator(operator);
    if (/^&?>/.test(this.rest())) return this.readOutput();
    if (character === "<") return this.readInput();
    if (character === " " || character === "\t") {
      this.endWord();
      this.at++;
      return true;
    }
    return this.readPlain(character);
  }

  readPlain(character) {
    const next = this.rest().slice(1);
    // A brace that stands alone opens or closes a group, and `{}` is find's placeholder; any other
    // brace can start a brace expansion.
    const lone = /^(\{\}|\{|\})/.exec(this.rest())?.[0];
    if (this.word === null && character === "~" && /^($|[/ \t\n;&|])/.test(next)) {
      this.append(homedir());
    } else if (this.word === null && lone && WORD_END.test(this.rest().slice(lone.length))) {
      this.append(lone);
      this.at += lone.length;
      return true;
    } else {
      this.append(GLOB_CHARACTERS.includes(character) ? WILDCARD + character : character);
    }
    this.at++;
    return true;
  }

  readEscape() {
    const next = this.command[this.at + 1];
    if (next === undefined) return null;
    if (next !== "\n") {
      this.append(next);
      this.isQuoted = true;
    }
    this.at += 2;
    return true;
  }

  readOperator(operator) {
    if (operator === "(") this.depth++;
    if (operator === ")" && this.depth === 0) {
      if (!this.isNested) return null;
      this.endWord();
      this.endCommand(null);
      return "closed";
    }
    this.endWord();
    this.endCommand(operator);
    if (operator === ")") this.depth--;
    this.tokens.push({ operator });
    this.at += operator.length;
    if (operator === "\n") this.readDocuments();
    return true;
  }

  readOutput() {
    const rest = this.rest();
    const redirect = OUTPUT_REDIRECT.exec(rest)[0];
    if (redirect.includes(">&") && !DUPLICATE.test(rest)) return null;
    // An unquoted digit glued to `>` names a file descriptor. Any other word stays one: Bash
    // passes `"2">out`, `2&>out` and a number too large for a descriptor as an argument.
    const isDescriptor = !this.isQuoted && /^\d$/.test(this.word ?? "");
    if (redirect.startsWith(">") && isDescriptor) this.word = null;
    this.endWord();
    this.tokens.push({ redirect: !redirect.includes(">&") });
    this.at += redirect.length;
    return true;
  }

  // `<` reads a file into the command, `<<<` gives it one word as text, and `<<` a here-document,
  // whose lines start after the next line break.
  readInput() {
    const rest = this.rest();
    if (/^<[&>]/.test(rest)) return null;
    this.endWord();
    if (rest.startsWith("<<<")) {
      this.tokens.push({ data: true });
      this.at += 3;
    } else if (rest.startsWith("<<")) {
      return this.readDocumentStart(rest.startsWith("<<-"));
    } else {
      this.tokens.push({ input: true });
      this.at += 1;
    }
    return true;
  }

  readDocumentStart(stripsTabs) {
    this.at += stripsTabs ? 3 : 2;
    while (this.command[this.at] === " " || this.command[this.at] === "\t") this.at++;
    const match = /^(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))/.exec(this.rest());
    if (!match) return null;
    const delimiter = (match[1] ?? match[2] ?? match[3]).replace(/\\/g, "");
    // An unquoted delimiter leaves the body's expansions, substitutions included, to run.
    const document = { body: "", delimiter, stripsTabs, expands: match[3] !== undefined && !match[3].includes("\\") };
    this.pendingDocuments.push(document);
    this.tokens.push({ document });
    this.at += match[0].length;
    return true;
  }

  // The lines of each here-document started on the line just ended.
  readDocuments() {
    for (const document of this.pendingDocuments) {
      const lines = [];
      while (this.at < this.command.length) {
        const end = this.command.indexOf("\n", this.at);
        const line = this.command.slice(this.at, end < 0 ? undefined : end);
        this.at = end < 0 ? this.command.length : end + 1;
        if ((document.stripsTabs ? line.replace(/^\t+/, "") : line) === document.delimiter) break;
        lines.push(line);
      }
      document.body = lines.join("\n");
    }
    this.pendingDocuments = [];
  }

  skipComment() {
    const end = this.command.indexOf("\n", this.at);
    this.at = end < 0 ? this.command.length : end;
    return true;
  }

  readQuote(quote) {
    if (this.isAnsiQuote && quote === "'") return this.readAnsiQuote();
    this.isAnsiQuote = false;
    this.isQuoted = true;
    this.at++;
    if (quote === "'") {
      const end = this.command.indexOf("'", this.at);
      if (end < 0) return null;
      this.append(this.command.slice(this.at, end));
      this.at = end + 1;
      return true;
    }
    this.append("");
    while (this.command[this.at] !== '"') {
      if (this.at >= this.command.length) return null;
      if (this.readQuotedCharacter() === null) return null;
    }
    this.at++;
    return true;
  }

  // One character, escape or expansion inside double quotes.
  readQuotedCharacter() {
    const character = this.command[this.at];
    if (character === "\\" && '$`"\\\n'.includes(this.command[this.at + 1] ?? "")) {
      if (this.command[this.at + 1] !== "\n") this.append(this.command[this.at + 1]);
      this.at += 2;
      return true;
    }
    if (character === "$") return this.readDollar(true);
    if (character === "`") return this.readBackticks();
    this.append(character);
    this.at++;
    return true;
  }

  // `$'...'`, whose escapes stand for characters the reading does not decode.
  readAnsiQuote() {
    const end = this.closingAt("'");
    if (end === null) return null;
    this.append(UNKNOWN);
    this.isQuoted = true;
    this.isAnsiQuote = false;
    this.at = end + 1;
    return true;
  }

  readDollar(isInQuotes) {
    const rest = this.rest();
    if (!isInQuotes && (rest[1] === "'" || rest[1] === '"')) {
      this.isAnsiQuote = rest[1] === "'";
      this.at++;
      return true;
    }
    if (!EXPANSION_START.test(rest)) {
      this.append("$");
      this.at++;
      return true;
    }
    if (rest.startsWith("$((")) return this.skipArithmetic();
    if (rest.startsWith("$(")) return this.readSubstitution(this.at + 2);
    // Where a braced expansion ends depends on the quotes, expansions and braces inside it, which
    // the reading does not follow, so one that holds any is not read.
    const braced = /^\$\{([^}]*)\}/.exec(rest);
    if (rest[1] === "{" && (!braced || /[$`'"{\\]/.test(braced[1]))) return null;
    const plain = NAME.exec(rest.slice(1));
    const name = braced ? (NAME.exec(braced[1])?.[0] === braced[1] ? braced[1] : null) : plain?.[0];
    if (braced && !name) this.tokens.push({ unread: braced[1] });
    const isKnown = name && !this.line.hidesValues;
    this.append(isKnown ? valueOf(name, this.variables, isInQuotes) : UNKNOWN);
    this.at += braced ? braced[0].length : 1 + (plain?.[0].length ?? 1);
    return true;
  }

  skipArithmetic() {
    let depth = 0;
    for (let at = this.at + 1; at < this.command.length; at++) {
      if (this.command[at] === "(") depth++;
      if (this.command[at] === ")" && --depth === 0) {
        this.tokens.push({ unread: this.command.slice(this.at, at + 1) });
        this.append(UNKNOWN);
        this.at = at + 1;
        return true;
      }
    }
    return null;
  }

  // `$(...)`, `<(...)` or `>(...)` starting at `start`: its commands, read in a copy of the
  // variables, since they run in a subshell.
  readSubstitution(start) {
    const inner = new Reader(this.command, new Map(this.variables),
      { start, closesAt: true, line: this.line }).read();
    if (!inner) return null;
    this.tokens.push({ nested: inner.tokens });
    this.append(UNKNOWN);
    this.at = inner.end + 1;
    return true;
  }

  // Where `closer` next stands after the current place, past backslash escapes; null if nowhere.
  closingAt(closer) {
    let end = this.at + 1;
    while (end < this.command.length && this.command[end] !== closer) {
      end += this.command[end] === "\\" ? 2 : 1;
    }
    return end < this.command.length ? end : null;
  }

  readBackticks() {
    const end = this.closingAt("`");
    if (end === null) return null;
    const text = this.command.slice(this.at + 1, end).replace(/\\([`\\$])/g, "$1");
    const inner = new Reader(text, new Map(this.variables), { isSubshell: true, line: this.line });
    this.tokens.push({ nested: inner.read()?.tokens ?? null });
    this.append(UNKNOWN);
    this.at = end + 1;
    return true;
  }
}

// The value `$name` gives: what the command set it to before, or the environment's; UNKNOWN when
// neither is known, and, unquoted, when the value could split into words or expand to file names.
function valueOf(name, variables, isInQuotes) {
  if (FOLDER_VARIABLES.includes(name)) return UNKNOWN;
  const value = variables.has(name) ? variables.get(name)
    : name === "HOME" ? homedir() : process.env[name];
  if (value === null || value === undefined) return UNKNOWN;
  if (isInQuotes) return value;
  // A value the command set keeps its wildcards marked; the environment's can hold bare ones.
  const unmarked = value.replaceAll(new RegExp(`${WILDCARD}.`, "gs"), "");
  return value === "" || /[\s*?[\]{}]/.test(unmarked) ? UNKNOWN : value;
}

// What a simple command's words, past its reserved words, show about variables. `NAME=value`
// words that make up the whole command, or a declaration of them, set each for the commands after
// it; `+=` leaves it unknown. Any other word that is a bare name, or a name before `=`, may name a
// variable the program sets (`read`, `unset`, `printf -v`, `mapfile`, `eval`), so that variable is
// unknown afterwards. Returns every name the command touched.
function recordAssignments(words, variables, isConditional) {
  const isDeclaration = DECLARATIONS.includes(words[0]);
  const settings = isDeclaration ? words.slice(1).filter((word) => !word.startsWith("-")) : words;
  const isAssignment = settings.length > 0 && settings.every((word) => ASSIGNMENT.test(word));
  const touched = [];
  for (const word of words) {
    const name = ASSIGNMENT.exec(word)?.[1] ?? (NAME.exec(word)?.[0] === word ? word : null);
    if (name) touched.push(name);
    if (name) variables.set(name, null);
  }
  if (!isAssignment) return touched;
  for (const word of settings) {
    const [, name, append, value] = ASSIGNMENT.exec(word);
    variables.set(name, isConditional || append || value.includes(UNKNOWN) ? null : value);
  }
  return touched;
}

// How a command's first word changes the depth of compound commands: `if`, a loop, `case` and
// `{` open one, and `fi`, `done`, `esac` and `}` close one.
function compoundChange(word) {
  if (["if", "while", "until", "{"].includes(word)) return 1;
  return ["fi", "done", "esac", "}"].includes(word) ? -1 : 0;
}

// The change made by a command's reserved words before its program and by its program, where
// `for`, `select` and `case`, which take words of their own, open one too.
const compoundDelta = (leading, program) => leading.reduce((sum, word) => sum + compoundChange(word), 0)
  + (["for", "select", "case"].includes(program) ? 1 : 0);

// What a loop variable's value is known to be: the one word a loop goes over, or, when every
// word ends in the same extension, an unknown name with that extension, so a path built from it
// still shows what kind of file it names; null otherwise.
function loopValue(list, hasList) {
  if (!hasList || !list.length || list.some((word) => word.includes(UNKNOWN))) return null;
  if (list.length === 1) return list[0];
  const extensions = list.map((word) => /\.\w+$/.exec(word)?.[0]);
  return extensions[0] && extensions.every((extension) => extension === extensions[0])
    ? UNKNOWN + extensions[0] : null;
}

export function withoutReserved(words) {
  let at = 0;
  while (RESERVED.includes(words[at])) at++;
  return words.slice(at);
}

// A simple command's words from its program on, past its settings and the `command` or `builtin`
// (with their options) that run it as it is.
export function programOf(words) {
  let at = 0;
  while (ASSIGNMENT.test(words[at] ?? "")) at++;
  while (["command", "builtin"].includes(words[at])) {
    at++;
    while (words[at]?.startsWith("-")) at++;
  }
  return words.slice(at);
}

// The command's tokens: words, operators, redirections, here-documents and the commands nested in
// it, and whether the line is flat; null when it holds what cannot be read: an unclosed quote or
// substitution, a `)` that closes nothing, a redirection the reading does not follow, or an unread
// character anywhere. A line that is not flat is read again with every variable it touches
// unknown until it is set, any it touches more than once unknown everywhere, since a loop or a
// function may run the other write first, and after `eval`, `source` or `.` every variable.
export function readCommand(command, variables = new Map()) {
  if (UNREAD_CHARACTER.test(command)) return null;
  const line = newLine();
  const read = new Reader(command, new Map(variables), { line }).read();
  if (!read || line.isFlat) return read && { tokens: read.tokens, isFlat: true };
  const unknown = new Map(variables);
  for (const name of line.touched.keys()) unknown.set(name, null);
  const multiTouched = [...line.touched].filter(([, count]) => count > 1).map(([name]) => name);
  const again = { ...newLine(new Set(multiTouched)), isFlat: false, hidesValues: line.changesState };
  const reread = new Reader(command, unknown, { line: again }).read();
  return reread && { tokens: reread.tokens, isFlat: false };
}

// Simple commands, each with its words, the operator before it, the files `<` reads into it, the
// text it is given (`<<<` and here-documents) and the commands nested in it. A redirection's target
// is dropped, since output written to a file is no file read. A target never crosses an operator.
export function simpleCommands(tokens) {
  const newCommand = (operator) => ({
    operator, words: [], quoted: [], inputs: [], documents: [], nested: [], unread: [],
    readsText: false,
  });
  const commands = [newCommand(null)];
  let nextWord = null;
  for (const token of tokens) {
    const command = commands.at(-1);
    if (token.operator) {
      commands.push(newCommand(token.operator));
      nextWord = null;
    } else if ("redirect" in token) nextWord = token.redirect ? "drop" : null;
    else if (token.input) nextWord = "input";
    else if (token.data) nextWord = "text";
    else if (token.document) {
      command.documents.push(token.document);
      command.readsText = true;
    } else if ("nested" in token) command.nested.push(token.nested);
    else if ("unread" in token) command.unread.push(token.unread);
    else if (nextWord) {
      if (nextWord === "input") command.inputs.push(token.word);
      if (nextWord === "text") command.readsText = true;
      nextWord = null;
    } else if (command.words.length || token.isQuoted || !RESERVED.includes(token.word)) {
      command.words.push(token.word);
      if (token.isQuoted) command.quoted.push(token.word);
    }
  }
  return commands;
}
