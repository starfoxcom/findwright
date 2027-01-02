---
paths:
  - "**/CHANGELOG.md"
  - "**/CHANGES.md"
  - "**/HISTORY.md"
  - "**/VERSION"
  - "**/package.json"
  - "**/pyproject.toml"
  - "**/Cargo.toml"
  - "**/pubspec.yaml"
  - "**/*.csproj"
  - "**/build.gradle*"
  - ".github/workflows/**"
  - ".github/scripts/version_check.py"
  - "changelog.d/**"
  - ".github/scripts/changelog_compile.py"
---

# Releases

How releases are numbered and tagged, and, where the project keeps release branches, how each release reaches them all. `git.md` holds the rest of the git rules.

## Versioning

Size each release by what its users must do:

- **Major:** they must act, or something they use stops working: a command, option or API removed or renamed with no old name kept, a file or save format that old data cannot load, a raised minimum OS, runtime or tool version.
- **Minor:** new features, or changed defaults that keep everything working.
- **Patch:** fixes only.

When a release tool sets the version and the tag, feed it the way its configuration reads and never bump or tag by hand. Otherwise bump every file that carries the version together, and tag the release commit in the style the existing tags use. With a changelog, each change a user must act on goes under `### Breaking`. A project that does not version its releases skips this section.

Each PR that changes what users get puts its changelog entry in a file of its own under `changelog.d/` (its `README.md` holds the format), never under `[Unreleased]`, so PRs open at the same time never conflict in `CHANGELOG.md`. Any other PR needs no entry. A release runs `python3 .github/scripts/changelog_compile.py <version> <YYYY-MM-DD>` (`python` on Windows) first, before it bumps any file: it folds every fragment, and any entry still under `[Unreleased]`, into the version's dated section and deletes the fragments, and it refuses an unknown heading without writing anything. Add `--description "<one sentence>"` to open the section with one sentence that tells users what the release gives them. When a release tool writes the changelog, the entries go where that tool reads them instead, and `changelog.d/` stays empty.

The script refuses a version the changelog already has. So a change that joins a release after a release branch compiled its changelog goes in by doing the release steps again on that branch, never by adding its entry by hand. First undo every commit there that the release steps or a rewording after them made and that is not undone yet, newest first, with `git revert --no-edit <commit>`. Any other commit, such as a fix, stays. Then run `git fetch origin`, merge `origin/<branch>`, where `<branch>` is the one the release was cut from, and size the version again with that change included. When it needs a larger one, cut the branch for that version from this one, so nothing made on it is lost, and close the old branch's PR. Then do the steps again. Put a rewording back right after the script has run, before anything is built from the changelog.

`.github/scripts/version_check.py <version>` reads the commits since the last release and refuses a version smaller than they need, or a changelog section that does not match it. Run it before each `git tag <version>`, `gh release create <version>` and `gh pr create` from a `release/<version>` branch; where the guard hooks live in the repo, a hook runs it on those commands by itself. Pick the version and the sections it names; never tag around it.

## Cascade after every merge into `main`

GitHub does not copy `main` back into `develop`. After a hotfix or release merges:

```bash
git fetch origin
git checkout -b chore/cascade-<name> origin/develop
git merge --no-ff origin/main -m "chore(release): cascade <name> into develop"
git push -u origin chore/cascade-<name>
gh pr create --repo <owner>/<repo> --head chore/cascade-<name> --base develop --title "chore(release): cascade <name> into develop" --body-file <file>
```

The PR names its repo and head, so gh takes neither from the clone's tracking or default-repo settings. Run it as a command of its own.

The hotfix or release is done only when the cascade PR is merged and its branch deleted.

## Workflow file changes

Review workflows triggered by a comment on a PR's conversation or by a schedule run the copy on the GitHub default branch, and the review app refuses its token to a run whose copy of the review workflow differs from that copy, so its review is never posted.
Because `main` is the default branch, a change to `.github/workflows/` lands on `main` first as a `hotfix/<name>` PR, then cascades to `develop`. A workflow change made on a feature branch fails the review check.
Before the first release, while `main` does not hold the code the checks work on yet, a workflow that checks it cannot pass there, so a workflow change is ordinary work into `develop`. A workflow that GitHub starts only from the default branch's copy, as with a schedule or a comment on a PR's conversation, never starts from there, so it goes to `main` even then.
So do both AI review workflows: `claude.yml` starts on such a comment, and the review app compares `claude-code-review.yml` with the default branch's copy.

Issue forms and templates (`.github/ISSUE_TEMPLATE/`) follow the same path: GitHub reads them only from the default branch, so a change merged into `develop` stays invisible to everyone opening an issue until the next release. Land it as a `hotfix/<name>` PR too.
