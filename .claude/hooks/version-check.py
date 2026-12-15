r"""PreToolUse hook: check a release's version before it is tagged or proposed.

A release's size is easy to misjudge by hand: a new feature filed as a fix
ships as a patch. This hook reads every Bash and PowerShell command and, before
any of these runs, checks the version it names against the commits since the
last release with `.github/scripts/version_check.py`:

- `git tag <version>` (the version and an optional commit);
- `gh release create <version>`;
- `gh pr create` on a `release/<version>` branch, or with `--head` naming one.

The numbering comes from `advanced.versioning` in `.bindwright/project.json`:
`semver`, or `calver` with its `versionFormat`. With `none`, no saved answers
or no check script, every command runs, as it does in a GitHub Actions run, whose
checkout may be a pull request's. A tag that is not shaped like a version
of the scheme (`git tag backup`) is not a release, so it runs too.

A command whose text names a tag, a release or a PR is read the way the shell
reads it, by the shell parser in Bindwright's helper (`hooks/shell-words.mjs`),
so quoted text and here-documents are never taken for commands, and a git or gh
command behind a wrapper (`env`, `sudo`, `xargs`) is checked too. Options are
read as getopt reads them (`-am <message>`, `--head=<branch>`). `gh release
create` is measured at the version's tag when it exists, else at `--target`. A
version, commit or branch built at run time (`git tag $NEXT`, `--target=$BRANCH`) is out of
reach, so that release is not checked. A release in another repo is that repo's to check, read
in two shapes only, both on Bash. One is a `gh release` command of literal words, run by no
wrapper, whose only repo option is `-R` or `--repo`, ahead of every other option and followed
by a plain OWNER/REPO that no fetch or push URL of this repo's remotes names, each of them a
github.com URL that no `insteadOf` rewrites. A repo whose remotes hold only an old name, or one
`-R` names by an old name GitHub redirects, is read as another repo. In
the other, a command whose text is nothing but `git` commands joined by `&&` or
`;`, each with a `-C` naming a folder of another git repo, runs unread. Its words must be plain:
printable ASCII, unquoted characters from a short allow-list, and quoted text with no `"` or `\`
and nothing Bash expands, so no variable (`GIT_DIR=...` would point git back at this repo),
wrapper or loop can sit in it, and no word after the first may start another git or gh command
(`git -C <other> bisect run git tag ...`). That folder must be one literal absolute path with
no `.` or `..` part, with a drive on Windows; in Git Bash a drive path (`/c/...`) is read as its
drive. PowerShell keeps the check, since the words it hands a native program can split
differently from the ones it parsed. A `cd` is never read as a move, since the parser's flat
list cannot show a subshell, a pipeline or a function it sits in. Another worktree of this repo
is this repo, since it shares the tags; a submodule is a repo of its own. The parser is a
requirement, not an option: when it cannot read the command (no helper or Node, a command it
cannot parse, out of time), a command that may make a release is blocked with what to install.
The check refusing or failing to run blocks the command with the reason.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time

SEMVER_TAG = re.compile(r"v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?")
CALVER_TAG = re.compile(r"v?\d+(?:\.\d+)*")
# The first pass over a command's text: it may match commands that make no release, never
# miss one that does; only a match is read by the shell parser.
MAY_BE_RELEASE = [[re.compile(word, re.IGNORECASE) for word in words]
                  for words in ([r"\bgit\b", r"\btag\b"], [r"\bgh\b", r"\b(?:release|pr)\b", r"\b(?:create|new)\b"])]


def may_be_release(command):
    """Whether the words of one MAY_BE_RELEASE list appear in order anywhere in the command. The
    earliest match of each word is enough, so it runs in linear time, where one pattern joining
    them with `.*` takes time that grows with the cube of a long command's length."""
    for words in MAY_BE_RELEASE:
        at = 0
        for word in words:
            hit = word.search(command, at)
            if not hit:
                break
            at = hit.end()
        else:
            return True
    return False
GH_CREATE = ("create", "new")
# The rest of an option word built at run time, and the key `read_options` records when a run-time
# word may be any option at all.
RUN_TIME_VALUE = "\0"
UNKNOWN_OPTION = "-\0"
RELEASE_BRANCH = re.compile(r"release/(.+)")

# Options that take a value, so it is never the version.
GIT_GLOBAL_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path",
                    "--config-env", "--attr-source", "--super-prefix"}
