# Review instructions

A review of this repo applies the same bar as its CI review gate. Before reviewing, read `.github/review-guide.md` as the change's base branch holds it, or the default branch when the base has none, since a change never sets the guide its own review follows:

- Check the change against the guide's project invariants, highest risk first.
- When the guide has a checklist, check each item whose trigger the diff matches. A failed check is a real finding.

Leave out style preferences and speculative future-proofing. A gap the base branch already has, which the change neither causes nor makes worse, is reported as pre-existing, not as a finding of the change.
