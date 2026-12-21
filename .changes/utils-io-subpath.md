### Breaking

- **`@vibe-agent-toolkit/utils` has a new `./io` subpath and four fewer subpaths.** The subpaths
  `./fs`, `./project`, `./asset` and `./skill-test` are removed. Import from
  `@vibe-agent-toolkit/utils/io` what you imported from `./fs`, `./project` and `./asset`; import
  what you imported from `./skill-test` from `@vibe-agent-toolkit/utils/process`. `./path`,
  `./process`, `./git`, `./glob`, `./crawl`, `./archive`, `./text`, `./testing` and the rest are
  unchanged.
- **These 108 names left the `@vibe-agent-toolkit/utils` root barrel for
  `@vibe-agent-toolkit/utils/io`**, with the same signatures and behaviour. Change the import
  specifier; nothing else changes: `applyTreePlan`, `applyTreePlanOrLeftover`, `assertLocalChain`, `ASSET_REFERENCE_UNREADABLE_CODE`, `ASSET_REFERENCE_UNRESOLVED_CODE`, `canonicalPath`, `COPY_LINK_ESCAPES_SOURCE_CODE`, `CopyLinkEscapesSourceError`, `copyRegularFile`, `copyTree`, `createSymlink`, `createSymlinkAsync`, `DIRECTORY_WALK_REVISITED_CODE`, `DirectorySpellingIndex`, `DirectoryWalkRevisitedError`, `direntKindFollowing`, `direntKindFollowingSync`, `disposeTempDir`, `disposeTempDirAfterFailure`, `disposeTempDirSync`, `dynamicImportPath`, `ensureTimingDirectory`, `entryIdentities`, `exceedsDecodableLength`, `fileContentHash`, `fillPathSpellings`, `fillRealpaths`, `findConfigFile`, `findNodeWorkspaceRoot`, `findProjectRoot`, `followedKind`, `followedKindSync`, `followedRealpath`, `followedRealpathSync`, `followedStat`, `followedStatSync`, `FollowedWalk`, `fsBoundary`, `FsLookupCache`, `GIT_SPAWNS_ENV`, `HOST_PATH_FLAVOR`, `isInsideByIdentity`, `isLinkChainRefusedError`, `isParkedTreeEntry`, `isTreeChangeResidue`, `isUnderRoot`, `isWithinUnder`, `makeDirectoryUnder`, `MAX_DECODABLE_BYTES`, `mkdirSyncReal`, `NON_ABSOLUTE_ANY_PLATFORM_RE`, `NON_BARE_SPECIFIER_RE`, `normalizedTmpdir`, `normalizePath`, `normalizeTimingDirectory`, `openForReading`, `pathPresent`, `pathSpellingFrom`, `planTreeChanges`, `proveTreeReadable`, `readDecodableBytes`, `readRegularFile`, `readTextContent`, `readTextContentSync`, `readTimingProcess`, `realpathNative`, `realpathNativeSync`, `realpathRowFrom`, `REDUCE_OUTCOMES_ENV`, `refuseEscapingLinks`, `refuseSharedTempState`, `renameFileAtomic`, `replaceFile`, `requireConfirmedAbsent`, `requireFollowedStat`, `requireFollowedStatSync`, `requireTestScratch`, `resetProjectRootCaches`, `resolveAssetReference`, `resolveFromImportMeta`, `sameEntry`, `spellingWalkRoot`, `symlinkCapability`, `TEMP_DIR_OUTSIDE_TMPDIR_CODE`, `TEST_USER_STATE_UNDER`, `transientRefusalClause`, `TREE_CLEANUP_INCOMPLETE_CODE`, `TREE_DEST_HOLDS_SOURCE_CODE`, `TREE_DEST_NOT_OWNED_CODE`, `TREE_DEST_OCCUPIED_CODE`, `TREE_DESTS_OVERLAP_CODE`, `TREE_ROLLBACK_INCOMPLETE_CODE`, `TREE_SOURCE_HOLDS_DEST_CODE`, `treeChain`, `treeContainment`, `TreeRollbackIncompleteError`, `untrustedLinkRefusal`, `untrustedTextRefusal`, `VAT_CACHE_DIR_ENV`, `win32FoldedName`, `withoutPlaceKindSnapshot`, `withPlaceKindSnapshot`, `withTempDir`, `withWalkPlaceKindSnapshot`, `WORK_COUNTERS_ENV`, `WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE`, `writeFileUnder`, `writeTimingDump`. The types that left the root barrel for `@vibe-agent-toolkit/utils/io` with them, again with the same shapes: `AbsenceCause`, `ApplyOptions`, `ApplyOutcome`, `ApplyResult`, `ComponentMatch`, `ConfirmationContext`, `ConfirmationProbe`, `Containment`, `CopyOnto`, `CopyRegularFileOptions`, `CopyTreeOptions`, `EntryContainment`, `EntryKind`, `EntrySameness`, `FileContents`, `FilenameMatch`, `FollowedPathKind`, `FsBoundary`, `FsRoots`, `Identity`, `LinkContainmentCheck`, `LinkPolicy`, `Ownership`, `OwnershipVerdict`, `PathProbe`, `PathSpelling`, `PathSpellingRequest`, `PathSpellingTable`, `PlannedAction`, `PlannedChange`, `PresenceMode`, `ProveTreeReadableOptions`, `RealpathFault`, `RealpathRow`, `RealpathTable`, `SymlinkCapability`, `TempDirOutcome`, `TimingProcess`, `TreeChange`, `TreeChangeWarning`, `TreeFill`, `TreePlan`, `TreeRollbackStranded`, `TreeWalkOptions`, `VerifiedPrefix`.
