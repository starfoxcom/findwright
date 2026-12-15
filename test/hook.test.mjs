import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("../hooks/findwright-first.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "findwright-hook-"));
const indexed = join(root, "indexed");
const plain = join(root, "plain");
mkdirSync(join(indexed, ".findwright"), { recursive: true });
writeFileSync(join(indexed, ".findwright", "index.db"), "");
mkdirSync(plain, { recursive: true });
mkdirSync(join(indexed, "src"), { recursive: true });
writeFileSync(join(indexed, "src", "a.mjs"), "");
mkdirSync(join(indexed, "docs"), { recursive: true });
writeFileSync(join(indexed, "docs", "notes.md"), "");
after(() => rmSync(root, { recursive: true, force: true }));

function run(stdin, env = process.env) {
  const result = spawnSync(process.execPath, [HOOK], { input: stdin, encoding: "utf8", env });
  return { code: result.status, stderr: result.stderr };
}

const call = (toolName, toolInput, cwd) =>
  JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd });
const shell = (command, cwd = indexed) => call("Bash", { command }, cwd);

const deepInside = join(indexed, "src", "deep");
const slashes = (path) => path.replaceAll("\\", "/");
const outsideFile = slashes(join(plain, "package.json"));
const ROWS = [
  ["Grep in an indexed folder is blocked", call("Grep", { pattern: "foo" }, indexed), true],
  ["Glob in an indexed folder is blocked", call("Glob", { pattern: "*.mjs" }, indexed), true],
  ["Grep in a folder with no index is allowed", call("Grep", { pattern: "foo" }, plain), false],
  ["Grep with an indexed target path is blocked from outside",
    call("Grep", { pattern: "foo", path: indexed }, plain), true],
  ["Grep below the index root is blocked", call("Grep", { pattern: "foo" }, deepInside), true],
  ["Grep with a target path outside the index is allowed from inside",
    call("Grep", { pattern: "foo", path: plain }, indexed), false],
  ["Grep with a relative path inside the index is blocked",
    call("Grep", { pattern: "foo", path: "src" }, indexed), true],
  ["Glob with an absolute pattern outside the index is allowed from inside",
    call("Glob", { pattern: join(plain, "**", "*.md") }, indexed), false],
  ["Glob with an outside path and an absolute pattern inside the index is blocked",
    call("Glob", { path: plain, pattern: join(indexed, "src", "*.mjs") }, indexed), true],
  ["Glob with an absolute pattern inside the index is blocked from outside",
    call("Glob", { pattern: join(indexed, "src", "*.mjs") }, plain), true],
  ["Glob with a pattern at the drive root, which holds the index, is blocked from inside",
    call("Glob", { pattern: `${parse(indexed).root}**/*.mjs` }, indexed), true],
  ["Grep with a parent folder of the index as its path is blocked from inside",
    call("Grep", { pattern: "foo", path: ".." }, indexed), true],
  ["grep -rn in an indexed folder is blocked", shell("grep -rn foo ."), true],
  ["rg fed a code file by cat is blocked", shell("cat src/a.mjs | rg foo"), true],
  ["rg fed a notes file by cat is allowed", shell("cat notes.txt | rg foo"), false],
  ["grep filtering test output is allowed",
    shell('git status --short && node --test | grep -E "^ok (pass|fail)"'), false],
  ["grep filtering a file list is allowed", shell("ls hooks | grep -v agent-"), false],
  ["grep filtering a CI log is allowed", shell("gh run view 5 --log-failed | grep error"), false],
  ["grep filtering output with a quoted pattern and a redirect is allowed",
    shell('npm test 2>&1 | grep -v "skip me" > out.txt'), false],
  ["grep after output reshaped by tail is allowed", shell("npm test | tail -20 | grep fail"), false],
  ["grep after a pipe reads that output whatever prints it",
    shell("git diff | grep '^+'; sed -n 1,40p src/a.mjs | grep -v import; make 2>&1 | grep error"),
    false],
  ["grep naming a file after a pattern given by --regexp is blocked",
    shell("ls | grep --regexp=foo src/a.mjs"), true],
  ["grep fed by a file behind a background ls is blocked",
    shell("ls & cat src/a.mjs | grep foo"), true],
  ["grep naming a file after -- is blocked", shell("ls | grep -- -foo src/a.mjs"), true],
  ["ack searching the files its input lists is blocked", shell("git ls-files | ack -x foo"), true],
  ["a quoted number before a redirect is a pattern, not a descriptor",
    shell('ls | grep "2">out src/a.mjs'), true],
  ["a number before &> is an argument, not a descriptor", shell("ls | grep foo 2&>out"), true],
  ["a number too large for a descriptor is an argument", shell("ls | grep foo 99999999999>out"), true],
  [">& before a file name does not leave the file name as the source",
    shell("3>&1 >& echo cat src/a.mjs >&3 | grep foo"), true],
  ["a form feed, which Bash keeps inside a word, does not split an option from a file",
    shell("ls | sort -t\f src/a.mjs | grep foo"), true],
  ["a backslash joining two lines inside double quotes does not hide a search",
    shell('ls | grep x; bash -c "cat src/a.mjs | gr\\\nep foo"'), true],
  ["PowerShell: a piped search stays a search, since its word passing is not read",
    call("PowerShell", { command: "npm test | grep fail" }, indexed), true],
  ["a clobbering redirect does not hide the file after its target",
    shell("ls | grep foo >|out src/a.mjs"), true],
  ["a quoted expansion that yields several words is blocked",
    shell('set -- foo src/a.mjs; ls | grep "$@"'), true],
  ["an abbreviated long option, which GNU tools accept, is blocked", shell("ls | grep --recursi foo"), true],
  ["a count inside a flag cluster does not hide the flags after it", shell("ls | grep -2r foo"), true],
  ["options that take the next word as their value are allowed",
    shell("npm test | cut -d ' ' -f 2 | sort -k 1 | uniq -c | grep -A 3 fail"), false],
  ["a context option whose number is optional does not take the pattern as its value",
    shell("ls | ag -C foo src"), true],
  ["a long context option whose number is optional does not take the pattern as its value",
    shell("git ls-files | ack --context foo src"), true],
  ["a letter glued after an optional count is not taken for its value",
    shell("git ls-files | ack -Cx foo"), true],
  ["ack --colour is a switch, not an option that takes the pattern",
    shell("git ls-files | ack --colour foo src"), true],
  ["a context count glued to its option is allowed", shell("npm test | ag -C3 fail"), false],
  ["findstr after a pipe stays a search, since its options are not read",
    shell("ls | findstr foo"), true],
  ["a quoted alternation does not hide the file after it",
    shell('ls | grep -E "foo|bar" src/a.mjs'), true],
  ["a quoted ; does not end the search before its file", shell('ls | grep "a;b" src/a.mjs'), true],
  ["an unquoted variable, which can expand to a file, is blocked", shell("ls | grep $PATTERN"), true],
  ["an unquoted glob, which can expand to files, is blocked", shell("ls | grep foo*"), true],
  ["a search inside a quoted command string is blocked",
    shell('npm test | bash -c "cat src/a.mjs | grep foo"'), true],
  ["an escaped search name cannot stand in for one hidden in a quoted command string",
    shell('ls | \\grep x; npm test | bash -c "cat a.mjs | grep foo"'), true],
  ["a redirection before a search name cannot stand in for one in a quoted command string",
    shell('ls | >out grep x; npm test | bash -c "cat a.mjs | grep foo"'), true],
  ["an input redirection glued to the pattern is blocked", shell("ls | grep foo<src/a.mjs"), true],
  ["grep given text by a here-string is allowed", shell('grep -c foo <<< "$(git log)"'), false],
  ["grep filtering a one-line commit list is allowed", shell("git log --oneline -n 20 | grep fix"), false],
  ["grep filtering a push report is allowed",
    shell('git push -u origin feature/x 2>&1 | grep -v "^remote:"'), false],
  ["grep filtering fetch and pull reports is allowed",
    shell("git fetch origin | grep -v From; git pull 2>&1 | grep -i conflict"), false],
  ["a lone & in a commit message does not start a search", shell('git commit -m "docs: sed & grep tips"'),
    false],
  ["grep behind sudo is blocked", shell("sudo -u root grep -rn foo ."), true],
  ["rg behind timeout and its duration is blocked", shell("timeout -s KILL 5 rg foo"), true],
  ["grep behind a setting and env is blocked", shell("LC_ALL=C env -i grep -rn foo ."), true],
  ["grep inside a command string a shell runs is blocked", shell("sh -c 'grep -rn foo .'"), true],
  ["grep run by eval is blocked", shell("eval 'grep -rn foo .'"), true],
  ["grep after a lone & is blocked", shell("sleep 1 & grep -rn foo ."), true],
  ["grep after |& fed by a file is blocked", shell("cat src/a.mjs |& grep foo"), true],
  ["a command that names a search tool as its argument is allowed", shell("which rg && man grep"), false],
  ["a wrapper running another command that names a search is allowed",
    shell("sudo apt install ripgrep"), false],
  ["a command the reading cannot follow that only mentions grep is allowed",
    shell('git commit -m "fix: let grep filter $OUTPUT"'), false],
  ["grep after a pipe that carries the error output too is allowed", shell("npm test |& grep fail"), false],
  ["grep after head with a line count is allowed", shell("npm test | head -n 50 | grep fail"), false],
  ["grep filtering a script's output is allowed", shell("python tools/report.py | grep ok"), false],
  ["grep filtering a build run through a package manager is allowed",
    shell("npm run build 2>&1 | grep -i error"), false],
  ["a quoted end anchor in the pattern is allowed", shell('git push 2>&1 | grep -v "^remote: *$"'), false],
  ["a quoted zsh expansion, which can split into grep options, is blocked",
    shell("o='-rn TODO src'; ls | grep \"$=o\""), true],
  ["a quoted $ before a character that starts no expansion is allowed",
    shell('git branch -a | grep -cE "feature$|main"'), false],
  ["a quoted positional parameter, which can be an option, is blocked", shell('ls | grep "$1"'), true],
  ["grep filtering a plugin test run is allowed",
    shell('claude plugin test . 2>&1 | grep -E "fail|pass$"'), false],
  ["a program asked for its version is allowed", shell("git --version | grep -i git"), false],
  ["a program asked for its version and given a file is blocked",
    shell("cat --version src/a.mjs | grep foo"), true],
  ["grep filtering a commit's hook output is allowed",
    shell('git commit -m "fix: x" 2>&1 | grep -E "fail|pass"'), false],
  ["a script named by a quoted variable path is allowed",
    shell('python "$H/engine/home.py" list-hooks | grep -i findwright'), false],
  ["a quoted variable as the pattern, which can be an option, is blocked", shell('ls | grep "$P"'), true],
  ["grep -R after a pipe is blocked", shell("ls | grep -R foo"), true],
  ["rg naming a folder after a pipe is blocked", shell("echo x | rg foo src/"), true],
  ["git grep after a pipe is blocked", shell("echo x | git grep -efoo"), true],
  ["grep from xargs is blocked", shell("git ls-files | xargs grep foo"), true],
  ["git grep is blocked", shell("git grep foo"), true],
  ["findstr in PowerShell is blocked",
    call("PowerShell", { command: "findstr foo a.txt" }, indexed), true],
  ["ls is allowed", shell("ls"), false],
  ["grep outside an indexed folder is allowed", shell("grep -rn foo .", plain), false],
  ["grep of a file outside the index is allowed from inside",
    shell(`grep '"version"' "${outsideFile}"`), false],
  ["grep of a file named through a quoted $HOME outside the index is allowed",
    shell(`grep '"version"' "$HOME/.bindwright/helper/package.json"`), false],
  ["grep of a file named through an unquoted ${HOME} outside the index is allowed",
    shell("grep version ${HOME}/.bindwright/helper/package.json"), false],
  ["a variable that only starts with HOME stays unknown and is blocked",
    shell('grep version "$HOMEDIR/a.mjs"'), true],
  ["a file outside the index piped to grep is allowed from inside",
    shell(`cat "${outsideFile}" | grep version`), false],
  ["a recursive grep behind a piped file outside the index walks the folder and is blocked",
    shell(`cat "${outsideFile}" | grep -rn version`), true],
  ["a cd that a failed test can skip leaves the place unknown",
    shell(`test -d "${slashes(plain)}" && cd "${slashes(plain)}" && grep -rn foo .`), true],
  ["a search a loop runs after a cd into the index later in its body is blocked",
    shell(`for i in 1 2; do grep -rn foo .; cd "${slashes(indexed)}"; done`, plain), true],
  ["a relative path after a cd the hook cannot place is judged by the working folder",
    shell(`cd "$FINDWRIGHT_TEST_UNSET" && grep -rn foo ../plain`), true],
  ["a search in a shell string run behind command is blocked",
    shell("command bash -c 'grep -rn foo .'"), true],
  ["a search in quoted text piped to a shell is blocked",
    shell('echo "grep -rn foo ." | bash'), true],
  ["a search in the text a here-string gives a shell is blocked",
    shell('bash <<< "grep -rn foo ."'), true],
  ["a search a loop runs after an unplaceable cd later in its body is blocked",
    shell('for d in a b; do grep -rn foo ../plain; cd "$d"; done'), true],
  ["an unplaceable cd that is not the first word of its command is seen",
    shell('function f { cd "$d"; grep -rn foo ../plain; }; f'), true],
  ["a quoted search on a line that starts a search is blocked, whatever program gets it",
    shell('git commit -m "fix: x | grep y"'), true],
  ["a -c string a shell behind any program runs is read",
    shell("setsid bash -c 'grep -rn foo .'"), true],
  ["a here-document a shell behind any program reads is read",
    shell("flock /tmp/l bash <<'EOF'\ngrep -rn foo .\nEOF"), true],
  ["a -c string the reading cannot follow is judged when it names a search after a lone &",
    shell("bash -c 'sleep 1 & grep -rn TODO . >&out.txt'"), true],
  ["a code file a cat behind a wrapper pipes to grep is blocked",
    shell("sudo cat src/a.mjs | grep foo"), true],
  ["files a cat run by another program pipes to grep are judged by the working folder",
    shell("git ls-files | xargs cat | grep foo"), true],
  ["a line whose cds reach too many folders keeps the folders it found",
    shell(`cd "${slashes(indexed)}" && grep -rn foo .; cd a; cd b; cd c`, plain), true],
  ["a cd the hook cannot place keeps the path a search names",
    shell(`grep -rn foo "${slashes(indexed)}/src"; cd -`, plain), true],
  ["a search whose places cannot be told keeps the paths it names",
    shell(`grep -rn foo "${slashes(indexed)}/src" "$FINDWRIGHT_TEST_UNSET"`, plain), true],
  ["a code file a cat reads through < and pipes to grep is blocked",
    shell("cat < src/a.mjs | grep foo"), true],
  ["a code file any command reads through < and pipes to grep is blocked",
    shell("sort < src/a.mjs | grep foo"), true],
  ["a search whose unknown part holds a word too long for a file name is still blocked",
    shell(`git grep -n "${"a".repeat(40_000)}"`), true],
  ["a here-document a wrapper with no command gives to its shell is read",
    shell("sudo -s <<'EOF'\ngrep -rn foo .\nEOF"), true],
  ["grep of a file inside the index beside one outside is blocked",
    shell(`grep version "${outsideFile}" src/a.mjs`), true],
  ["a bare grep -C, whose number BSD grep makes optional, leaves the places unknown",
    shell(`grep -C TODO src/a.mjs "${outsideFile}"`), true],
  ["a grep -C with its number glued on reads a file outside the index",
    shell(`grep -C3 version "${outsideFile}"`), false],
  ["a bare grep --context, whose value one version requires, leaves the places unknown",
    shell(`grep -rn --context 2 "${outsideFile}"`), true],
  ["a short option the hook does not know leaves the places unknown",
    shell(`grep -X 2 "${outsideFile}"`), true],
  ["rg --files, which takes no pattern, leaves the places unknown",
    shell(`rg --files src "${outsideFile}"`), true],
  ["a path from / that Git Bash maps through its mount table leaves the place unknown on Windows",
    shell("grep -n version /usr/share/a.mjs"), process.platform === "win32"],
  ["a notes file from / that Git Bash maps through its mount table is allowed",
    shell("grep -n version /usr/share/notes.txt"), false],
  ["an abbreviated long option, which GNU grep accepts, leaves the places unknown",
    shell(`grep --regex=TODO src/a.mjs "${outsideFile}"`), true],
  ["a cd before ; whose grep only filters another command's output is allowed",
    shell(`cd "${slashes(indexed)}"; git log --oneline | grep fix`), false],
  ["a pattern file outside the index does not stand in for the folder a search walks",
    shell(`rg -f "${outsideFile}"`), true],
  ["a recursive grep of a folder that holds the index is blocked",
    shell(`grep -rn foo "${slashes(root)}"`), true],
  ["a variable set earlier to the index folder still blocks a recursive grep of it",
    shell(`S="${slashes(indexed)}"; grep -rn foo "$S"`), true],
  ["a glob elsewhere in the command does not hide where a grep reads",
    shell(`ls src/* | head; grep -n x "${outsideFile}"`), false],
  ["a substitution elsewhere in the command leaves a recursive grep blocked",
    shell("echo $(date) `whoami`; grep -rn foo ."), true],
  ["a recursive grep inside a substitution is blocked", shell("n=$(grep -rn foo . | wc -l)"), true],
  ["a grep of a named settings file inside the index is allowed",
    shell("grep -n tracker .bindwright/project.json"), false],
  ["a grep of a named code file inside the index is blocked", shell("grep -n foo src/a.mjs"), true],
  ["a grep of a glob of notes is allowed", shell("grep -n foo docs/*.md"), false],
  ["a grep of notes named through a quoted variable is allowed",
    shell('grep -n foo "$S/notes.md"'), false],
  ["a grep of a glob of code files is blocked", shell("grep -n foo src/*.mjs"), true],
  ["a search in a commit message read from a here-document is allowed",
    shell("git commit -F - <<'EOF'\ngrep -rn foo .\nEOF"), false],
  ["a search in a here-document a shell runs is blocked", shell("bash <<'EOF'\ngrep -rn foo .\nEOF"), true],
  ["a grep of each code file a loop names is blocked",
    shell('for f in a.mjs b.mjs; do grep -n x "$f"; done'), true],
  ["a search in a command line xargs runs is blocked", shell("ls | xargs sh -c 'grep -rn foo .'"), true],
  ...[
    `R=$(git rev-parse --show-toplevel); cd "${slashes(plain)}" && grep -rn foo "$R/src"`,
    'echo "${V:-$(grep -rn foo .)}"',
    "echo $(( $(grep -rn foo . | wc -l) + 1 ))",
    "cat <<EOF\n$(grep -rn foo .)\nEOF",
    "cat <<'EOF' | bash\ngrep -rn foo .\nEOF",
    'echo "${OUT:-$(cd ${DIR}; grep -rn foo .)}"',
    "/bin/bash <<'EOF'\ngrep -rn foo .\nEOF",
    "cat <<'EOF' | xargs -I{} sh -c '{}'\ngrep -rn foo .\nEOF",
    `echo "$(cat <<'EOF'\ngrep -rn foo .\nEOF\n)" | bash`,
    "command bash <<'EOF'\ngrep -rn foo .\nEOF",
    "cat > s.sh <<'EOF'\ngrep -rn foo .\nEOF\nsource s.sh",
    `grep -rn foo "${slashes(plain)}"/{a,../indexed/src}`,
    `grep -rn foo "${slashes(plain)}"/*/../../indexed/src`,
    "grep -rn foo */",
    "grep -rn foo nothing-matches-*",
    "cat > s.sh <<'EOF'\ngrep -rn foo .\nEOF\nout=$(bash s.sh)",
    `cd "${slashes(plain)}" && grep -rn foo ~-/src`,
    "time -p grep -rn foo .",
    "cat <<'E'OF\ntext\nEOF\ngrep -rn foo .",
    "grep -rn foo */data.json/",
    "grep -rn foo */data.json",
    "grep -rn foo {src,notes}.md",
    "grep -rn foo $DIRS.md",
    "grep -n foo $S/notes.md",
    'grep -rn foo "${dirs[@]}/notes.md"',
    'grep -rn foo "$@.md"',
    "shopt -s nullglob; grep -rn foo zz*.md",
    "IFS=1; grep -rn foo .$((1)).md",
  ].map((command) => [`a search the reading cannot place stays blocked: ${command}`, shell(command), true]),
  ["the bypass marker lets grep through",
    shell("grep -rn foo . # FINDWRIGHT_BYPASS: markdown only"), false],
  ["a Read call is never blocked",
    call("Read", { file_path: join(indexed, "a.mjs") }, indexed), false],
  ["a non-string command fails open", call("Bash", { command: 5 }, indexed), false],
  ["malformed JSON fails open", "{not json", false],
  ["empty stdin fails open", "", false],
  ["a non-object payload fails open", "42", false],
];

