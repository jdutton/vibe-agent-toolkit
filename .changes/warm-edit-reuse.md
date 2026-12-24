### Changed

- **`vat resources query`, `check` and `validate` cost less after an edit in a large repository, and the cache on disk is smaller.** No action needed.

### Fixed

- **A warm `vat resources query` could list `harness_blob_facts` and `harness_blob_imports` rows for a file no harness reaches any more.** It now lists the same rows as a run without the cache. No action needed.

### Breaking

- **`@vibe-agent-toolkit/projection-sqlite` no longer exports `deleteExtentContextSql`, `deleteExtentSql`, `deleteRowByKeySql` or `selectExtentSql`.** The fact store's extent tables have another layout; read and write them through `openSqliteFactStore`.
- **Library (`@vibe-agent-toolkit/resources`): a `FactStore` answers `readExtent` in primary-key order, strings by their UTF-8 bytes, and answers `undefined` for a tree it knows has lost rows.** Run `EXTENT_WRITER_CONTRACT` from `@vibe-agent-toolkit/resources/testing` against your own store.
