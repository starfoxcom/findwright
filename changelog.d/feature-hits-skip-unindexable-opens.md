### Fixed

- **Opening a file the index can never hold no longer counts as a missed search.** A search followed by a read of a git-ignored note, a file `.gitattributes` marks generated, or a file the config excludes is now left out of the hit rate, unless an `include` takes that file into the index. `assess` leaves such misses out too, so it no longer suggests indexing a whole folder because a session opened its hand-off file.
