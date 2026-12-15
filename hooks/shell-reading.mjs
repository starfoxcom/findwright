// Reads a Bash command into simple commands the way Bash splits it, for the search hook. A part
// whose value can change at run time (any variable, a command substitution, arithmetic, a tilde
// form other than the home folder) reads as UNKNOWN, followed by SPLIT where Bash splits it into
// words (outside double quotes, or a list such as `"$@"` inside them), and an unquoted glob or
// brace character as WILDCARD followed by that character, since either can turn into other words
// or file names. The commands a substitution runs are read too, and kept beside the command that
// holds it, so each can be judged on its own.
import { homedir } from "node:os";

// The reading refuses control characters in the command, so a command cannot spell any marker.
export const UNKNOWN = "\0";
export const WILDCARD = "\u0001";
export const SPLIT = "\u0002";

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
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
// A `$` before any of these starts an expansion; before any other character it stays literal.
const EXPANSION_START = /^\$[\w{([@*#?$!\-=~^+]/;
// A word that ends where one of these starts.
const WORD_END = /^($|[ \t\n;&|<>()])/;
// Words that open or close a compound command, and those that start a simple command without
// being its program.
const RESERVED = ["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "{", "}", "!"];

class Reader {
  // `closesAt`: the reading ends at the `)` that closes a substitution.
  constructor(command, { start = 0, closesAt = false } = {}) {
    this.command = command;
    this.at = start;
    this.isNested = closesAt;
    this.tokens = [];
    this.word = null;
    this.isQuoted = false;
    this.pendingDocuments = [];
    this.depth = 0;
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
    return { tokens: this.tokens, end: this.at };
  }

  append(text) {
    this.word = (this.word ?? "") + text;
  }

  // A value the text does not show; outside double quotes Bash also splits it into words and
  // expands it as a glob.
  appendUnknown(splits) {
    this.append(splits ? UNKNOWN + SPLIT : UNKNOWN);
  }

  endWord() {
    if (this.word !== null) {
      this.tokens.push({ word: this.word, isQuoted: this.isQuoted });
    }
    this.word = null;
    this.isQuoted = false;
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
    if (character === "`") return this.readBackticks(true);
    if (/^[<>]\(/.test(this.rest())) return this.readSubstitution(this.at + 2, false);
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
    // A tilde that starts a word names the home folder; before any other name (`~-`, `~+`,
    // `~user`) it names a folder the text does not show.
    if (this.word === null && character === "~") {
      this.append(/^($|[/ \t\n;&|])/.test(next) ? homedir() : UNKNOWN);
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
      return "closed";
    }
    this.endWord();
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
    // The delimiter is the whole word after quote removal; a word with any quoting in it leaves
    // the body unexpanded, and an unquoted one leaves the body's expansions to run.
    const match = /^(?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+/.exec(this.rest());
    if (!match) return null;
    const delimiter = match[0].replace(/'([^']*)'|"([^"]*)"|\\(.)/g, "$1$2$3");
    const document = { body: "", delimiter, stripsTabs, expands: !/['"\\]/.test(match[0]) };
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
    if (character === "`") return this.readBackticks(false);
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
    if (rest.startsWith("$((")) return this.skipArithmetic(!isInQuotes);
    if (rest.startsWith("$(")) return this.readSubstitution(this.at + 2, !isInQuotes);
    // Where a braced expansion ends depends on the quotes, expansions and braces inside it, which
    // the reading does not follow, so one that holds any is not read.
    const braced = /^\$\{([^}]*)\}/.exec(rest);
    if (rest[1] === "{" && (!braced || /[$`'"{\\]/.test(braced[1]))) return null;
    const plain = NAME.exec(rest.slice(1));
    const name = braced ? braced[1] : plain?.[0];
    const isName = Boolean(name) && NAME.exec(name)?.[0] === name;
    if (braced && !isName) this.tokens.push({ unread: name });
    // `$HOME` is the home folder, as `~` is; any other variable can hold anything. Only a plain
    // name in double quotes stays one word: `"$@"`, `"${a[@]}"` and `"${!p@}"` give one per value.
    if (name === "HOME") this.append(homedir());
    else this.appendUnknown(!isInQuotes || !isName);
    this.at += braced ? braced[0].length : 1 + (plain?.[0].length ?? 1);
    return true;
  }

  skipArithmetic(splits) {
    let depth = 0;
    for (let at = this.at + 1; at < this.command.length; at++) {
      if (this.command[at] === "(") depth++;
      if (this.command[at] === ")" && --depth === 0) {
        this.tokens.push({ unread: this.command.slice(this.at, at + 1) });
        this.appendUnknown(splits);
        this.at = at + 1;
        return true;
      }
    }
    return null;
  }

  // `$(...)`, `<(...)` or `>(...)` starting at `start`: the commands it runs.
  readSubstitution(start, splits) {
    const inner = new Reader(this.command, { start, closesAt: true }).read();
    if (!inner) return null;
    this.tokens.push({ nested: inner.tokens });
    this.appendUnknown(splits);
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

  readBackticks(splits) {
    const end = this.closingAt("`");
    if (end === null) return null;
    const text = this.command.slice(this.at + 1, end).replace(/\\([`\\$])/g, "$1");
    this.tokens.push({ nested: readCommand(text) });
    this.appendUnknown(splits);
    this.at = end + 1;
    return true;
  }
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
// it; null when it holds what cannot be read: an unclosed quote or substitution, a `)` that closes
// nothing, a redirection the reading does not follow, or an unread character anywhere.
export function readCommand(command) {
  if (UNREAD_CHARACTER.test(command)) return null;
  return new Reader(command).read()?.tokens ?? null;
}

// Simple commands, each with its words, the operator before it, the files `<` reads into it, the
// text it is given (`<<<` and here-documents) and the commands nested in it. The text `<<<` gives
// is kept with the quoted words, since a shell may run it. A redirection's target is dropped,
// since output written to a file is no file read. A target never crosses an operator.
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
      if (nextWord === "text") {
        command.readsText = true;
        command.quoted.push(token.word);
      }
      nextWord = null;
    } else if (command.words.length || token.isQuoted || !RESERVED.includes(token.word)) {
      command.words.push(token.word);
      if (token.isQuoted) command.quoted.push(token.word);
    }
  }
  return commands;
}
