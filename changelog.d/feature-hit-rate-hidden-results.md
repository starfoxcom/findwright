### Fixed

- **The hit rate no longer counts a search as a miss because Claude Code blanked its answer in a later copy of the request.** Newer Claude Code transcripts repeat earlier requests with old tool results replaced by `[Result not shown]`, and the score read that placeholder instead of the answer the session got. Hit rates recorded since those copies appeared, about 2026-12-09, read low: on one project the same 99 lookups go from 80% to 89%.