GH_GROUP_VALUE = {"-R", "--repo"}
# A repo option's plain OWNER/REPO, and the OWNER/REPO of a whole remote URL in one of the three
# plain github.com forms (https, scp-like ssh, ssh://), so a path that only holds github.com is none.
REPO_NAME = re.compile(r"[\w.-]+/[\w.-]+", re.A)
REPO_OPTION = re.compile(r"--repo(=|$)|-[^-]*R")
GITHUB_REMOTE = re.compile(
    r"(?:https://(?:[^@/\s]+@)?github\.com/|git@github\.com:|ssh://git@github\.com/)"
    r"([\w.-]+/[\w.-]+?)(?:\.git)?/?", re.I | re.A)
# git's options that point git itself at another folder.
GIT_TREE_OPTIONS = ("--git-dir", "--work-tree")
TAG_VALUE = {"-m", "--message", "-F", "--file", "-u", "--local-user", "--cleanup",
             "--sort", "--format", "--contains", "--no-contains", "--merged", "--no-merged",
             "--points-at", "--trailer"}
# The modes that make no tag: git tag lists whenever it is given -n or a filter option.
TAG_NOT_CREATING = {"-d", "--delete", "-l", "--list", "-v", "--verify", "-n", "--contains",
                    "--no-contains", "--merged", "--no-merged", "--points-at"}
RELEASE_VALUE = {"-t", "--title", "-n", "--notes", "-F", "--notes-file", "--target", "-R",
                 "--repo", "--discussion-category", "--notes-start-tag"}
PR_VALUE = {"-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-R",
            "--repo", "-a", "--assignee", "-l", "--label", "-m", "--milestone", "-p",
            "--project", "-r", "--reviewer", "-T", "--template", "--recover", "-H", "--head"}
TEXT_TOOLS = {"echo", "printf", "write-output", "write-host", "awk", "gawk", "mawk", "grep", "egrep",
              "fgrep", "rg", "sed", "sort", "cut", "tr", "uniq", "head", "tail", "wc", "jq", "column",
              "paste", "join", "select-string", "sls", "findstr"}
# A word of a plain Bash command: unquoted characters from a short allow-list, and quoted text
# holding nothing Bash expands and no `"` or `\`, the two characters a Windows program's command
# line gives a meaning of their own when Git Bash passes the word on. Each alternative takes one
# character or one whole quoted run, so a text that is not plain fails in linear time.
PLAIN_WORD = r"""(?:[A-Za-z0-9_./:=+-]|'[^'"\\]*'|"[^"$`\\!]*")+"""
# The hook's entry in .claude/settings.json stops it at 30 s; every step shares what is left of
# this budget, so the hook gives its own reason before that.
HOOK_SECONDS = 27
STARTED = time.monotonic()
# The folder the command runs in, set by refusal(). Programs are found from it, never from the
# repo root the check reads later, which can be a repo at the home folder.
SESSION_FOLDER = "."
PARSE_SECONDS = 20
OUT_OF_TIME = (f"the version check did not finish within {HOOK_SECONDS} s. Run the command again "
               "once the computer is less busy.")
UNREAD = ("Blocked: this command may make a release, and the version check could not read it. "
          "The check reads commands with the shell parser in Bindwright's helper, which needs "
          "Node 18 or later on PATH outside this project's folders (a node the project ships is "
          "never run): install both with `/bindwright:setup`, or turn the check off with "
          "\"versioning\": \"none\" in .bindwright/project.json. With both installed, the parser "
          "could not read this command: run the release as a plain git tag, gh release create "
          "or gh pr create command of its own.")


def seconds_left():
    """What is left of the hook's time budget."""
    return max(0.0, STARTED + HOOK_SECONDS - time.monotonic())


def parser_script():
    """The helper's shell parser, or None when no copy is installed."""
    helper = os.path.join(os.path.expanduser("~"), ".bindwright", "helper")
    folders = [os.environ["BINDWRIGHT_HELPER"]] if os.environ.get("BINDWRIGHT_HELPER") else [
        os.path.join(helper, "node_modules", "bindwright"), os.path.join(helper, "python", "bindwright")]
    scripts = [os.path.join(folder, "hooks", "shell-words.mjs") for folder in folders]
    return next((script for script in scripts if os.path.isfile(script)), None)


