### Changed

- **`vat resources query`, `check` and `validate` cost less after an edit in a large repository, and the cache on disk is smaller.** No action needed.

### Fixed

- **A warm `vat resources query` could list `harness_blob_facts` and `harness_blob_imports` rows for a file no harness reaches any more.** It now lists the same rows as a run without the cache. No action needed.

### Breaking

- **`@vibe-agent-toolkit/projection-sqlite` no longer exports `deleteExtentContextSql`, `deleteExtentSql`, `deleteRowByKeySql` or `selectExtentSql`.** The fact store's extent tables have another layout; read and write them through `openSqliteFactStore`.
