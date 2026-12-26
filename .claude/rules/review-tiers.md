# Review tiers

Every PR gets an AI review with a pass or block verdict, run by `.github/workflows/`. Local sessions never start the CI reviews themselves; the one local review is the workflow-only PR path in `review-workflow.md`.

| Tier | Starts when | Model |
|---|---|---|
| Routine | Every PR with reviewable files (`claude-code-review.yml`) | `claude-sonnet-5-6` at medium effort; backup `claude-opus-5-5` at high |
| Deep | A comment starting with `@claude review this PR` (`claude.yml`) | `claude-opus-5-6` at high effort; backup `claude-opus-5-5` at high |

Both tiers report into one check, `Review gate`: it passes when the routine verdict is 🟢 and, once a deep review is asked for, the deep verdict is 🟢 too. That check, beside any other checks the project requires, is required on protected branches, and branch protection has no bypass actors; `.github/scripts/setup-review-gate.sh` sets this up, along with the merge methods each branch allows: the saved style, and under gitflow merge commits alone on main and merge commits beside the style on develop (`--check` only reports what is missing). With a single maintainer, require zero approvals so the gate alone decides, since authors cannot approve their own PRs. With more people, also require one approval from someone other than the author. Docs-only and other non-reviewable diffs pass automatically in about 30 seconds.

The gate's settings live in `.github/review-gate.yml` (models, runner, the project's own pre-screen checks, trigger paths and always-reviewed paths), and the project's part of the review prompt lives in `.github/review-guide.md`. Both are read from the PR's base branch, so a PR cannot change the rules of its own review through them; `review-workflow.md` names the opening an edited workflow leaves. Model pins change only after a side-by-side comparison of candidate models on the same saved PRs, never just because a newer model exists.

## The verdict rule (both tiers)

- 🟢 LGTM only when the review has no finding (§ What a finding blocks on): no caveats, no nits, no "non-blocking" findings.
- 🔴 Blocking when there is any finding, however small and however it is framed. "LGTM with caveats" is 🔴.
- A problem the base branch already has is named in one line under `### Follow-ups`, which leaves the verdict as it is.
- Style preferences and speculative future-proofing are dropped, not listed as minor.
- Findings in Bindwright's own template text, listed under "Upstream: Bindwright template text" as `.github/review-guide.md` says, are not this PR's: they go upstream and leave the verdict as it is. Only the files the workflow's own template check lists count, and in a Markdown file this project has edited, the lines it lists: the first section of the routine review's pre-screen report, and the block above the request in the deep review's brief; a review without that list treats none as listed.

A 🟢 that carries findings lets them merge and come back later as the same review.

## Deep review triggers

The routine reviewer escalates automatically: it adds the `needs-deep-review` label and posts the `@claude review this PR` comment when the diff touches the gate's own files, the trigger paths and patterns in `.github/review-gate.yml` (`escalate.*`), or the list below. While that label is on the PR, every push gets a deep review, and the gate waits for its 🟢.

Escalate on risk, not size:

- Parsing, encoding or serialization logic
- Threading, locking, async coordination
- Schedulers, graph or DAG algorithms
- New public API surface
- Save or load formats, schema migrations
- Authentication, authorization, secrets, cryptography
- Anything that crosses a trust boundary (user input, network, plugins)

Skip escalation for docs, CI or settings tweaks, version bumps, mechanical refactors, test-only changes and one-line fixes. Fit the list to the project's risk: paths and added-line patterns go in `.github/review-gate.yml` (`escalate.paths`, `escalate.patterns`), changes that need judgment to spot go in `.github/review-guide.md` under "Also escalate when the diff includes". Keep this list in step with both.

## After a 🔴

Fix on the same PR branch and push; the review re-runs. Then search the codebase for the same mistake elsewhere and fix every copy in that commit, because the reviewer only sees the diff. When the same finding already came up on an earlier PR, add it to the checklist in `.github/review-guide.md` in the same PR: a trigger the diff shows, the check, and both PRs. A PR that must hold only its own files (a review workflow edit or a gate repair, `review-workflow.md`) leaves the item to the next PR. Every later review then checks it whenever the trigger matches.

## What a finding blocks on