def trusted_program(name):
    """The program as an absolute path from the trusted folders of the session folder, so a repo's
    own `git` or `node` never runs, or None when none of them holds one."""
    folders = trusted_folders(SESSION_FOLDER)
    found = folders and shutil.which(name, path=os.pathsep.join(folders))
    return found if found and os.path.isabs(found) else None


# Path helpers generated from tools/guard_paths.py in Bindwright's repo by
# tools/sync_guard_paths.py: edit them there, not here.


def real_path(path):
    return os.path.normcase(os.path.realpath(path))


def resolved(entry):
    """`entry` resolved, or None when it cannot be, as Windows reports for a share that refuses the
    sign-in; such a folder is never searched."""
    try:
        return real_path(entry)
    except OSError:
        return None


def is_within(folder, top):
    """Whether `folder` is `top` or below it; two paths on different drives never are."""
    try:
        return os.path.commonpath([folder, top]) == top
    except ValueError:
        return False


def repo_folder(start, follow_links=True):
    """The top folder of the outermost repo holding `start`, resolved, where a repo, or the one a
    submodule sits in, could ship its own programs. A repo at the home folder or above it holds
    the user's own installs and does not count, unless the home folder is unknown. Outside a
    repo it is `start` itself, or None when `start` is the home folder or above it. With
    `follow_links` false, the folders walked are the ones `start` was reached through. The walk
    keeps each folder's own spelling, so a folder Windows marks case-sensitive still finds its
    `.git`; only the folder given back is case-folded, for comparing."""
    home = os.path.expanduser("~")
    home = real_path(home) if os.path.isabs(home) else None
    folder = os.path.realpath(start) if follow_links else os.path.abspath(start)
    top, first = None, True
    while True:
        real = real_path(folder)
        counts = not (home and is_within(home, real))
        if counts and (first or os.path.exists(os.path.join(folder, ".git"))):
            top = real
        parent, first = os.path.dirname(folder), False
        if parent == folder:
            return top
        folder = parent


def trusted_folders(session):
    """The absolute PATH folders a repo cannot have shipped a program in, or None when the folders
    cannot be read, as when the current folder was deleted. A PATH folder that is relative (a `.`),
    is the session folder or the current folder, or sits in a folder repo_folder gives for the
    session folder, as reached or with its links followed, is skipped, and Windows's search of the
    current folder first is switched off.
    Every program a guard runs is found here, always from the session folder, never from a repo
    root found later, so every guard trusts the same folders."""
    os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"
    try:
        here = {real_path(place) for place in (session, os.getcwd())}
        repos = {repo_folder(session), repo_folder(session, follow_links=False)} - {None}
    except OSError:
        return None
    folders = {entry: resolved(entry) for entry in os.environ.get("PATH", "").split(os.pathsep)
               if os.path.isabs(entry)}
    return [entry for entry, real in folders.items()
            if real and real not in here and not any(is_within(real, repo) for repo in repos)]


# End of the generated path helpers.


def shell_commands(command, shell):
    """Each simple command's words as the shell reads them, or None when the parser cannot run
    or read the command. A word built at run time is a RunTime."""
    node, script = trusted_program("node"), parser_script()
    if not node or not script:
        return None
    try:
        # Bytes, not text: a text pipe on Windows would turn each LF into CR LF.
        out = subprocess.run([node, script, shell], input=command.encode("utf-8"),
                             capture_output=True, timeout=min(PARSE_SECONDS, seconds_left()))
        data = json.loads(out.stdout.decode("utf-8")) if out.returncode == 0 else None
    except (OSError, subprocess.SubprocessError, ValueError):
        data = None
    if not isinstance(data, dict) or not isinstance(data.get("commands"), list) or data.get("error"):
        return None
    commands = data["commands"]
    # One entry of another shape makes the whole reply unread, never a command skipped.
    if not all(isinstance(words, list) and all(map(is_word, words)) for words in commands):
        return None
    return [[word if isinstance(word, str) else RunTime(word.get("prefix")) for word in words]
            for words in commands]


def is_word(word):
    """Whether the parser's word is text, or its marker for a word built at run time."""
    return isinstance(word, str) or isinstance(word, dict) and isinstance(word.get("dynamic"), str)


