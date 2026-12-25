# Security posture: findwright

The accounts and tokens that reach this project, and what it downloads. `.claude/rules/security.md` holds the everyday rule; this file holds the facts it points to. It names each secret and never holds a value.

In a repo confirmed to be private, the tables here are the record, and hold only the rows that apply. In a public repo, or when unsure, the record is a copy kept somewhere private (a private repo, wiki or vault) and this file stays the empty template: who can read which secret, and where it lives, maps exactly where to attack.

## Credential inventory

Every door to the source, the build pipeline and the release channels. They are not one door: hardening one account leaves the others open.

| Door | What it opens | Where it lives | Who can read it | Rotation |
|---|---|---|---|---|
| Code host account | The repo, its history, CI secrets | | | |
| Cloud file sync of the working copy | The full working tree, `.git` included | | | |
| Store or publisher account | Shipping a build under our name | | | |
| CI secrets: `<NAME>`, one row each | | | | |
| Developer machines | The working tree and cached sign-ins | | | |
| Third-party apps and access tokens | Whatever scope was granted | | | |

## Downloads and plugins

Everything the app fetches or loads at run time, and how each is verified:

| What | From where | Verified by |
|---|---|---|
| | | |
