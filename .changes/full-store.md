### Changed

- **A full, locked, damaged or deleted projection store no longer makes `vat resources query`, `vat
  resources check` or `vat validate` refuse a file.** The run used to ask again with the store off, where
  it holds at most 64 MiB of rows and refuses each file past that. It now computes the rows again into a
  temporary file of its own, bounded by the disk alone, and deletes it when it is done, fails or is
  stopped by a signal. When that file cannot be made or written either, the run holds the rows in memory,
  and is refused past the 64 MiB (`BACKEND_UNAVAILABLE`), naming the file and why it failed. A run with no store keeps its cap: one with the store turned off, or over a tree git cannot key.
- **A run that finds its store failed, or too full for the rows of data and TypeScript files, reports
  progress file by file from then on**, so `vat validate`, whose checks are stopped after 300 s without progress, can finish over a
  full store though computing the rows takes longer in all. While the store has room without pushing
  other rows out, a run is still held to the budget as a whole.
- **Library: `FactStore.writeRowSets` returns how many row sets the write evicted.**
- **Library: `ParseDispatcher.reportFilesTo(listener)`** calls `listener` as each file it dispatches
  settles. A listener that throws changes no file's answer.