class RunTime:
    """A word the shell builds at run time, with the literal text before its first expansion
    (`--notes=` of `--notes="$NOTES"`, `dist/` of `dist/*.zip`)."""

    def __init__(self, prefix):
        self.prefix = prefix if isinstance(prefix, str) else ""


def long_name(name, names):
    """The long option a unique prefix stands for (`--mes` for `--message`), else the name."""
    matches = [option for option in names if option.startswith("--") and option.startswith(name)]
    return matches[0] if len(name) > 2 and name not in names and len(matches) == 1 else name


def read_options(args, takes_value):
    """(positionals, {option: value}) as getopt reads them: `-abc` is three options, a short
    option that takes a value takes the rest of its word or the next one, `--name=value`
    or `--name value` for a long one, and `--` ends the options."""
    found, options, index = [], {}, 0
    while index < len(args):
        word, index = args[index], index + 1
        if word == "--":
            found += [None if isinstance(rest, RunTime) else rest for rest in args[index:]]
            break
        if isinstance(word, RunTime):
            word = run_time_word(word.prefix, takes_value)
            if word is None:
                found.append(None)
                continue
            if word == UNKNOWN_OPTION:
                options[UNKNOWN_OPTION] = None
                continue
        if not word.startswith("-") or word == "-":
            found.append(word)
        elif word.startswith("--"):
            name, has_value, value = word.partition("=")
            name = long_name(name, takes_value)
            if not has_value and name in takes_value and index < len(args):
                value, index = args[index], index + 1
            options[name] = value
        else:
            for at in range(1, len(word)):
                name = "-" + word[at]
                if name not in takes_value:
                    options[name] = ""
                    continue
                value = word[at + 1:]
                if not value and index < len(args):
                    value, index = args[index], index + 1
                options[name] = value
                break
    return found, {name: None if is_run_time(value) else value for name, value in options.items()}


def is_run_time(value):
    """Whether an option's value is built at run time: a whole word, or the rest of one."""
    return isinstance(value, RunTime) or isinstance(value, str) and RUN_TIME_VALUE in value


def run_time_word(prefix, takes_value):
    """How `read_options` reads a word built at run time, from its literal start: None for a
    positional (`dist/*.zip`), the start plus RUN_TIME_VALUE for an option whose value is built
    at run time (`--notes=$NOTES`, `-m"$MSG"`), or UNKNOWN_OPTION when the start cannot name its
    option (`$FLAG`, `-$F`, `--ta$X`), so any option may have been given."""
    if prefix and not prefix.startswith("-"):
        return None
    if prefix.startswith("--"):
        named = "=" in prefix and prefix.partition("=")[0] != "--"
        return prefix + RUN_TIME_VALUE if named else UNKNOWN_OPTION
    if any("-" + char in takes_value for char in prefix[1:]):
        return prefix + RUN_TIME_VALUE
    return UNKNOWN_OPTION


def program(words):
    """The command's program name, without a Windows extension, or "" when unknown."""
    if not words or not isinstance(words[0], str):
        return ""
    name = os.path.basename(words[0].replace("\\", "/")).lower()
    return re.sub(r"\.(exe|cmd|bat|com)$", "", name)


def runs_in(words):
    """The command, and each git or gh command a wrapper in it may run (`env A=1 git tag`,
    `sudo gh release create`); a tool that only reads or prints text runs none."""
    if program(words) in TEXT_TOOLS:
        return [words]
    return [words] + [words[i:] for i in range(1, len(words)) if program(words[i:]) in ("git", "gh")]


def git_subcommand(words):
    """The words after `git` and its global options, or None when this is not git."""
    if program(words) != "git":
        return None
    rest = words[1:]
    while rest and isinstance(rest[0], str) and rest[0].startswith("-"):
        rest = rest[2:] if rest[0] in GIT_GLOBAL_VALUE else rest[1:]
    return rest


def git_folder(words):
    """The folder `git -C` points git at: "" when none, None when it cannot be read."""
    if program(words) != "git":
        return ""
    target, index = "", 1
    while index < len(words) and isinstance(words[index], str) and words[index].startswith("-"):
        word = words[index]
        if word.partition("=")[0] in GIT_TREE_OPTIONS or word == "-C" and target:
            return None
        if word == "-C":
            value = words[index + 1] if index + 1 < len(words) else None
            if not isinstance(value, str):
                return None
            target = value
        index += 2 if word in GIT_GLOBAL_VALUE else 1
    return target


