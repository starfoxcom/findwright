# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.13.0] - 2026-12-25

### Added

- **For maintainers: a check that names every version tag nobody published.** `node tools/release_check.mjs` lists the version tags on GitHub that are newer than the newest published release, so a release that stopped halfway is noticed. It lives in the repo only and changes nothing in the installed plugin ([#387](https://github.com/starfoxcom/findwright/issues/387)).

### Fixed

- **The estimated saving now has prices for Claude Opus 5.6 and Claude Sonnet 5.6.** Searches run on either model were left out, so a session on them closed with a saving of $0 and the model named as unpriced. Both now count at Anthropic's published prices ([#391](https://github.com/starfoxcom/findwright/issues/391)).
- **The estimated saving now counts searches made from inside a script.** Claude Code records a tool call made from a script under a placeholder model with no price, so these searches added $0 to the estimate and the close named `<synthetic>` as a model it could not price. Each one now counts under the model and effort of the response that ran the script, and the script's own calls no longer count as turns between a search and the file it found ([#386](https://github.com/starfoxcom/findwright/issues/386)).

## [2.12.3] - 2026-12-25

### Fixed

- **Searches made from inside a script now count by what they found.** Claude Code can run tools from a script, and it records their answers in another place of the session's transcript. The hit rate read those answers as empty, so every such search counted as a miss, a session that searched this way closed at or near 0%, and `assess` could suggest config changes nobody needed. A regex search made this way is now also left out when the file opened next holds none of its text, as any other regex search is. Figures already recorded in `.findwright/hits.jsonl` keep their old values ([#384](https://github.com/starfoxcom/findwright/issues/384)).

## [2.12.2] - 2026-12-19

### Fixed

- **`assess` no longer suggests an answer limit the config cannot hold.** When the wanted file was found but listed past the end of the answer, `assess` used to suggest a `limit` change, which `.findwright/config.json` drops without a word, so the same advice came back every time. It now suggests passing a larger `limit` on `find` calls that ask that broadly, or wording the query with names the file holds, and gives the rank that would have covered most of those misses instead of capping it at 30.
- **The estimated saving of helper sessions no longer reads $0 because of a few cheap misses.** A model and effort now needs at least 10 missed searches of its own before its own miss cost is trusted; with fewer, it borrows the cost measured across all sessions, and the `hits` report marks it `measured: false`. Helper sessions rarely miss, so two or three misses that happened to cost less than the hits used to zero out every helper hit.
- **Opening a file the index can never hold no longer counts as a missed search.** A search followed by a read of a git-ignored note, a file `.gitattributes` marks generated, or a file the config excludes is now left out of the hit rate, unless an `include` takes that file into the index. `assess` leaves such misses out too, so it no longer suggests indexing a whole folder because a session opened its hand-off file.

## [2.12.1] - 2026-12-16

### Fixed

- **A project's own description for the usage counts no longer passes through a shell.** Setup now writes the words you give when no listed kind fits to a file and saves them with `findwright counts project <kind> --label-file <path>`, so backticks, `$` and quotes in them are kept as written instead of being run or rewritten by the shell. A file that is not UTF-8 text is refused instead of being saved with broken letters. The one-argument form, `counts project <kind> "<label>"`, still works, but a label given as several loose words, or any other argument a `counts` command does not take, now stops with the usage line instead of being dropped ([#313](https://github.com/starfoxcom/findwright/issues/313)).

## [2.12.0] - 2026-12-16

### Added

- **The usage counts offer five more project kinds, and picking "other" leads to a closer one.** Besides game, business app, developer tool, mobile app and website, a project can now be a mod or add-on, a desktop app, a data or ML project, an embedded project or a research project. When you pick other, setup reads the project and suggests the two or three kinds that fit it best, each with its reason. When none fits, you describe the project in a few words and setup suggests the closest kind. Your words stay in `counts.json` on your computer and are never sent, since the public page shows projects by kind alone. `findwright counts project <kind> [label]` saves both ([#305](https://github.com/starfoxcom/findwright/issues/305)).

## [2.11.0] - 2026-12-15

### Changed

- **Searches in a session answer faster on Windows, since the server no longer checks every file before each one.** The server now watches the repo for changes and, before a search, re-reads just the indexed files that changed, instead of asking git for the whole file list and checking each file. On a project of 2,767 files a search with nothing changed goes from about 110 ms to 45 to 52 ms, and one right after an edit from about 160 ms to 95 ms. Every change saved before a search is still in its answer. A file that another program is still writing and has not closed can take until the next full check to show up, since Windows reports such a write only once it reaches the disk. Whenever a change could alter which files the index holds, or the watcher cannot vouch for what it saw, the server checks every file as before: when a file or folder is created, deleted or renamed, at the first search, after a change to `.gitignore`, `.gitattributes` or the config, after more than 256 changes at once, and at least every 5 minutes. On Linux and macOS it always checks every file: watching a whole repo on Linux runs into the system's limit on watched folders, and on macOS Node drops some change events without reporting them ([#296](https://github.com/starfoxcom/findwright/issues/296)).

### Fixed

- **On Windows, a file opened by its Git Bash path (`/p/Repos/x/a.js`) now counts as opened in the repo.** Claude Code's file tools take such a path, but the hit rate read it as a folder on the current drive, outside the repo, so it dropped the open and every search before it went unscored ([#300](https://github.com/starfoxcom/findwright/issues/300)).
- **The hit rate counts the searches of the helper sessions a session starts.** The rate recorded at a session's close, and the usage counts it sends, came from the main session's own searches alone, so a session that left its searching to helpers recorded a rate from a few lookups, or none. Each helper's searches are now scored on its own transcript and counted with the session that started it, the way the saving estimate already read them. On this computer, helper sessions since 2026-12-01 ran 129 searches, 21 of them scored ([#299](https://github.com/starfoxcom/findwright/issues/299)).

## [2.10.0] - 2026-12-15

### Changed

- **Updating FindWright no longer rebuilds every project's index.** The index used to record the release that built it, so each new release, patches included, sent every file through indexing again on the first search after the update: 75 s on a project of 2,767 files. It now records an index format that changes only when indexing itself does, so a release that leaves indexing alone keeps every index as it is, and sessions still running an older release keep searching it. This release changes how the index is stamped, so each project rebuilds once more on its first search after updating ([#293](https://github.com/starfoxcom/findwright/issues/293)).
- **The hit rate counts a regex search as a miss only when the file opened next really held the searched text.** A complete regex answer that left that file out used to count as a miss unless the session had read the whole file right after, so a partial read or an edit of a file that never held the text read as a failed search. The score now checks the file as the session found it, and leaves the lookup out when none of it matches. That file is the session's read of the whole file, or else the file as the index reads it when nothing can have changed it since the open: the session did not change it, and it was last written at least 2 s before the open. A file that holds the text the answer left out still counts as a miss, and so does one the score cannot be sure of: one the session changed or something wrote after the open, or a symlink, which it never follows. Together with the fix below, one project's 14 newest sessions go from 74% (49 of 66 lookups) to 90% (56 of 62) ([#291](https://github.com/starfoxcom/findwright/issues/291)).

### Fixed

- **The hit rate no longer counts a search as a miss because Claude Code blanked its answer in a later copy of the request.** Newer Claude Code transcripts repeat earlier requests with old tool results replaced by `[Result not shown]`, and the score read that placeholder instead of the answer the session got. Hit rates recorded since those copies appeared, about 2026-12-09, read low: on one project the same 99 lookups go from 80% to 89% ([#289](https://github.com/starfoxcom/findwright/issues/289)).

## [2.9.2] - 2026-12-15

### Fixed
- The search server no longer dies on Node 26 when a search ignores case or uses a pattern the linear regex engine cannot run (back-references, lookarounds, counts above 16). FindWright switched that engine on after Node had started, and on Node 26.13.1 on macOS that made the next such search abort the whole server, so Claude Code showed FindWright as failed for the rest of the session. The server and the CLI now start with the engine's flag on Node's command line: run the way setup registers them, they start themselves again with it, so nothing about the registration changes. `findwright hits` at session close runs the same way ([#284](https://github.com/starfoxcom/findwright/issues/284)).

## [2.9.1] - 2026-12-15

### Fixed
- `findwright home status` now finds FindWright's own search hook when the home folder is reached through a link, such as a profile folder that is a junction or symlink to another drive. It used to report `"hook": false` and list `findwright-first.mjs` under `others`, since settings hold the path through the link while the helper runs from the real path. Installing and removing the hook match the same way, so `install-hook` no longer adds a second entry on such a computer and `remove-hook` takes the existing one out. A hook command that names another copy of the script still counts as someone else's ([#258](https://github.com/starfoxcom/findwright/issues/258)).

## [2.9.0] - 2026-12-15

### Changed
- The search hook blocks only real code research: a grep or rg that walks an indexed repo's folders or names one of its code files, `git grep`, and the Grep and Glob tools there. A grep that reads another command's output now goes through whatever printed it (a diff, a build log, `sed -n` of a file), and so does a grep of a named file that holds no code (Markdown, JSON, YAML, logs, binaries, extension-less data files such as `VERSION`). A command the hook cannot follow word by word no longer counts as one big search judged by the working folder: each command in it is judged on its own, globs that match files expand, and the commands inside `$(...)`, backticks and a here-document given to a shell are judged too. Where a search reads stays unknown whenever the text does not show it (a variable, a glob that matches nothing, a `cd` the hook cannot follow), and then the search is judged by the working folder as before. A file counts as holding no code by its name alone only when the name is spelled out or comes through one variable named inside double quotes (`"$F"`, not `"$@"` or an array), since a glob, a brace, an unquoted value or a list of values may stand for a folder or for several words. Three checks look at which words the whole line holds, never at where they sit. Every search on the line is judged from each folder a `cd` anywhere on it can reach. When a `cd` anywhere on the line goes where the hook cannot place it, in a loop, a function or a string a shell runs included, every search on the line that reads files is judged by the working folder, relative paths and globs included. A quoted text that names a search is judged by the working folder on a line that starts a search or where a shell reads its commands from its input (`echo ... | bash`, `bash <<< ...`), whatever program the text is given to. A shell, `eval` or a program that runs command lines counts wherever it sits in a command, so a `-c` string, a here-document or input it reads is judged whatever program starts it (`flock`, `setsid`). A line whose `cd`s reach more than 32 folders is judged by the working folder too. Whatever the hook cannot tell only adds the working folder beside the folders and paths the line already names, never in their place, and a file fed with `<` to the command before a pipe counts as read. A `cd` never takes the working folder away, so a search right after a `cd` out of an indexed repo is now blocked too. Replayed over 621 blocked calls from real sessions, the blocks fall from 499 to 115 ([#274](https://github.com/starfoxcom/findwright/issues/274)).

## [2.8.0] - 2026-12-07

### Changed
- FindWright's helper now installs only when you run `/findwright:setup` or `/findwright:update`. When the plugin updated, the search server used to download the helper the new plugin pins at session start and install it without asking. Now it only reports: a session that starts with the helper behind the plugin says so once a day and names `/findwright:update`, which installs the release. The install itself is unchanged, pinned by version and checked against its SHA-256, and every setup or update run now runs the meaning model step and reports it, also when the helper is current, so a model download cut short finishes at the next run. The plugin directory accepts no plugin that downloads and swaps in code after its review, so this keeps FindWright listable ([#246](https://github.com/starfoxcom/findwright/issues/246)).

### Fixed
- Searches no longer fail with `fts5: missing row ... from content table`, and an index damaged that way repairs itself. SQLite's FTS5 secure-delete mode, which FindWright turned on so a deleted file's words left the index at once, damages the full-text index after many small refreshes. It is now off: the stored text a delete frees is still zeroed at once, and the index entries of deleted text are purged by the first refresh at least 10 minutes after the last purge. Each new FindWright version checks the index once and rebuilds a damaged one, and a search that meets the damage rebuilds the index and answers ([#248](https://github.com/starfoxcom/findwright/issues/248)).

## [2.7.0] - 2026-12-03

### Added
- A search can look in another of your repos. Add the folder that holds them once with `findwright repos add <folder>`, then pass a repo's folder name as `repo` to `find`, `search`, `symbols` or `outline`. The catalog lists the added folder when it is a repo itself and the repos directly inside it that use FindWright, and only folders you add are searched. Each repo keeps its own index, which the search brings up to date first, and the answer's first line names the repo's folder, since its paths are relative to it. The hit rate scores the file a session opens in that repo after such a search, so a lookup in a sibling repo no longer goes unscored, while `assess` and the notice to run `/findwright:fit` count only the lookups in this repo, since its settings cannot change the others ([#153](https://github.com/starfoxcom/findwright/issues/153)).

## [2.6.0] - 2026-12-03

### Added
- A `search` pattern also matches file paths, the way a bare term does in GitHub code search, so searching for a file's name finds the file. Before, `hamlet-water` matched only the build script that mentions `hamlet-water.js`, not `web/src/hamlet-water.js` itself. Files whose path a pattern matches come first in the answer, and one whose path alone matches is listed with the note "(the path matches; no line does)" and counts as one hit toward the limit. Globs still decide which files are searched, and with `all` a pattern may match in a line or in the path ([#220](https://github.com/starfoxcom/findwright/issues/220)).

### Fixed
- The search hook reads `$HOME` and `${HOME}` as the home folder, the way it already read a leading `~`, so a grep of a file outside the repo named that way, such as `grep version "$HOME/.bindwright/helper/package.json"`, passes like any other outside path instead of needing a bypass marker. A path through `$HOME` into the indexed repo is still sent to FindWright, and other variables, `$HOMEDIR` among them, still make the command unreadable ([#217](https://github.com/starfoxcom/findwright/issues/217)).
- The hit rate no longer counts a regex `search` as a miss when the search was not looking for the file opened next, judged only by what the session saw at the time. A run of regex searches whose answers listed every match and left that file out scores nothing when each of its searches either had globs that left the file out, so the session chose to look elsewhere, or no pattern matching the file's path or any line of the whole file as the session's Read showed it right after, so the file holds none of the text. A read of only part of the file, a file too long for one Read, a first open that is an edit, an answer cut short, stopped by the time limit, failed, missing or in any shape other than a full answer, and any run with a `find` in it are scored as before, and every hit still counts. Since the file's own text decides, a file the index does not hold, or holds with a secret masked, stays scored when it holds the text, and `assess` still reports it as not indexed. Most of the misses dropped were checks for text that was absent, such as a version number or a `{{` placeholder, followed by opening a file for some other reason. Across 124 lookups in eight projects, 18 of the 37 misses were of that kind, so the figure reads 82% (87 of 106) where it read 70%. Each pattern runs the way `search` runs it, under a time limit, so a slow pattern cannot stall the close. `assess` now gives a regex miss its own cause, `regex`, instead of re-running it through `find` and suggesting a larger answer limit that changes no regex answer ([#220](https://github.com/starfoxcom/findwright/issues/220)).

## [2.5.1] - 2026-12-02

### Fixed
- The hit rate scores a search only by the first time the session opens an existing file in the repo after it. A file the session already had open, which it often edits after a search for something else, and a file it writes new, which no search can name before it exists, now count as neither a hit nor a miss, and the search is scored by the next first open instead. Searches run back to back, each within eight tool calls of the one before, count as one lookup, a hit when any of them named the file opened. Across 262 searches in seven projects, 80 of the 120 misses and many of the hits were re-opens or new files. The same rule feeds `assess`, the start-up notice to run `/findwright:fit` and the anonymous usage counts, so scored fairly the figure reads 68% (90 of 132 lookups) where it read 54% ([#218](https://github.com/starfoxcom/findwright/issues/218)).

## [2.5.0] - 2026-12-02

### Added
- The index leaves out files that the repo's `.gitattributes` marks `linguist-generated`, the mark GitHub uses to collapse machine-written files in diffs, so a large generated copy such as Bindwright's `.bindwright/pristine.json` no longer matches a search ahead of the real file, and `coverage` stops listing it. A file marked `-linguist-generated` stays in, and an `include` glob that names a marked file takes it back in. A repo with no `.gitattributes` file costs nothing extra, and the answer is reused until the file list or a `.gitattributes` file changes ([#148](https://github.com/starfoxcom/findwright/issues/148)).

### Fixed
- The search hook lets more Bash output filters through without a bypass marker: after a program asked only for `--version` or `--help` (`git --version | grep -i git`), after `git commit` with its usual options, after `claude plugin test`, after a script whose path starts with a double-quoted variable (`python "$H/engine/home.py" list-hooks | grep -i findwright`), and when a double-quoted pattern holds a `$` that starts no expansion (`git branch -a | grep -cE "feature$|main"`). The refusal message now says the bypass marker also works in a Monitor command ([#186](https://github.com/starfoxcom/findwright/issues/186), [#193](https://github.com/starfoxcom/findwright/issues/193), [#199](https://github.com/starfoxcom/findwright/issues/199), [#201](https://github.com/starfoxcom/findwright/issues/201)).
- The search hook checks the options of `npm test`, `npm ls`, `npm outdated`, `pytest`, `cargo test`, `go test` and `dotnet test` before it treats their output as safe to filter. Before, any option passed, so `npm test --node-options=--require=./a.cjs | grep foo`, which preloads a module that can print a tracked file, counted as an output filter; such a command is a search again ([#160](https://github.com/starfoxcom/findwright/issues/160)).
- The search hook judges a Bash search by the paths it reads, so a search of files outside the indexed repo passes from inside it, such as `grep '"version"' ~/.bindwright/helper/node_modules/bindwright/package.json`, `cat <that file> | grep version` or `cd "<plugin cache>" && grep -n version plugin.json`. A `cd` counts only for what `&&` joins to it, since one before `;` can fail and leave the search in the repo. A search passes only when the hook can name every place the search reads and none of them overlaps the indexed project, the rule the Grep and Glob tools follow; any other shape keeps the working-folder rule. A search run from outside the repo whose path points into it is now sent to FindWright, as a Grep call with such a path already was ([#145](https://github.com/starfoxcom/findwright/issues/145), [#173](https://github.com/starfoxcom/findwright/issues/173)).

## [2.4.3] - 2026-11-27

### Fixed
- `hits` scores a session transcript larger than about 512 MB. It read the whole transcript into one string, which stopped with `ERR_STRING_TOO_LONG` past the longest string Node can hold, so a long session got no hit rate, no saving and no recorded figure. It now reads the transcript a chunk at a time, in about the same memory for any size ([#162](https://github.com/starfoxcom/findwright/issues/162)).

## [2.4.2] - 2026-11-26

### Fixed
- The search hook lets more Bash output filters through without a bypass marker. A `$` right before the closing quote of a double-quoted pattern, such as the end anchor in `git push 2>&1 | grep -v "^remote: *$"`, no longer stops the hook from reading the command, which then counted as a search. The commands whose output a `grep`, `rg`, `ag` or `ack` may filter now also cover `python`, `python3` or `py` running a `.py` file and `node` running a `.js`, `.mjs` or `.cjs` file, with nothing between the interpreter and the file (`python tools/report.py`, `node tools/x.mjs`); `npm run` and `pnpm run` with a plain script name and no option before a `--` (`npm run build`); `claude plugin list`, `claude mcp list` and `claude mcp get`; and `git` with `-C <folder>`, `--no-pager` or `-P` before one of its listed uses (`git -C . --no-pager status -s`). Any other command or spelling keeps the old answer, so a filter after `cat`, `sed`, `git show`, `git log -p`, inline code such as `python -c`, an option before the program file such as `node --require`, an npm option after the script name such as `--node-options`, `git -c`, or a command the hook does not know is still a code search ([#149](https://github.com/starfoxcom/findwright/issues/149)).
- The session hit rate skips a file opened outside the repo, such as a plugin's skill under `~/.claude/plugins/cache` or a scratch script, and scores the search against the next file opened inside the repo. A search counts as neither a hit nor a miss when no file inside the repo opens within the next eight tool calls and before the next search. On Windows a file on another drive than the repo counted as a miss, since its path relative to the repo stays absolute, and `assess` then suggested an include glob for the whole drive, such as `C:/**`. `assess` now also skips misses recorded outside the repo before this fix, so it never suggests a glob that reaches outside the repo ([#152](https://github.com/starfoxcom/findwright/issues/152)).
- The search hook lets a Grep or Glob call through when the place it searches is outside the indexed repo, such as a Grep with a `path` under `~/.claude/plugins/cache` or a Glob with an absolute pattern into another folder, even when the session runs inside the repo. FindWright's index cannot search there, and the Grep and Glob tools have no bypass marker, so such a call had no way through. A call that names no place, one inside the repo, or one that holds the repo, such as its parent folder or a drive root, is still sent to FindWright ([#151](https://github.com/starfoxcom/findwright/issues/151)).

## [2.4.1] - 2026-11-22

### Fixed
- The search hook lets `grep`, `rg`, `ag` and `ack` through in Bash when they only filter the output of `git push`, `git fetch` or `git pull`, such as `git push -u origin feature/x 2>&1 | grep -v "^remote:"`. These commands print ref updates, remote messages and file names, never a file's text, but the hook treated a filter after them as a code search and blocked it ([#136](https://github.com/starfoxcom/findwright/issues/136)).

## [2.4.0] - 2026-11-22

### Added
- The search hook catches a Bash search that runs through another command, which it let through before: behind a wrapper (`sudo grep -rn foo .`, `timeout 5 rg foo`, `nice`, `env`, `nohup`, `time`, `stdbuf`, `exec`, or a leading `NAME=value` setting), inside the string a shell runs with `-c`, through `eval`, and after a lone `&` or `|&`. A command that only names a search, such as `which rg`, `cargo install ripgrep` or a commit message that mentions grep, is still let through, and so is an output filter after `|&` ([#127](https://github.com/starfoxcom/findwright/issues/127)).

## [2.3.2] - 2026-11-22

### Fixed
- The search hook lets `grep`, `rg`, `ag` and `ack` through in Bash when they only filter another command's output after a pipe, such as `npm test | grep fail` or `gh run view 5 --log-failed | grep error`. Each of these needed a bypass marker before. The pipeline has to start with a command whose output is never a file's text (a test run, `git status`, `git log`, `ls`, the list and view actions of `gh`), every stage between has to be one that only reshapes that output (`sort`, `uniq`, `head`, `tail`, `cut`, `wc`), and the search has to take its pattern alone, with only the options its list names. A command the hook cannot read word by word keeps the old answer, and PowerShell commands are not read yet ([#107](https://github.com/starfoxcom/findwright/issues/107)).
- `search` returns at most 400 characters of a line. A longer hit line comes back as a window that starts just before the first match, and a longer context line as its first 400 characters, with "…" where text was cut. A hit in a huge one-line file returned the whole line, which passed the client's output limit and was refused ([#108](https://github.com/starfoxcom/findwright/issues/108)).
- When the helper on disk is another version than the one a running search server loaded, every tool answer starts with a one-line notice asking the session to reconnect FindWright with `/mcp`. A session open for days kept searching with the code it started with, without knowing ([#114](https://github.com/starfoxcom/findwright/issues/114)).

## [2.3.1] - 2026-11-18

### Fixed
- Setup always shows its own plan: a hand-over from Bindwright's setup can no longer skip it. On a first run Bindwright's plan cannot see what FindWright will need, so its yes could have covered items nobody listed. Bindwright's setup now runs FindWright's setup, which shows its own plan and asks once ([#100](https://github.com/starfoxcom/findwright/issues/100)).

## [2.3.0] - 2026-11-18

### Added
- Setup shows one plan before it changes anything. It first checks what is in place, then lists everything it will install or change on the computer (Node's newest patch, the helper, the meaning model, the registration, the agent guidance, the search hook, auto-update) and in the project (the rules that name its code and the index), and applies it on one "Set all of this up?". A no changes nothing. The search hook can be left out of the same answer. When Bindwright's setup hands over, its own plan already listed FindWright's part and got the yes, so FindWright's plan is skipped ([#100](https://github.com/starfoxcom/findwright/issues/100)).
- `findwright follow --plugin <folder>` installs the helper release that plugin folder pins, instead of the one Claude Code's plugin list names ([#100](https://github.com/starfoxcom/findwright/issues/100)).

### Fixed
- Two sessions running setup at once no longer share the helper's download path, where one could delete the other's checked file or install a half-written one. With a helper installed, setup updates it through `findwright follow --plugin`, which stages each run in a folder of its own and swaps the new copy in under the lock the background update takes. A first install downloads into a folder of its own run ([#100](https://github.com/starfoxcom/findwright/issues/100)).
- `/findwright:doctor` names a command for every fix, where it pointed at steps of the setup skill, and the install steps on the page and in the README name the reload a new plugin needs before setup ([#100](https://github.com/starfoxcom/findwright/issues/100)).

## [2.2.1] - 2026-11-18

### Fixed
- `findwright hits`, the saving estimate and the usage counts read session transcripts from Claude Code's config folder, so they find the sessions on a computer that sets `CLAUDE_CONFIG_DIR`. They always looked in `~/.claude/projects` ([#86](https://github.com/starfoxcom/findwright/issues/86)).
- A relative `CLAUDE_CONFIG_DIR` is used as given, the way Claude Code reads it, so the guidance file, the plugin pin and the settings file are the ones in the folder Claude Code uses. 2.2.0 took it only as an absolute path and fell back to `~/.claude`, where Claude Code never looked. An empty value still means `~/.claude` ([#89](https://github.com/starfoxcom/findwright/issues/89)).
- When the helper updates itself, the step that puts the new copy in place holds a lock that the operating system drops when the process holding it ends, so a run stopped during that step leaves no lock behind. Two runs that started together right after one was stopped could both take over the old lock and move the helper's folders at the same time ([#82](https://github.com/starfoxcom/findwright/issues/82)).

## [2.2.0] - 2026-11-18

### Added
- The helper follows its plugin. When a session starts, the search server reads which helper release the installed plugin pins, and when that is another version than its own, it installs that release in the background, so the session never waits: it downloads the release, checks it against the pinned SHA-256, installs it the way setup does into a folder of its own, puts it in place only once it is complete, then fetches the meaning model the new helper pins. The next session runs the new helper and is told in one line that it happened, or why it could not, in which case the old helper keeps working. `findwright follow` does the same from the shell. A helper from before this release needs one `/findwright:update` to get it ([#80](https://github.com/starfoxcom/findwright/issues/80)).
- Setup turns on Claude Code's auto-update for the wrights marketplace when FindWright came from it, so new versions install without `/plugin`. A setting already turned off stays off. `findwright home auto-update on|off` changes it, and `home status` reports it ([#80](https://github.com/starfoxcom/findwright/issues/80)).
- FindWright brings its own guidance for the agent, so it works the same with or without Bindwright. Setup writes `rules/findwright.md` in Claude Code's config folder, which every session reads: use FindWright's tools for code research, fall back to Grep or Glob only after two differently worded queries found nothing (marking a shell search with `# FINDWRIGHT_BYPASS: <reason>`), and report the hit rate and the estimated saving when a session closes. The file is FindWright's alone: update and the search server keep it current, and `/findwright:remove` deletes it. `findwright home install-guidance|remove-guidance` does the same from the shell, and `home status` reports it ([#84](https://github.com/starfoxcom/findwright/issues/84)).

## [2.1.0] - 2026-11-17

### Added
- `findwright hits` estimates what the session's searches saved, in dollars, split between the main session and the helper sessions it started (`"saved": {"main": 0.76, "helpers": 0.12, ...}`). A search that names the file the session opens next saves the extra model turns a miss costs before the file turns up. That cost is measured afresh from the transcripts of the project's ten newest sessions that searched, helpers included, per model and effort of the turn that searched, and each turn is priced at its own model's published rates, cache reads and writes and fast mode included. Only those turns count, not what their output adds to later turns, so the figure errs low. Until a missed search has been recorded, it says so instead of guessing ([#70](https://github.com/starfoxcom/findwright/issues/70)).
- The plugin names its icon in `plugin.json`, so the plugin directory can show it on the listing ([#73](https://github.com/starfoxcom/findwright/issues/73)).

### Security
- The index keeps secrets out. Files that hold them by nature (`.env` files other than templates such as `.env.example`, private keys, key stores, `.netrc` and other credential files) are no longer indexed, and tokens with a known shape (AWS, GitHub, GitLab, Slack, Stripe, Google, Anthropic, OpenAI, npm, PyPI and Hugging Face keys, the body of a private key between its BEGIN and END lines, and JSON web tokens) are stored as `[masked]`, so search and find never hand them back. A search for such a token finds nothing; the line around it keeps its place. A password or a token with no known shape in an ordinary file is still indexed. The index also wipes the text of a file it drops or re-reads, from the index file and its write-ahead log, and an index built by an earlier release has the text it had already freed wiped at its first refresh ([#62](https://github.com/starfoxcom/findwright/issues/62)).

### Fixed
- A tool called with an argument it does not take, without one it needs, or with one of the wrong type now says which argument and what it expects (`outline has no argument \`file\`; it takes \`path\` (a string)`), and the call never reaches the index. It used to fail with a raw database error such as "Provided value cannot be bound to SQLite parameter 1" ([#64](https://github.com/starfoxcom/findwright/issues/64)).

## [2.0.1] - 2026-11-15

### Fixed
- A function whose signature wraps over several lines gets its whole body as its range. An `indent` rule ended a Python function at its signature's closing line (`) -> Result:` sits at the `def`'s own indent), and a `brace` rule gave a C or C++ function wrapped over more than three lines no block at all. The lines inside brackets a symbol's line leaves open now continue that line, as Python reads them, and a brace symbol waits for its `{` while its parameters are open. A rule fitted with a `comment` pattern to work around this can drop it ([#58](https://github.com/starfoxcom/findwright/issues/58)).

## [2.0.0] - 2026-11-14

### Breaking
- FindWright has no built-in languages any more: every symbol comes from the rules in the project's `.findwright/config.json`, and the `kinds` setting is gone. A project with no rules still gets full-text and meaning search, but no symbols until `/findwright:fit` writes its rules, which setup and update do for you. A `.template` file is no longer read as the file it renders to: give its rules a glob for it, as the fit does. JSON keys now come from the JSON rule set, which reads each line within a budget set by its length, so a very long line packed with keys, such as minified JSON, names its first keys and leaves out every key after that point in the file, where the old reader named them all. `coverage` now counts files per type (their extension) under `types` ([#49](https://github.com/starfoxcom/findwright/issues/49)).
- FindWright installs from the shared `wrights` marketplace: `/plugin marketplace add starfoxcom/wrights`, then `/plugin install findwright@wrights`. The `findwright` marketplace in this repo is gone, so a computer that installed `findwright@findwright` removes it (`/plugin uninstall findwright@findwright`, then `/plugin marketplace remove findwright`) and installs from `wrights` ([#45](https://github.com/starfoxcom/findwright/issues/45)).

### Added
- Rules in `.findwright/config.json` can give a symbol its structure: `end` says where its block ends (a closing brace, a JSON value's bracket, indentation, the next heading, or a closing pattern), so `outline` and search results show its range; `nest` names it under the symbol that holds it (`jobs.review.steps`, `Grid::build`); `comment` lets an indented block read past the language's comment lines; `group`, `except`, `inside` and `outside` keep a rule off lines it should not name ([#49](https://github.com/starfoxcom/findwright/issues/49)).
- `/findwright:fit` fits the index to a project: it reads what the repo holds, starts from reference rule sets for Markdown, YAML, JSON, JavaScript and TypeScript, Python, CSS, HTML, shell, C and C++, HLSL, Dart and GDScript, writes rules for the rest, and tries them before saving. `findwright try <rules.json>` runs draft rules over the repo without writing anything ([#49](https://github.com/starfoxcom/findwright/issues/49)).
- `/findwright:setup` and `/findwright:update` fit the index to a project that has no rules, without asking, and a session that starts in such a project, or in one whose last few sessions since its rules last changed found the file less often than the goal, is told to run `/findwright:fit`, and so is a session whose `coverage` call shows files with no symbol. `/findwright:doctor` reports a project with no rules ([#49](https://github.com/starfoxcom/findwright/issues/49)).

### Fixed
- A session that kept running an older FindWright after an update no longer rebuilds the index a newer copy wrote with its old settings. The index records the version that built it, and an older copy refuses it with a note to restart the session ([#49](https://github.com/starfoxcom/findwright/issues/49)).
- A rule reads every line in full instead of skipping a line longer than 400 characters, so a JSON file of long values keeps its keys. Block ends are found in one pass over the file, and the repeat matches on one line are limited, so a long or hostile file costs time in proportion to its size: a minified line yields its first matches only, and a nesting rule names nothing after the first line it cuts short, so a path is never wrong.
- The setup skill's helper install line writes the home folder as a placeholder instead of an environment variable, since the plugin directory holds a plugin whose skill text puts a variable beside a network command. The directory check now counts `npm`, `npx` and `fetch` as network commands and "key" and "auth" as credential words, so a line like that fails the pack.
- The plugin's homepage points at the README while the FindWright page is not published, so its listing links to a page that exists.

## [1.1.0] - 2026-11-13

### Added
- With usage counts turned on, a session started in a repo whose last send failed now says so, once a day, until a send gets through. A send that kept failing used to go unnoticed ([#35](https://github.com/starfoxcom/findwright/issues/35)).

### Fixed
- A glob starting with `!` in `search`, `find` and `symbols` (`!CHANGELOG.md`) now leaves out the files it matches, as it does in ripgrep. It used to be read as a file name, matched nothing, and the search answered "No matches." for text the repo holds ([#33](https://github.com/starfoxcom/findwright/issues/33)).

## [1.0.2] - 2026-11-13

### Fixed
- With usage counts turned on, a session that stays open for days now sends them once a day. The send used to run only when a session started, so a long session sent nothing until the next one. The server now checks before each search whether a day has passed since the last try.
- The plugin's skills no longer put an environment variable or a word like "tokens" on the same line as a web address or a download command. The plugin directory's scan reads such a line as using a credential from the user's computer and holds the plugin back. The pack now refuses those lines.

## [1.0.1] - 2026-11-13

### Fixed
- A new rule or file kind in `.findwright/config.json` now applies to every file at the next search. It used to reach only files that changed afterwards, so setup's fit-the-index step showed no new symbols.

## [1.0.0] - 2026-11-13

### Breaking
- Find needs the meaning model: without it, or when it does not match its checksum, find says so and points at setup instead of quietly ranking by words alone. The model is no longer downloaded on the first search, and there is no setting that turns meaning search off. Run `/findwright:setup`, or `findwright model` from a shell, once to install it.
- FindWright now asks for Node 22.16 or later (or Node 24 and up), the first releases whose built-in SQLite has the full-text search the index needs, and says so plainly on an older Node instead of failing with "no such module: fts5". It used to claim 22.13, where every search failed. Node 23 never had it. Update Node if yours is older.

### Added
- FindWright installs as a Claude Code plugin of its own, from its marketplace (`/plugin marketplace add starfoxcom/findwright`) and later from the plugin directory, without Bindwright. `/findwright:setup` installs the helper the plugin pins by SHA-256 into `~/.findwright/helper`, registers the server for every project, offers the search hook and fits the index to the project; `/findwright:update`, `/findwright:doctor` and `/findwright:remove` keep it current, check it and take it back out.
- The search hook in Node (`hooks/findwright-first.mjs`) and `findwright home status|install-hook|remove-hook`, which add it to and take it out of the user's settings with a backup first.
- Each published release carries the plugin zip and the helper tarball, both rebuilt from the tag so their SHA-256 matches the pins, and writes the `plugin` branch the directory installs from.
- Tests run on Linux and Windows for every pull request, on the newest patch of Node 22, Node 24 and the current LTS.
- Setup and the doctor say when your Node is behind on security fixes, and setup installs the newest patch (with winget on Windows, through the nodejs.org installer elsewhere). A Node outside long-term support gets a note.
- `findwright model` downloads the meaning model, checks it against its pinned SHA-256 and loads it; setup runs it.
- Opt-in anonymous usage counts: setup asks once per computer, "No" first. Each project whose kind you pick sends four daily sums from its searches (sessions that searched, scored searches, hits and answer bytes) under a random id to the `counter/` Worker, whose totals the page will show. `findwright counts share off` stops every send.
- The project is set up with Bindwright: rules, session skills, review workflows and the size check.

### Changed
- Setup installs everything FindWright needs once you run it, saying what each step installs instead of asking again, and stops with FindWright off when a requirement is missing. It switches the registration to the plugin's own copy of the server.

---

## How to maintain this file

- Each pull request that changes what users get adds its entry as a file of its own under `changelog.d/`, never under `[Unreleased]`, so pull requests open at the same time never conflict here. `changelog.d/README.md` holds the format.
- On release: `python3 .github/scripts/changelog_compile.py X.Y.Z YYYY-MM-DD` (`python` on Windows) folds the fragments, and any entry still under `[Unreleased]`, into a new `[X.Y.Z] - YYYY-MM-DD` section below `[Unreleased]`.
- Categories (use as needed): **Added**, **Changed**, **Deprecated**, **Removed**, **Fixed**, **Security**.
- One bullet per user-visible change. Skip refactors with no user-visible effect.
- Link issue/PR numbers when relevant: `- Added X behavior ([#42](link))`.
