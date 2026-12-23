### Breaking

- **A named pipe or a device is refused** (`INPUT_UNREADABLE`) **where VAT hung on it, or took it for an empty
  file**: by `vat claude plugin build` for the project's `package.json` and a plugin's `hooks/hooks.json`,
  `.mcp.json` or `.claude-plugin/plugin.json`; by `vat claude marketplace publish` for the README, changelog or
  license; by `vat claude plugin install` for the `package.json` of a directory; and by
  `vat verify` and `vat claude plugin uninstall --all` for the project's `package.json`. A README or license that links to
  `/dev/null` was published empty.

### Changed

- **`vat claude marketplace publish` publishes a README, changelog or license written in UTF-16 with a
  byte-order mark, or in UTF-8 with one, as plain UTF-8.** A README or license in UTF-16 was published garbled,
  and a changelog in UTF-16 was refused as having no release notes.
- **A `hooks.json`, `.mcp.json`, `plugin.json` or `marketplace.json` refused for its encoding says so.** Each,
  where it ships as it is, must be UTF-8, as before, and the first two without a byte-order mark; the message names
  the encoding found and how to save the file, where it named an unexpected token.
- **`vat claude org skills install <directory>` refuses a `SKILL.md` in UTF-16, or with a byte-order mark, as
  `INPUT_UNREADABLE`**, naming the encoding. It was refused as having no usable `name`.
- **`vat audit` reports a directory it cannot list twice when a skill whose `files:` pattern needs it rates
  `SCAN_PATH_UNREADABLE` lower than the project does**: once at the skill's severity, once at the project's.
  The more severe one decides the exit code, so a project that rates it `error` exits 1.
- **`vat claude marketplace publish --debug` no longer lists the files of the staging copy.** It still lists
  what git tracks and what it ignores.

### Fixed

- **A `package.json` written in UTF-16 with a byte-order mark, or in UTF-8 with one, is read.**
  `vat claude plugin install` and `vat claude plugin uninstall --all` refused it as invalid, a plugin build
  left its version out, and `vat verify` passed without checking its `vat.skills`.
- **A plugin build reads such a `.claude-plugin/plugin.json` too**, which it refused as invalid.
- **A corpus seed file written in UTF-16 with a byte-order mark is read.** It was refused as invalid.