def release_from_git(words):
    """(version, ref) when the words create a git tag, else None."""
    rest = git_subcommand(words)
    if not rest or rest[0] != "tag":
        return None
    found, options = read_options(rest[1:], TAG_VALUE)
    named = {long_name(option, TAG_NOT_CREATING) for option in options}
    if not found or UNKNOWN_OPTION in options or TAG_NOT_CREATING & named:
        return None
    return found[0], (found[1] if len(found) > 1 else "HEAD")


class OutOfTime(Exception):
    """The hook's time budget ran out before the release could be checked."""


def git_output(project, *args):
    """What git prints, or "" when it fails. Running out of time is not an answer: it raises."""
    git = trusted_program("git")
    if not git:
        return ""
    try:
        out = subprocess.run([git, *args], cwd=project, capture_output=True, text=True,
                             encoding="utf-8", errors="replace", timeout=seconds_left())
    except subprocess.TimeoutExpired:
        raise OutOfTime() from None
    except (OSError, subprocess.SubprocessError):
        return ""
    return out.stdout.strip() if out.returncode == 0 else ""


def branch_ref(project, branch):
    """The branch as a ref git can read here: local, then on origin, else the current commit."""
    for ref in (branch, "origin/" + branch):
        if git_output(project, "rev-parse", "--verify", "--quiet", ref + "^{commit}"):
            return ref
    return "HEAD"


def release_ref(project, version, options):
    """The commit `gh release create` releases: the version's tag when it exists, else the
    `--target` branch or commit, else the current one; None when the target is built at run time."""
    tag = "refs/tags/" + version
    if git_output(project, "rev-parse", "--verify", "--quiet", tag + "^{commit}"):
        return tag
    if "--target" not in options:
        return "HEAD"
    target = options["--target"]
    return branch_ref(project, target) if target else None


def past_gh_options(words, index):
    """The index of the first word from `index` on that is not a gh option or its value."""
    while index < len(words) and isinstance(words[index], str) and words[index].startswith("-"):
        index += 2 if words[index] in GH_GROUP_VALUE else 1
    return index


def gh_action(words):
    """(group, action, the action's arguments) of a gh command, skipping the repo option before
    the group or the action (`gh -R owner/repo release create`); None when this is not gh."""
    if program(words) != "gh":
        return None
    group = past_gh_options(words, 1)
    action = past_gh_options(words, group + 1)
    if action >= len(words):
        return None
    return words[group], words[action], words[action + 1:]


def remote_repos(project):
    """The OWNER/REPO, in lower case, of each fetch and push URL the project's remotes name, or
    none when any of them is not a plain github.com URL or git rewrites URLs (`insteadOf`): a
    mirror's path, or a value git reads as another URL, is no GitHub name."""
    pattern = r"^(remote\..*\.(push)?url|url\..*\.(push)?insteadof)$"
    # Each record is `key\nvalue\0`, so a value holding a space or a newline is read whole.
    records = git_output(project, "config", "-z", "--get-regexp", pattern).split("\0")
    pairs = [record.partition("\n") for record in records if record]
    found = [GITHUB_REMOTE.fullmatch(value) if key.startswith("remote.") else None
             for key, _, value in pairs]
    return {match.group(1).lower() for match in found} if all(found) else set()


def named_repo(words):
    """The repo a plain `gh release` command names, or None. Read in one shape only: every word
    literal, and exactly one word anywhere that may name a repo (`-R`, `--repo`, `--repo=...`, a
    short bundle holding R), which is `-R` or `--repo` ahead of every other option, so none can
    take it as its value, and followed by a plain OWNER/REPO."""
    parts = gh_action(words)
    if not parts or parts[0] != "release" or not all(isinstance(word, str) for word in words):
        return None
    at = [index for index, word in enumerate(words) if REPO_OPTION.match(word)]
    if len(at) != 1 or words[at[0]] not in GH_GROUP_VALUE or at[0] + 1 >= len(words):
        return None
    if any(word.startswith("-") for word in words[1:at[0]]):
        return None
    value = words[at[0] + 1]
    return value if REPO_NAME.fullmatch(value) and not value.lower().endswith(".git") else None


def names_another_repo(words, project):
    """Whether a plain gh command names a repo no remote of the project points at. A project
    with no remote proves nothing, so its release stays this repo's."""
    value = named_repo(words)
    mine = remote_repos(project) if value else set()
    return bool(mine) and value.lower() not in mine


