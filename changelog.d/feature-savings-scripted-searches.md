### Fixed

- **The estimated saving now counts searches made from inside a script.** Claude Code records a tool call made from a script under a placeholder model with no price, so these searches added $0 to the estimate and the close named `<synthetic>` as a model it could not price. Each one now counts under the model and effort of the response that ran the script, and the script's own calls no longer count as turns between a search and the file it found ([#386](https://github.com/starfoxcom/findwright/issues/386)).
