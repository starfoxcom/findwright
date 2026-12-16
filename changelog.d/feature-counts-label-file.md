### Fixed

- **A project's own description for the usage counts no longer passes through a shell.** Setup now writes the words you give when no listed kind fits to a file and saves them with `findwright counts project <kind> --label-file <path>`, so backticks, `$` and quotes in them are kept as written instead of being run or rewritten by the shell. A `counts` command with arguments it does not take now stops with its usage line instead of dropping them ([#313](https://github.com/starfoxcom/findwright/issues/313)).