def release_from_gh(words, project):
    """(version, ref) when the words create a release or a release branch's PR, else None."""
    parts = gh_action(words)
    if not parts:
        return None
    group, action, args = parts
    if group == "release" and action in GH_CREATE:
        found, options = read_options(args, RELEASE_VALUE)
        if not found or found[0] is None or UNKNOWN_OPTION in options:
            return None
        return found[0], release_ref(project, found[0], options)
    if group == "pr" and action in GH_CREATE:
        _, options = read_options(args, PR_VALUE)
        if UNKNOWN_OPTION in options:
            return None
        named = "--head" if "--head" in options else "-H"
        head = options.get(named)
        if named in options and head is None:
            return None
        branch = head.split(":")[-1] if head else git_output(project, "branch", "--show-current")
        match = RELEASE_BRANCH.fullmatch(branch)
        if not match:
            return None
        return match.group(1), (branch_ref(project, branch) if head else "HEAD")
    return None


def load_scheme(project):
    """(scheme, format) from the saved answers, or None when nothing is checked."""
    try:
        with open(os.path.join(project, ".bindwright", "project.json"), encoding="utf-8") as handle:
            advanced = json.load(handle).get("advanced")
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(advanced, dict) or advanced.get("versioning") not in ("semver", "calver"):
        return None
    fmt = advanced.get("versionFormat")
    if advanced["versioning"] == "calver" and not isinstance(fmt, str):
        return None
    return advanced["versioning"], fmt


def check_script(project):
    """The repo's version check script, which setup writes beside this hook."""
    return os.path.join(project, ".github", "scripts", "version_check.py")


def check_release(project, scheme, fmt, version, ref):
    """The reasons the release is refused, or None when it may go ahead. The script gets a PATH of
    only the folders trusted from the session folder, so the repo root it runs in cannot widen them."""
    argv = [sys.executable, "-I", check_script(project), version, "--scheme", scheme, "--ref", ref]
    if scheme == "calver" and fmt:
        argv += ["--format", fmt]
    env = dict(os.environ, PATH=os.pathsep.join(trusted_folders(SESSION_FOLDER) or []))
    try:
        out = subprocess.run(argv, cwd=project, env=env, capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=seconds_left())
    except subprocess.TimeoutExpired:
        return OUT_OF_TIME
    except (OSError, subprocess.SubprocessError) as error:
        return f"the version check could not run: {error}"
    if out.returncode == 0:
        return None
    if out.returncode == 2 and out.stdout.strip():
        return out.stdout.strip()
    return f"the version check could not run: {(out.stderr or out.stdout).strip()}"


def refusal(command, shell, project):
    """Why the command's release is blocked, or None. A command that cannot make a release
    returns before anything that can fail; past that, a failure blocks with its reason."""
    global SESSION_FOLDER
    if not may_be_release(command):
        return None
    SESSION_FOLDER = project
    try:
        return read_and_check(command, shell, project)
    except OutOfTime:
        return f"Blocked: this command may make a release, and {OUT_OF_TIME}"


def literal_folder(target):
    """The folder an absolute path names as Bash reads it, or None. Not placed: a relative
    path, a `.` or `..` part (Bash reads those against its logical path, git against the disk),
    on Windows a path without a drive, and in Git Bash a path from `/` that is no drive."""
    if os.name == "nt" and target.startswith("/"):
        match = re.fullmatch(r"/([A-Za-z])(/.*)?", target)
        if not match:
            return None
        target = f"{match.group(1)}:{match.group(2) or '/'}"
    parts = re.split(r"[\\/]", target)
    has_drive = os.name != "nt" or bool(os.path.splitdrive(target)[0])
    is_plain = os.path.isabs(target) and has_drive and "." not in parts and ".." not in parts
    return target if is_plain else None


def same_folder(first, second):
    """Whether two existing folders are one, by path or by the file system's own identity, as for
    another letter case on a disk that ignores case; two that cannot be compared count as one."""
    try:
        return first == second or os.path.samefile(first, second)
    except OSError:
        return True


def shared_git_dir(folder):
    """The git folder every worktree of the repo holding `folder` shares, resolved, or None."""
    found = git_output(folder, "rev-parse", "--git-common-dir") if os.path.isdir(folder) else ""
    return real_path(os.path.join(folder, found)) if found else None


