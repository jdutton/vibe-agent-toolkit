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

export { mkdirSyncReal, mkdirSyncRealAs, normalizedTmpdir, normalizePath } from './io/fs/path-io.js';
export * from './io/resolve/module-path.js';
export * from './io/fs/path-containment.js';
export * from './io/fs/dirent-following.js';
export {
  exceedsDecodableLength,
  MAX_DECODABLE_BYTES,
  readDecodableBytes,
  readTextContent,
  readTextContentSync,
} from './io/fs/text-file.js';
export * from './io/resolve/asset-reference.js';
export { resolvePackage } from './io/resolve/primitives.js';
export { libraryCall } from './io/library/primitives.js';
export { modelCacheDirectory } from './io/place/primitives.js';
export { fsBoundary } from './io/fs/fs-boundary.js';
export { type DirectoriesWatch, watchDirectories, type WatchDirectoriesOptions } from './io/fs/watch.js';
export { requireConfirmedAbsent, type ConfirmationContext, type ConfirmationProbe } from './io/fs/confirmed-absent.js';
export { entryPresentAs, pathPresent, type PresenceMode } from './io/fs/path-present.js';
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
export { refuseSharedTempState, requireTestScratch } from './io/fs/test-scratch-guard.js';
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
  renameFileAtomicAs,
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
export { isLinkChainRefusedError } from './errors/link-chain-refused.js';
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

// The content-decoding limits; the DECISION about what the bytes say, its error and its types are pure and live on `./text`.
export {
  markVatCacheRoot,
  recogniseVatCacheRoot,
  VAT_CACHE_TAG_FILE,
  vatCacheRoot,
  vatLinkCacheDirectory,
  type CacheRootRecognition,
} from './io/fs/cache-root.js';

// The fs primitives: node:fs operations counted and classified by place (`io/place`), and
// `outside`, every operation with a required purpose for calls outside the root. The narrow lint
// rules read this subpath, and a member of `outside`, as `node:fs` itself (`fs-binding-scan.cjs`),
// so a following stat, a raw mkdir or a tree removal taken from here is judged at its call.
export {
  changeDirectory,
  chmod,
  currentDirectory,
  existsSync,
  homeDirectory,
  lstat,
  lstatSync,
  mkdir,
  mkdirSync,
  mkdtemp,
  openFile,
  openForReading,
  openForReadingSync,
  opendirNamesSync,
  operatorUserName,
  outside,
  readdir,
  readdirSync,
  readFile,
  readFileSync,
  readlink,
  readlinkSync,
  realpath,
  realpathSync,
  rename,
  rm,
  rmdir,
  rmSync,
  stat,
  statSync,
  symlink,
  symlinkSync,
  tempDirectoryName,
  unlink,
  unlinkSync,
  writeFile,
  writeFileSync,
  type CountedFile,
  type CountedReader,
  type CountedReaderSync,
  type ListOptions,
  type PlainList,
  type PlainStat,
  type StatOptions,
  type SymlinkType,
  type WriteOptions,
} from './io/fs/primitives.js';
export type { IoPurpose } from './io/place/purposes.js';