- **`@vibe-agent-toolkit/utils/testing` no longer exports `createSymlink`, `createSymlinkAsync`,
  `symlinkCapability` or the type `SymlinkCapability`.** Their one home is
  `@vibe-agent-toolkit/utils/io`; import them from there.
- **`detachGitEnv`, `errnoError` and `INHERITED_GIT_ENV` left the `@vibe-agent-toolkit/utils` root
  barrel.** They were on both the root and `./testing`; their one home is now
  `@vibe-agent-toolkit/utils/testing`. Import them from there.
- **`fsFaultOf` and `isPathAbsentError` are imported from `@vibe-agent-toolkit/utils`, and
  `TextTooLargeError` from `@vibe-agent-toolkit/utils/text`, not from `./io`.** The old `./fs` also
  exported them; `./io` does not. The types `DecodedText`, `EncodingSource`, `TextEncoding` and
  `TextProvenance` are on `./text` only likewise.
- **`contentAnswer` and `foldsCase` are now imported from `@vibe-agent-toolkit/utils/io`**
  (they were on `@vibe-agent-toolkit/utils/fs`).
- **The cache-root exports moved from `@vibe-agent-toolkit/resources` to
  `@vibe-agent-toolkit/utils/io`**, with the same signatures: `vatCacheRoot`,
  `vatLinkCacheDirectory`, `markVatCacheRoot`, `recogniseVatCacheRoot`, `VAT_CACHE_TAG_FILE` and
  the type `CacheRootRecognition`.
- **Two env-name constants moved to `@vibe-agent-toolkit/utils/io`**, with the same values:
  `INVENTORY_CRAWL_ENV` (was exported from `@vibe-agent-toolkit/claude-marketplace`) and
  `EXTENT_SOURCE_ENV` (was exported from `@vibe-agent-toolkit/resources`).
- **The skill-test process helpers moved from `@vibe-agent-toolkit/utils/skill-test` to
  `@vibe-agent-toolkit/utils/process`**, with the same signatures: `applyDeclaredEnv`,
  `buildForwardedEnv`, `formatForwardedEnvLine`, `isProtectedName`, `protectedEnvNames`,
  `AuthPreflightError`, `probeAuthStatus`, `resolveAuth`, `assembleClaudeArgs`,
  `killAllActiveClaudeChildren`, `spawnHeadlessClaude`, `detectInvocationFromTranscript` and
  `parseStreamJsonTranscript`, together with their option and result types.
- **The `@vibe-agent-toolkit/utils/eslint` fixers insert `@vibe-agent-toolkit/utils/io`** for
  `no-os-tmpdir`, `no-fs-mkdirSync`, `no-fs-realpathSync`, `no-bare-dynamic-import-path` and
  `no-url-pathname-for-fs`. A consumer that passes its own `safeModule` is unaffected.

### Added

- **`@vibe-agent-toolkit/utils/io` also exports the `vat` command line's env-name constants**, with
  the same values they had inside the CLI: `CACHE_ENV`, `PROJECTION_STORE_ENV`,
  `VALIDATE_DEBUG_FACTS_ENV`, `TEST_EVICT_REDUCE_BEFORE_COPY_ENV`,
  `TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV`, `TEST_EVICT_ROW_SET_BEFORE_VALUES_ENV`,
  `TEST_EVICT_ROW_SET_ENV`, `TEST_FAIL_REDUCE_WRITE_ENV` and `TEST_TREE_HASH_FILE_ENV`, plus the new
  `PARSE_TIMING_SPLIT_ENV`, which replaces a private constant of the same value.
