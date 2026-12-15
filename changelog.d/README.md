# Changelog fragments

Each pull request that changes what users get adds one file here instead of editing `CHANGELOG.md`, so two pull requests open at once never touch the same lines.

- Name the file after the branch, with `/` turned into `-`: `feature-login-form.md`.
- Inside, write the section heading and the entry the way `CHANGELOG.md` does, one or more of `### Breaking`, `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed` and `### Security`, each followed by its bullets. A change users must act on goes under `### Breaking`.

```markdown
### Fixed

- **What changed, in one line a user understands.** What it means for them, in a sentence or two.
```

At release time `python3 .github/scripts/changelog_compile.py <version> <YYYY-MM-DD>` (`python` on Windows) folds every fragment, and any entry still under `[Unreleased]`, into the version's dated section of `CHANGELOG.md` and deletes the fragments. Its section heading copies the style of the release before it. This file stays.
