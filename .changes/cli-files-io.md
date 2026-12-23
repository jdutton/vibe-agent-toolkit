### Breaking

- **A named pipe or a device is refused** (`INPUT_UNREADABLE`) **where VAT hung on it, or took it for an empty
  file**: a project's `package.json`, that of `vat claude plugin uninstall --all` included, a plugin's
  `hooks/hooks.json`, `.mcp.json` or `.claude-plugin/plugin.json`, the README, changelog or license of
  `vat claude marketplace publish` and the `package.json` of a directory given to `vat claude plugin install`.
  A README or license that links to `/dev/null` was published empty.

### Changed

- **`vat claude marketplace publish` publishes a README, changelog or license written in UTF-16, or with a
  byte-order mark, as plain UTF-8.** A README or license in UTF-16 was published garbled, and a changelog in
  UTF-16 was refused as having no release notes.
- **A `hooks.json`, `.mcp.json`, `plugin.json` or `marketplace.json` refused for its encoding says so.** Claude
  does not load one in UTF-16 or with a byte-order mark; the message names the encoding and says to save the
  file as UTF-8 without a mark, where it named an unexpected token.
- **`vat claude marketplace publish --debug` no longer lists the files of the staging copy.** It still lists
  what git tracks and what it ignores.

### Fixed

- **A `package.json` written in UTF-16, or with a byte-order mark, is read, and so is the
  `.claude-plugin/plugin.json` a plugin build merges.** Each was refused as invalid, or, for the `package.json`
  of a plugin build, ignored.
- **A corpus seed file written in UTF-16 is read.** It was refused as invalid.