if (process.platform === "win32") {
  const gitBashPath = slashes(indexed)
    .replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  ROWS.push(["a Git Bash drive path into the index is blocked",
    shell(`grep -rn foo "${gitBashPath}"`, plain), true]);
}

test("a file named through $HOME inside the index is still blocked", () => {
  const home = { ...process.env, HOME: root, USERPROFILE: root };
  for (const path of ['"$HOME/indexed/a.mjs"', "${HOME}/indexed/a.mjs"]) {
    assert.equal(run(shell(`grep -n version ${path}`, plain), home).code, 2, path);
  }
});

test("the refusal says the bypass marker works in a Monitor command too", () => {
  assert.match(run(shell("grep -rn foo .")).stderr, /Bash, PowerShell or Monitor command/);
});

for (const [name, stdin, blocked] of ROWS) {
  test(name, () => {
    const { code, stderr } = run(stdin);
    assert.equal(code, blocked ? 2 : 0);
    assert.equal(stderr.includes("FindWright available at"), blocked);
  });
}

test("a line with many cd commands is read in bounded time", () => {
  const line = [..."abcdefghij"].map((name) => `(cd packages/${name} && npm test)`).join("; ");
  const result = spawnSync(process.execPath, [HOOK], { input: shell(line), timeout: 10_000 });
  assert.equal(result.status, 0);
});
