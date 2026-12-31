### Added

- **`MAP_GLOB_KIND_MISMATCH` warns of an `include` glob of a map whose files the map all skips,** because its module's `input.kinds`
  takes none of them, as `*.tsx` under `kinds: ['ts']`. Add the kind, or fix the glob. A glob that gives the map any file is not reported:
  `*.{ts,tsx}` under `kinds: ['ts']` says nothing while it finds a `.ts` file.

### Changed

- **The projection store keeps up to 500 MB of the rows of data files, scripts and maps,** 350 to 410 MB on disk as measured, which
  is not a bound. A CI cache of it may grow to that. A store past one of its budgets drops the oldest entries down to nine tenths of
  it, so a full store no longer drops some on every write.
- **A run that by itself holds more of a kind than the store keeps says so on stderr,** for documents' facts, rows, and stored
  answers about imports, tsconfig files and schemas alike: later runs may compute some again, and no answer changes.
- **Library (`@vibe-agent-toolkit/projection-sqlite`): `openSqliteFactStore` requires `onTierPastBudget`,** called with the tier
  (`'blob'`, `'rowSet'` or `'reduce'`) when what one run holds of it takes more than its budget.
- **Library (`@vibe-agent-toolkit/resources/testing`): the writer contracts expect a store past its budget to evict down to nine
  tenths of it.** `budgetLeaving(bytes)` gives the budget whose eviction leaves room for `bytes`.
