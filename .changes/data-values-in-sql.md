### Changed

- **A run that reads `data__values` spends less CPU building it.** The table is joined inside SQLite
  from the stored nodes, no longer row by row in JavaScript. The rows and their order are the same.

### Fixed

- **`data__values` no longer fails with a UNIQUE constraint error on some Node 22 releases** when two
  keys of one data file differ only after a NUL character.
