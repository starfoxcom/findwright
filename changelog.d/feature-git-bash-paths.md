### Fixed

- **On Windows, a file opened by its Git Bash path (`/p/Repos/x/a.js`) now counts as opened in the repo.** Claude Code's file tools take such a path, but the hit rate read it as a folder on the current drive, outside the repo, so it dropped the open and every search before it went unscored ([#300](https://github.com/starfoxcom/findwright/issues/300)).
