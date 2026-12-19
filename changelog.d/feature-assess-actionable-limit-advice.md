### Fixed

- **`assess` no longer suggests an answer limit the config cannot hold.** When the wanted file was found but listed past the end of the answer, `assess` used to suggest a `limit` change, which `.findwright/config.json` drops without a word, so the same advice came back every time. It now suggests passing a larger `limit` on `find` calls that ask that broadly, or wording the query with names the file holds, and gives the rank that would have covered most of those misses instead of capping it at 30.
