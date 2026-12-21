/**
 * @vibe-agent-toolkit/utils/io
 *
 * The one entry for everything that touches the filesystem, resolves a path against it, reads a
 * file's text or hash, or names a VAT environment variable. Everything here reaches Node builtins
 * and is therefore Node-only, but it reaches no third-party package: this entry resolves with
 * zero dependencies installed.
 *
 * Directory crawling is `./crawl`, git is `./git`, child processes are `./process` and archives are
 * `./archive`; none of them is re-exported here.
 *
 * For pure path-string manipulation that needs none of that, import
 * `@vibe-agent-toolkit/utils/path` instead — it is dramatically cheaper.
 */

export * from './io/fs/path-io.js';
export * from './io/resolve/module-path.js';
export * from './io/fs/path-containment.js';
export * from './io/fs/dirent-following.js';
export * from './io/fs/text-file.js';
export * from './io/resolve/asset-reference.js';
export { fsBoundary } from './io/fs/fs-boundary.js';
export { requireConfirmedAbsent, type ConfirmationContext, type ConfirmationProbe } from './io/fs/confirmed-absent.js';
export { pathPresent, type PresenceMode } from './io/fs/path-present.js';
export {
  assertLocalChain,
  type FollowedPathKind,
  followedKind,
  followedKindSync,
  followedRealpath,
  followedRealpathSync,
  followedStat,
  followedStatSync,
  realpathNative,
  realpathNativeSync,
  requireFollowedStat,
  requireFollowedStatSync,
  withoutPlaceKindSnapshot,
  withPlaceKindSnapshot,
  withWalkPlaceKindSnapshot,
} from './io/fs/link-following.js';
export type { FsBoundary, FsRoots } from './io/fs/fs-boundary.js';
export {
  DirectorySpellingIndex,
  FsLookupCache,
  fillPathSpellings,
  fillRealpaths,
  pathSpellingFrom,
  realpathRowFrom,
  spellingWalkRoot,
  transientRefusalClause,
} from './io/fs/fs-utils.js';
export type {
  AbsenceCause,
  ComponentMatch,
  FilenameMatch,
  PathProbe,
  PathSpelling,
  PathSpellingRequest,
  PathSpellingTable,
  RealpathFault,
  RealpathRow,
  RealpathTable,
  VerifiedPrefix,
} from './io/fs/fs-utils.js';
export * from './io/fs/project-utils.js';
export { createSymlink, createSymlinkAsync, symlinkCapability, type SymlinkCapability } from './io/fs/symlink.js';
export { refuseSharedTempState, requireTestScratch, TEST_USER_STATE_UNDER } from './io/fs/test-scratch-guard.js';
export * from './io/fs/file-hash.js';
export {
  applyTreePlan,
  applyTreePlanOrLeftover,
  COPY_LINK_ESCAPES_SOURCE_CODE,
  copyRegularFile,
  copyTree,
  CopyLinkEscapesSourceError,
  DIRECTORY_WALK_REVISITED_CODE,
  DirectoryWalkRevisitedError,
  disposeTempDir,
  disposeTempDirAfterFailure,
  disposeTempDirSync,
  entryIdentities,
  FollowedWalk,
  isLinkChainRefusedError,
  HOST_PATH_FLAVOR,
  isInsideByIdentity,
  isParkedTreeEntry,
  isTreeChangeResidue,
  planTreeChanges,
  proveTreeReadable,
  readRegularFile,
  makeDirectoryUnder,
  refuseEscapingLinks,
  renameFileAtomic,
  replaceFile,
  writeFileUnder,
  sameEntry,
  TEMP_DIR_OUTSIDE_TMPDIR_CODE,
  TREE_CLEANUP_INCOMPLETE_CODE,
  TREE_DEST_HOLDS_SOURCE_CODE,
  TREE_DEST_NOT_OWNED_CODE,
  TREE_DEST_OCCUPIED_CODE,
  TREE_DESTS_OVERLAP_CODE,
  TREE_ROLLBACK_INCOMPLETE_CODE,
  TREE_SOURCE_HOLDS_DEST_CODE,
  treeChain,
  treeContainment,
  TreeRollbackIncompleteError,
  untrustedTextRefusal,
  untrustedLinkRefusal,
  isWithinUnder,
  win32FoldedName,
  withTempDir,
  WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE,
} from './io/fs/tree-change/index.js';
export type {
  ApplyOptions,
  ApplyOutcome,
  ApplyResult,
  CopyOnto,
  CopyRegularFileOptions,
  CopyTreeOptions,
  EntryContainment,
  EntryKind,
  EntrySameness,
  FileContents,
  Identity,
  LinkContainmentCheck,
  LinkPolicy,
  Ownership,
  OwnershipVerdict,
  PlannedAction,
  PlannedChange,
  ProveTreeReadableOptions,
  TempDirOutcome,
  TreeChange,
  TreeChangeWarning,
  TreeFill,
  TreePlan,
  TreeRollbackStranded,
  TreeWalkOptions,
} from './io/fs/tree-change/index.js';
export * from './io/env.js';
export {
  ensureTimingDirectory,
  normalizeTimingDirectory,
  readTimingProcess,
  type TimingProcess,
  writeTimingDump,
} from './io/fs/timing-dump.js';

// The one case probe, and the content-hash identity for an input outside git content.
export { foldsCase } from './io/fs/case-rule.js';
export { contentAnswer } from './io/fs/content-answer.js';

// The content-decoding limits and error; the DECISION about what the bytes say is pure and lives on `./text`.
export { TextTooLargeError } from './text-content.js';
export type { DecodedText, EncodingSource, TextEncoding, TextProvenance } from './text-content.js';
export { fsFaultOf, isPathAbsentError } from './errors/errno-table.js';
export {
  markVatCacheRoot,
  recogniseVatCacheRoot,
  VAT_CACHE_TAG_FILE,
  vatCacheRoot,
  vatLinkCacheDirectory,
  type CacheRootRecognition,
} from './io/fs/cache-root.js';
