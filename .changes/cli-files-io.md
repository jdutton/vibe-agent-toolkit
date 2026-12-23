### Breaking

- **A named pipe is refused** (`INPUT_UNREADABLE`) **where VAT hung on it, or published an empty file**: a
  project's `package.json`, a plugin's `hooks/hooks.json`, `.mcp.json` or `.claude-plugin/plugin.json`, the
  README, changelog or license of `vat claude marketplace publish`, the `package.json` of a directory given
  to `vat claude plugin install`, a `vat corpus scan` seed and a `vat audit --settings` file. Shell process
  substitution (`<(...)`) is one: write the text to a file.

### Changed

- **`vat claude marketplace publish` publishes a README, changelog or license written in UTF-16, or with a
  byte-order mark, as plain UTF-8.** UTF-16 text was published garbled.
- **`vat claude marketplace publish --debug` no longer lists the files of the staging copy.** It still lists
  what git tracks and what it ignores.

### Fixed

- **A `package.json`, `plugin.json`, `hooks.json`, `.mcp.json` or corpus seed file written in UTF-16, or
  with a byte-order mark, is read.** It was refused as invalid, or, for the
  `package.json` of a plugin build, ignored.
