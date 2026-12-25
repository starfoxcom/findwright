# CLAUDE.md

Guidance for Claude Code in this repository. Rules in `.claude/rules/` load on their own; this file holds what they do not.

## Project

**findwright**: A code index and search tool that adapts to each project: regex search over every file, symbols from rules the agent writes for each project, served over MCP.

- **Stack:** JavaScript (ES modules) on Node 22.16+ or 24+ (Node 23 lacks SQLite full-text search), using the built-in `node:sqlite`; no runtime dependencies
- **Repo:** https://github.com/starfoxcom/findwright
- **Branches:** `main` holds tagged releases; `develop` is where work lands. See `.claude/rules/git.md`.
- **Commands:** test `npm test`. There is no linter or type checker yet.

Before cutting a release or a hotfix that carries a version, read `.claude/rules/release-steps.md`: it holds every step up to the published release, which the tag alone does not reach.

Work is tracked in GitHub issues: `.claude/rules/tracker.md` says where each item's state lives and how to read and update it.

## Language

- Talk to me in **English**.
- Code, comments, identifiers and technical docs are in **English**. User-visible strings go through the localization layer when the project has one.

## Sessions

- **Start:** `/start-session` reads the current state, proposes a plan and waits for approval before changing code.
- **End:** `/close-session` checks what is really finished, commits, and opens or merges the PR.

## Cloud sessions

A session in the cloud (Claude Code on the web, where `CLAUDE_CODE_REMOTE` is `true`) works in a fresh clone of this repo, so it gets only what the repo holds.

- It keeps this file, `.claude/rules/`, `.claude/skills/`, and, in a session with this repo alone, the hooks and the `deny` and `ask` permission rules in `.claude/settings.json`. Its `allow` rules need workspace trust, which a cloud session hosted by Anthropic does not give, so more commands ask first there.
- It loses what this computer's `~/.claude` adds: the mods, personal instructions and memory.
- In a session with this repo alone, the guard hooks run from the repo's own copies, and before the session ends a turn it runs the lint, type check and test commands listed in `.claude/stop-checks.txt`; a failure sends it back to fix them. A session with several repositories runs neither. A lint, type check or test command added to the project later goes in that file too, unless it cannot run on Linux.
- Run the lint, type check and tests before each commit there.

A thread in a claude.ai Project that reads this repo loads this file and the `.claude/rules/` files without a `paths:` header, but runs no hooks and applies no permission rules, so run the lint, type check and tests by hand there too.

## Memory

Each memory entry carries the date it was written or last confirmed (`written:`) and where it came from (`source:`) in its front matter, so the monthly pruning pass can find the stale ones.