def other_repo(folder, top):
    """Whether git places `folder` in a repo other than the one at `top`: its worktrees count as
    the same repo, since they share its tags; a submodule is a repo of its own."""
    theirs = shared_git_dir(folder)
    mine = theirs and shared_git_dir(top)
    return bool(mine) and not same_folder(theirs, mine)


def leads_away(target, top):
    """Whether `target`, a word the command names, is a literal folder of a repo other than `top`."""
    folder = isinstance(target, str) and literal_folder(target)
    return bool(folder) and other_repo(folder, top)


def is_plain_git_text(command):
    """Whether the Bash command's text is nothing but `git` commands of plain words joined by
    `&&` or `;`, so no variable, expansion, loop, wrapper or other structure can sit in it, in
    printable ASCII. A quoted `;` leaves a part that is not plain, which keeps the check."""
    if not re.fullmatch(r"[\t\x20-\x7e]+", command):
        return False
    part = re.compile(rf"[ \t]*git(?:[ \t]+{PLAIN_WORD})+[ \t]*")
    return all(part.fullmatch(piece) for piece in re.split(r"&&|;", command))


def in_other_repo(command, commands, top, shell):
    """Whether the whole command runs in repos other than the one at `top`: a Bash command whose
    text is plain `git` commands alone, each one's `-C` names a literal folder of another repo,
    and none runs a further git or gh command (`bisect run`, `submodule foreach`), which may come
    back here. Anything else in it, such as a `GIT_DIR` set on the way, could point git back at
    this repo. PowerShell is never read this way: the words it hands a native program can split
    differently from the ones it parsed (an embedded `"`, a trailing `\\`, `-a.b`, an empty
    word). A `cd` is not read as a move, since the flat list the parser gives cannot show a
    subshell, a pipeline or a function it sits in."""
    return shell == "bash" and is_plain_git_text(command) and bool(commands) and all(
        words[:1] == ["git"] and runs_in(words) == [words]
        and leads_away(git_folder(words), top) for words in commands)


def read_and_check(command, shell, folder):
    """The block message for a command that may make a release, or None; raises OutOfTime."""
    project = git_output(folder, "rev-parse", "--show-toplevel") or folder
    scheme_and_format = load_scheme(project)
    if not scheme_and_format or not os.path.isfile(check_script(project)):
        return None
    scheme, fmt = scheme_and_format
    commands = shell_commands(command, shell)
    if commands is None:
        return UNREAD
    if in_other_repo(command, commands, project, shell):
        return None
    return first_refusal(commands, project, scheme, fmt, shell)


def first_refusal(commands, project, scheme, fmt, shell):
    """The block message for the first release in the commands the check refuses, or None."""
    shape = SEMVER_TAG if scheme == "semver" else CALVER_TAG
    for whole, words in ((whole, run) for whole in commands for run in runs_in(whole)):
        release = release_from_git(words) or release_from_gh(words, project)
        if not release or None in release or not shape.fullmatch(release[0]):
            continue
        # A wrapper (`xargs`) can add words gh reads, a repo option among them.
        if shell == "bash" and words is whole and names_another_repo(words, project):
            continue
        reasons = check_release(project, scheme, fmt, *release)
        if reasons:
            return (f"Blocked release {release[0]}: its version does not fit the commits since "
                    f"the last release.\n{reasons}\nPick the version the commits need, or fix "
                    "the changelog, then run the command again.")
    return None


def main():
    # In GitHub Actions the checkout may be a pull request's, whose check script is untrusted,
    # and no release is made through the assistant there.
    if os.environ.get("GITHUB_ACTIONS") == "true":
        return 0
    try:
        data = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
    except ValueError:
        return 0
    if not isinstance(data, dict) or data.get("tool_name") not in ("Bash", "PowerShell"):
        return 0
    tool_input = data.get("tool_input")
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    if not isinstance(command, str):
        return 0
    # The folder the command runs in; refusal reads the repo it belongs to.
    places = (data.get("cwd"), os.environ.get("CLAUDE_PROJECT_DIR"))
    project = next((place for place in places if isinstance(place, str) and place), os.getcwd())
    shell = "powershell" if data.get("tool_name") == "PowerShell" else "bash"
    reason = refusal(command, shell, project)
    if not reason:
        return 0
    print(reason, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
