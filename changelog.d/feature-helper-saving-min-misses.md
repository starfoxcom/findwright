### Fixed

- **The estimated saving of helper sessions no longer reads $0 because of a few cheap misses.** A model and effort now needs at least 10 missed searches of its own before its own miss cost is trusted; with fewer, it borrows the cost measured across all sessions, and the `hits` report marks it `measured: false`. Helper sessions rarely miss, so two or three misses that happened to cost less than the hits used to zero out every helper hit.
