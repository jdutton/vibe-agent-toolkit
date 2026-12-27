### Breaking

- **`@vibe-agent-toolkit/utils` has a new `./io` subpath, and `./fs`, `./project` and `./asset` are
  removed.** Import from `@vibe-agent-toolkit/utils/io` what you imported from those three. Every
  name the other published subpaths (`./path`, `./process`, `./git`, `./glob`, `./zod`, `./yaml`,
  `./testing`, `./crawl`) exported in 0.1.42 is still exported from the same subpath.
- **These 12 names left the `@vibe-agent-toolkit/utils` root barrel for
  `@vibe-agent-toolkit/utils/io`**. Change the import specifier. `normalizePath`, `FsLookupCache` and
  `mkdirSyncReal` also changed signature, the root searches and `normalizedTmpdir` now refuse some
  cases they used to pass over, and `resolveAssetReference` throws an error with a code: see
  this release's notes. The names: `dynamicImportPath`, `fileContentHash`, `findConfigFile`,
  `findNodeWorkspaceRoot`, `findProjectRoot`, `FsLookupCache`, `mkdirSyncReal`, `normalizedTmpdir`,
  `normalizePath`, `resetProjectRootCaches`, `resolveAssetReference` and `resolveFromImportMeta`.
- **The `@vibe-agent-toolkit/utils/eslint` fixers insert `@vibe-agent-toolkit/utils/io`**, where
  they inserted `@vibe-agent-toolkit/utils/fs`, for `no-os-tmpdir`, `no-fs-mkdirSync`,
  `no-fs-realpathSync`, `no-bare-dynamic-import-path` and `no-url-pathname-for-fs`. A consumer
  that passes its own `safeModule` is unaffected.

### Added

- **`@vibe-agent-toolkit/utils/io` is the one home of VAT's filesystem, link-following, tree-copy,
  project-root, asset-reference and cache-root names**, among them `vatCacheRoot`,
  `vatLinkCacheDirectory`, `markVatCacheRoot`, `recogniseVatCacheRoot`, `VAT_CACHE_TAG_FILE`,
  `contentAnswer` and `foldsCase`. It reaches no third-party package, and the root barrel carries
  none of its names.
- **`@vibe-agent-toolkit/utils/io` also exports the `vat` command line's env-name constants**, with
  the same values they had inside the CLI: `CACHE_ENV`, `PROJECTION_STORE_ENV`,
  `VALIDATE_DEBUG_FACTS_ENV`, `TEST_EVICT_REDUCE_BEFORE_COPY_ENV`,
  `TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV`, `TEST_EVICT_ROW_SET_BEFORE_VALUES_ENV`,
  `TEST_EVICT_ROW_SET_ENV`, `TEST_FAIL_REDUCE_WRITE_ENV` and `TEST_TREE_HASH_FILE_ENV`, plus the new
  `PARSE_TIMING_SPLIT_ENV`, which replaces a private constant of the same value, and the library's own
  `VAT_CACHE_DIR_ENV`, `WORK_COUNTERS_ENV`, `GIT_SPAWNS_ENV`, `REDUCE_OUTCOMES_ENV`,
  `INVENTORY_CRAWL_ENV`, `EXTENT_SOURCE_ENV` and `TEST_USER_STATE_UNDER`.
