### Breaking

- **A named pipe, socket or device where VAT expects a `package.json`, `plugin.json`, `hooks.json`,
  `.mcp.json`, README, changelog, license, corpus seed or `--settings` file is refused** (`INPUT_UNREADABLE`),
  shell process substitution (`<(...)`) included. A pipe nobody writes to hung the command. Use a regular file.

### Changed

- **`vat claude marketplace publish` publishes a README, changelog or license written in UTF-16, or with a
  byte-order mark, as plain UTF-8.** UTF-16 text was published garbled.
- **`vat claude marketplace publish --debug` no longer lists the files of the staging copy.** It still lists
  what git tracks and what it ignores.

### Fixed

- **A `package.json`, `plugin.json`, `hooks.json`, `.mcp.json` or corpus seed file written in UTF-16, or
  with a byte-order mark, is read** instead of refused as invalid.