A finding is a problem the PR causes: something the base branch got right and the PR breaks, something the PR says it does and does not do, or a breach of the project's rules or review guide, whether in the lines it adds or changes or in something they require of the PR that it leaves out. A defect in code or text the PR adds is the PR's, even when the base has the same mistake elsewhere. Wrong text is a finding when it can mislead its reader, whether users or only maintainers read it. A synonym, or wording that means the same, is not wrong text, though it is still a finding when it causes a problem named above, such as a breach of the project's rules.

A problem the base branch already has is not a finding when the PR neither causes it nor makes it worse: it goes into a follow-up issue instead of the verdict. What the reviewer cannot settle against the base's copy counts as a finding. A gap the comparable community tool shares (for a workflow, the official action it pins) is a follow-up too once `.github/review-guide.md` names it as accepted, since a reviewer cannot see the other tool. The review still covers the whole diff; this only decides what blocks.

- Write this bar into every reviewer prompt from the first round, local or CI, before any finding arrives.
- When a review reports, sort each finding against the bar before touching code. Fix only what passes it, plus the other copies of that same mistake (§ After a 🔴), with the smallest change, and add no features while fixing.
- A round is green only when the PR merges at its head. One whose checks all passed but was followed by another push instead, for a conflict with its base or any other reason, counts red.
- Research before the PR opens, and again before the fix of every red round: look up at least five ways others solved the same problem, compare them against each other, and build on the simplest one that removes the whole class. One search is a guess, and a fix written before the research tends to patch the next finding instead of the class. A PR that brings no change of its own, such as a cascade whose every commit is already on a branch of the remote whose rules require a pull request, has no design to research, and neither has one whose every file the `Review gate` passes without a review, such as a session hand-off, or a later PR of a Bindwright update that lands only what its release wrote: the helper pin, a file the update held back, the review workflow taken from a text a protected branch's bind record keeps for it to the newest release's text, or the bind record's move to a published release, along with any Markdown doc it edits in place to match what the release changed and the bind's answers and owned list (`.bindwright/project.json`, `.bindwright/owned`) it changes in place, or a plugin marketplace's PR that only moves one plugin to a later release of its own repo.
- The 10th red round in a row is the hard stop: close the PR without merging (`gh pr close <n>`) and, when its branch lives in this repo rather than a fork, delete that branch on the remote only (`git push origin --delete <branch>`, which leaves the local branch and any unpushed work alone), then rebuild the change from its base branch in a new PR, with that round's findings fixed in the rebuild and a `Rebuilds #<old number>` line in its body. The new PR starts its own count.
- A PR closed unmerged for good loses its branch on the remote with it when that branch lives in this repo rather than a fork (`git push origin --delete <branch>` after the close; the closed PR's Restore branch button brings it back), since GitHub deletes a branch by itself only on a merge, and carries a label that says why: `dropped: no fix` when no fix was found, `dropped: not needed` when it has no reason left to exist. Create each label once with `gh label create`. The review counts read the line and the labels.

Without the bar, each fix adds surface for the next round to find, and the rounds never converge.

## Review workflow edits, the first setup PR and a broken gate

`review-workflow.md` holds how three kinds of PR merge when CI cannot review them: one that edits `claude-code-review.yml`, the first PR that adds the review workflows, and one that repairs a broken gate. It loads when a session reads a workflow or gate file. Read it before opening or merging a PR that edits `claude-code-review.yml`, a PR into a repo whose default branch does not hold `.github/scripts/review_gate.py` yet (its first setup PR), and any PR while `Review gate` fails on every PR, this one included.

## Local session's job

Push, open the PR, watch the checks (see `token-efficiency.md`), and merge once every check has settled, the `Review gate` is 🟢 and every other required check passes. A PR whose base branch was changed, such as a stacked PR retargeted after its parent merged, starts no checks: push a commit, an empty one if nothing else changed. Push one the same way to run the review again after a fix that touches only the PR body. Never close and reopen a PR to run its review again: a second run on the same head commit can write its result into the first run's gate check, and the merge then reports `Review gate` as expected. If `needs-deep-review` appears but no deep review starts within a few minutes, report it instead of starting one yourself.
