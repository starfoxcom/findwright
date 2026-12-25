---
paths:
  - "**/CHANGELOG.md"
  - "**/package.json"
  - "**/plugin.json"
  - "changelog.d/**"
  - "docs/PLUGIN.md"
  - "tools/pack.mjs"
  - "tools/release_check.mjs"
  - ".github/scripts/version_check.py"
  - ".github/scripts/changelog_compile.py"
  - ".github/workflows/release-plugin.yml"
---

# Release steps

Every step of a FindWright release, in order. A pushed tag gives users nothing: they get the version when the marketplace pins its zip and the GitHub release that holds the zip is published. `releases.md` holds the numbering, the changelog and the cascade, and `docs/PLUGIN.md` says what each part is.

`X.Y.Z` is the version. Run each command from the repo root.

1. **Release PR.** On `release/X.Y.Z` from `develop`, run `changelog_compile.py` as `releases.md` says, then set the version in `package.json`, `package-lock.json` and `plugin/.claude-plugin/plugin.json`. Commit, open the PR into `main`, and merge it once its checks pass.
2. **Tag.** Tag the merge commit on `main` and push the tag: `git tag vX.Y.Z <merge commit>`, then `git push origin vX.Y.Z`.
3. **Marketplace pin.** In a checkout of `starfoxcom/wrights`, on `chore/findwright-X.Y.Z` from its `main`, move the pin with this repo's packer: `node tools/pack.mjs --marketplace <wrights checkout>/.claude-plugin/marketplace.json --ref vX.Y.Z`. Open the PR there and merge it. It comes before the release, since the release build refuses a zip the marketplace does not pin.
4. **GitHub release.** `gh release create vX.Y.Z --verify-tag --title "FindWright X.Y.Z" --notes-file <file>`, with the version's section of `CHANGELOG.md` as the notes. Publish it right after the pin merges, since until then the marketplace names a zip that does not exist, and never leave it a draft: only a published release starts the build.
5. **Release build.** Wait for the `Release plugin` run to pass, then check that `gh release view vX.Y.Z --json isDraft,assets` shows `findwright-X.Y.Z.zip` and `findwright-X.Y.Z.tgz` on a release that is not a draft. When the run refuses the zip, fix the pin and run it again for the same tag, which never moves: `gh workflow run release-plugin.yml -f tag=vX.Y.Z`.
6. **Helper check.** Update the plugin on this computer from the marketplace, run `/findwright:update`, and check that the installed helper reports X.Y.Z: `node -p "require(process.argv[1]).version" "$HOME/.findwright/helper/node_modules/findwright/package.json"`.
7. **Cascade.** Carry `main` back into `develop` as `releases.md` says.
8. **Last check.** `node tools/release_check.mjs` names no tag.

The release is done when all eight are. A hotfix that carries a version takes the same steps from its own PR into `main`; one that carries none only cascades.

`tools/release_check.mjs` lists the version tags on GitHub that are newer than the newest published release. For a tag it names, go on from the first step above that has not happened. A tag that a later release replaced stays where it is and is not listed, and that later release's notes carry its changes.
