### Breaking

- **Library (`@vibe-agent-toolkit/projection-sqlite`): `openSqliteFactStore` requires `onTierPastBudget`,** called with the tier
  (`'blob'`, `'rowSet'` or `'reduce'`) when what one run holds of it takes more than its budget.
- **Library (`@vibe-agent-toolkit/resources/testing`): the writer contracts expect a store past its budget to evict down to nine
  tenths of it.** `budgetLeaving(bytes)` gives the budget whose eviction leaves room for `bytes`.

### Added

- **`MAP_GLOB_KIND_MISMATCH` warns of an `include` glob of a map whose files the map all skips,** because its module's `input.kinds`
  takes none of them, as `*.tsx` under `kinds: ['ts']`. Add the kind, or fix the glob. A glob that gives the map any file is not reported,
  as `*.{ts,tsx}` under `kinds: ['ts']` while it finds a `.ts` file; `data.maps.<map>.dropped` counts the files skipped, by extension.

### Changed

- **The projection store keeps up to 500 MB of the rows of data files, scripts and maps,** 350 to 410 MB on disk as measured, and up
  to about 900 MB when most rows are of maps that found nothing in a file; neither is a bound. A CI cache of it may grow to that. A
  store past one of its budgets drops the oldest entries down to nine tenths of it, so a full store no longer drops some on every write.
- **Another run waits less for one that writes rows of data files, scripts and maps, or that drops old entries.** Both go in short
  steps, and another run waits for one of them; before, it could wait past its limit and go on without the store. Facts of documents,
  file lists and answers about imports are still written in one step each.
- **A run that cannot drop old entries, since another run is writing, leaves them to a later run** and keeps the store.
- **A run that by itself holds more of a kind than the store keeps says so on stderr,** for documents' facts, rows, and stored
  answers about imports, tsconfig files, schemas and maps' declarations alike: later runs may compute some again, and no answer changes.
