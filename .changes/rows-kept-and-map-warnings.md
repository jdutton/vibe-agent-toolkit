### Added

- **`MAP_GLOB_KIND_MISMATCH` warns of an `include` glob of a map whose files the map all skips,** because its module's `input.kinds`
  takes none of them, as `*.tsx` under `kinds: ['ts']`. Add the kind, or fix the glob. A glob that gives the map any file is not reported.

### Changed

- **The projection store keeps up to 1,000 MB of the rows of data files, scripts and maps,** 700 to 850 MB on disk. A CI cache of
  it may grow to that. A run whose own rows take more says so on stderr: later runs may compute some again, and no answer changes.
- **Library (`@vibe-agent-toolkit/projection-sqlite`): `openSqliteFactStore` takes `onRowSetsPastBudget`,** called when one run's
  row sets alone take more than `rowSetTierBudgetBytes`.
