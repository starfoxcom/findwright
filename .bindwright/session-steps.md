# Session steps

This project's own steps for `/start-session` and `/close-session`, run at fixed points in each: a board check, a sweep of failed scheduled runs, an analyzer, a visual gate. Write each step as one bullet that says what to run and what to do with the result. Setup writes this file once and never overwrites it.

## Extra start steps

Run after the git checks, before the report.

- Run `node tools/release_check.mjs`. When it names a version tag, put that at the top of the report: the version is tagged but nobody can install it yet. Unless another session is releasing it right now, the plan starts with the first step of `.claude/rules/release-steps.md` that has not happened. When it says GitHub could not be read, say that the check did not run.

## Extra close steps

Run just before the commit. Mark a step *after the hand-off* when it reads this session's finished work and hand-off (a board check, a public mirror): it runs last instead.

- *After the hand-off:* run `node tools/release_check.mjs`. When it names a tag this session pushed, the release is not done: finish it with `.claude/rules/release-steps.md` before the last message. Name any other tag in the last message.
