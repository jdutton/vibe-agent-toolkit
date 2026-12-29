### Breaking

- **`vibe-agent-toolkit` resolves only `/authoring` and `/package.json`.** Code that imported or resolved
  `vibe-agent-toolkit/bin/vat` must run the `vat` command instead (`npx vat`, `node_modules/.bin/vat`); running the
  file by its path, `node ./node_modules/vibe-agent-toolkit/bin/vat`, still works. The README no longer resolves.

### Added

- **Library: `vibe-agent-toolkit/authoring`,** the address a map of your own is written against: `defineMap`,
  with the types of its tables, its parameters and the raw file it receives. VAT does not run maps yet.
