/**
 * @vibe-agent-toolkit/utils
 * Core shared utilities with no dependencies on other packages
 *
 * Utilities are added as needed by other packages, not speculatively.
 *
 * **A module that brings a third-party dependency belongs on a subpath, not
 * here.** This entry has ~245 in-repo importers plus published adopters, and
 * every one of them pays for the whole graph reachable from it — a bundler that
 * cannot tree-shake a dependency (a CJS package, or one reached through
 * `new URL(..., import.meta.url)`) inlines it into every consumer that touched
 * a path helper. The domains that carry weight each have their own entry:
 * `./crawl`, `./git`, `./process`, `./skill-test`, `./yaml`.
 * `./skill-test` is there for a *transitive* reason rather than a direct one —
 * it declares no dependency itself, but spawning a headless agent goes through
 * `./process`, which reaches `which` and (because `safeExecSync` refuses `git`
 * and delegates) `@vibe-validate/git`. Reachability is the criterion, not the
 * import a module happens to write.
 *
 * The rule is enforced, not merely stated: `test/subpath-purity.test.ts` asserts
 * this entry's reachable third-party set by equality, so a dependency arriving
 * here — directly or transitively, through any module below — turns that row red
 * and has to be an argued edit rather than an unnoticed one.
 */

// The base of every error VAT throws on purpose; `code` is what a catch
// block dispatches on, never `message`.
export * from './errors/vat-error.js';
export { RAG_DATABASE_UNREADABLE_CODE, RAG_INDEX_EMPTY_CODE } from './errors/rag-index-empty.js';
// The code and the one-entry predicate alone: the archive readers are on `./archive` (they load
// `tar` and `adm-zip`), and a refusal map, or a lane that skips one member, needs only these.
export { ARCHIVE_ENTRY_UNREADABLE_CODE, ARCHIVE_REFUSED_CODE, isArchiveEntryReadRefusal, placeOf as archiveEntryPlace } from './archive/entries.js';
// The code alone: its error class is on `./crawl`, and the CLI's refusal map needs only the code.

// Cross-platform path utilities
export * from './path-utils.js';
// The filesystem-backed containment verdict every delete/copy/uninstall sink asks.
export * from './path-containment.js';
// The Dirent classifiers a walk uses instead of a bare isFile()/isDirectory().
export * from './dirent-kind.js';

// THE content-decoding seam: bytes to text, in one place. `decodeTextContent` is
// pure and also reachable from the dependency-free `./text` entry; the two
// file-reading wrappers need `node:fs` and are also on `./fs`. Other routes from
// bytes to text — `buf.toString('utf-8')`, `new TextDecoder()`,
// `readFile(p, 'utf-8')` — are a lint error under `local/no-raw-text-decode`
// WHERE IT IS REGISTERED (this package's `src` and `resources`' `src`); the rest
// of the repo is a migration ledger in `eslint.config.js`, not a covered claim.
export * from './text-content.js';
export * from './text-file.js';
// THE one way a message shows text it did not write: `shownName` (quoted) and `visibleText`.
export * from './shown-text.js';

// Asset reference resolution (paths + npm bare specifiers)
export * from './asset-reference.js';

// Filesystem utilities.
//
// Named rather than `export *` on purpose: `fs-utils.ts` holds internal members
// of the fill+judge pairs below — the per-directory index build, the table-key
// derivation — and a star re-export would publish each of them on this barrel
// the moment it was written. (The `./fs` subpath was already an explicit list
// and was never at risk.) The public surface is a decision, not a side effect of
// module layout.
//
// TWO materialized columns are published, both shaped fill-first-then-judge:
//
//   - path spellings — `fillPathSpellings` plus `pathSpellingFrom`. It judges a
//     WHOLE path, which is what a caller validating references needs: judging
//     only the basename hands every directory component back to the host
//     filesystem's own folding, so a link that resolves on macOS 404s on a
//     case-sensitive filesystem. The `DirectorySpellingIndex` underneath is
//     published too, for the lazy caller that cannot enumerate its targets up
//     front.
//   - realpaths — `fillRealpaths` (every canonicalization, once, up front) plus
//     `realpathRowFrom`.
//
// In both, the row lookup IS the judge: the row is the answer, so there is
// nothing left to keep internal.
//
// There is deliberately no one-call wrapper composing either pair: handed one, a
// caller with many paths loops over it, which reinstates the per-path `await` the
// pairs exist to remove.
//
// `PathSpellingTable` and `RealpathTable` — what the fills return and the judges
// consume — are the types a caller can name, as are `PathSpelling`,
// `PathSpellingRequest`, `ComponentMatch` and `FilenameMatch`, which a consumer
// receives and branches on.
//
// The cost of that decision, stated so it is not a surprise: a new *type* added
// to `fs-utils.ts` no longer reaches consumers automatically, and
// `barrel-exports.test.ts` pins runtime names only, so nothing will fail. The
// symptom is a type that cannot be imported, which surfaces the first time
// someone tries — not a silent break in existing code.
// The lookups themselves, plus the memo every fill shares.
export {
  FS_FAULT_ERRNOS_BY_CLASS,
  fsFaultOf,
  isAlreadyExistsError,
  isBrokenPipeError,
  isFileInTheWayError,
  isFinalPathUnanswerableError,
  isInvalidArgumentError,
  isNoSuchEntryError,
  isNotARegularFileError,
  isPathAbsentError,
  isProcessGoneError,
  isReadOnlyFilesystemError,
  isRenameContentionError,
  isSymlinkUnsupportedError,
  isTimedOutError,
  isUnresolvableLinkError,
  isWouldBlockError,
  LINK_CHAIN_REFUSED_CODE,
} from './errors/errno-table.js';
export type { FsFaultClass, FsFaultFacts } from './errors/errno-table.js';
export {
  assertUnresolvableLink,
  classifyFsFault,
  everywhere,
  FS_FAULT_CODE,
  FS_SIDES,
  FsFaultError,
  isCapacityFault,
  isFsFaultError,
  isLayoutFault,
  linkResolutionFault,
  refusedPathOf,
  sideWithin,
  SOURCE_ORIGINS,
  withFsFault,
  withFsFaultSync,
} from './errors/fs-fault.js';
export type { FsFaultContext, FsSide, SideOfPath, SourceOrigin } from './errors/fs-fault.js';
export { fsBoundary } from './errors/fs-boundary.js';
export { requireConfirmedAbsent, type ConfirmationContext, type ConfirmationProbe } from './errors/confirmed-absent.js';
export { pathPresent, type PresenceMode } from './errors/path-present.js';
// The one module that asks the kernel to follow a link, each call once the chain beneath `within` is read.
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
} from './link-following.js';
// The one fold for "are these two names one entry on some volume".
export { foldedSegment } from './name-fold.js';
// Faults raised while a failure was being handled, recorded beside it (never on its cause chain).
export { recordSuppressedFault, suppressedFaultsOf } from './errors/suppressed-faults.js';
export type { FsBoundary, FsRoots } from './errors/fs-boundary.js';
export { FsLookupCache, transientRefusalClause } from './fs-utils.js';
// The two fill+judge pairs, in the order the note above lists them, plus the
// lazy index a caller that cannot enumerate its targets up front reaches for.
export {
  DirectorySpellingIndex,
  fillPathSpellings,
  fillRealpaths,
  pathSpellingFrom,
  realpathRowFrom,
  spellingWalkRoot,
} from './fs-utils.js';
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
} from './fs-utils.js';

// Project root discovery (canonical: config → git → null).
// CLI-boundary use only — see docs/concepts/roots-and-config.md.
export * from './project-utils.js';

// The runtime half of `test-helpers.ts`: symlink creation with its host
// capability probe, and the git-environment detachment every child process
// needs. Named rather than `export *` because the SAME module also holds the
// fs-refusal fakes (`refuseSyncFs` and siblings), which are test scaffolding
// and reach adopters on the `./testing` subpath only. A published runtime
// barrel that carried them — eight such names, once — was the audit's finding,
// and an `export *` here is how they got in.
export {
  createSymlink,
  createSymlinkAsync,
  detachGitEnv,
  errnoError,
  INHERITED_GIT_ENV,
  symlinkCapability,
  type SymlinkCapability,
} from './test-helpers.js';

// Zod type introspection (version-agnostic)
export * from './zod-introspection.js';

// Skill target resolution (cross-platform flat skill install paths)
export * from './skill-targets.js';

// The fail-closed guard for user state in a test process
export { refuseSharedTempState, requireTestScratch, TEST_USER_STATE_UNDER } from './test-scratch-guard.js';

// Glob pattern helpers (isGlob, staticGlobBase, globMagicRemainder)
export * from './glob/glob-pattern.js';

// Filesystem hashing (sha256 of raw file bytes)
export * from './fs/file-hash.js';

// Tree-change primitive: entry identity (`sameEntry`) for the planner and uninstall; the
// readable-tree proof and the copy, with the two refusals a following walk raises.
// The planner and applier every destructive verb goes through, and the file helpers beside them.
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
} from './tree-change/index.js';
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
} from './tree-change/index.js';

export { parseWholeNumberAtLeast } from './numeric-args.js';

// THE reading of an environment variable as a boolean. One implementation
// because three switches each had their own `!== '0'` comparison and none of
// them turned off for `=false`.
export { parseEnvBoolean } from './env-flag.js';

// THE way to append an array to another: `push(...items)` overflows the call
// stack past ~125,000 items (`local/no-spread-push`).
export { appendAll } from './append-all.js';

// Ordered (`forEachInOrder`, `mapInOrder`, `everyInOrder`) and bounded-parallel
// (`mapWithConcurrency`, `mapConcurrentFailingInOrder`) async iteration — what
// replaces `await` in a loop, which `no-await-in-loop` refuses repo-wide — and
// `promised`, a synchronous body behind a Promise-shaped API.
export {
  everyInOrder,
  forEachInOrder,
  FS_CONCURRENCY,
  mapConcurrentFailingInOrder,
  mapInOrder,
  mapWithConcurrency,
  promised,
} from './in-order.js';

// Machine-independent string ordering for hashed/serialized output — never `localeCompare`.
export { compareCodeUnits } from './compare-code-units.js';

// A value shared by reference between readers: a write anywhere inside it throws.
export { deepFreeze } from './deep-freeze.js';

export { memoized } from './memoized.js';

// The VAT cache root's override, spelled once for the cache root and the test scratch.
export { VAT_CACHE_DIR_ENV } from './vat-cache-env.js';

// The crawl-timing seam: which contributor, stratum and fixpoint pass owns the
// time it takes to FIND documents.
//
// It lives HERE, at the bottom of the graph, because the work it measures is
// spread across four packages above this one — `resources` builds the registry,
// `agent-skills` walks the link graph, `claude-marketplace` enumerates an
// inventory, and `utils` itself initializes the `GitTracker` both crawlers
// consume. Both arms must record through ONE recorder or the two are not
// comparable, and only `utils` is beneath all of them. See the module header.
//
// Named rather than `export *`: the accumulator internals (`addEntry`,
// `keyOf`, `recordInheritedPass`) are not surface, and `timing-dump.ts` is
// plumbing shared with `resources`' package-internal `parse-timing.ts` — a star
// re-export would publish both the moment either grew a symbol.
export {
  CRAWL_BLOB_POPULATE_ID,
  CRAWL_CLOSURE_CONTRIBUTE_ID,
  CRAWL_CLOSURE_RESOLVE_ID,
  CRAWL_PASS_INSIDE,
  CRAWL_REGISTRY_ADMIT_ID,
  CRAWL_REGISTRY_ENUMERATE_ID,
  CRAWL_REGISTRY_ID_PREFIX,
  CRAWL_REGISTRY_RESOLVE_LINKS_ID,
  CRAWL_SHARED_GIT_TRACKER_ID,
  CRAWL_STORE_READ_ID,
  CRAWL_STORE_WRITE_ID,
  CRAWL_STRATA,
  CRAWL_WALKER_GITIGNORE_ID,
  CRAWL_WALKER_ID,
  crawlTimingStart,
  recordContributorInvocation,
  recordCrawlPass,
  recordRegistryPass,
  recordSharedPass,
  withContributorStratum,
  withOuterBracket,
  type CrawlDriverStratum,
  type CrawlStratum,
  type CrawlTimingDump,
  type CrawlTimingEntry,
  type CrawlTimingProcess,
} from './crawl-timing.js';
// The three `__*ForTest` seams of the same module are on `./testing`, not here.

// Deterministic work counters (ADR I10): counted at the code sites that do the
// work, always on, dumped per process when `VAT_WORK_COUNTERS` names a
// directory. Here, at the bottom of the graph, because `git-run.ts` and
// `git-snapshot.ts` count, and every package above counts through the same
// slots. The three `__*ForTest` seams are on `./testing`. A git process is counted only by
// `countGitSpawn`, which names it in the run's git spawn log (`VAT_GIT_SPAWNS`); the two spawn
// sites are in this package, so it is not exported.
export {
  countWork,
  forbiddenWorkCountPolicy,
  forbidWorkCounting,
  GIT_SPAWNS_ENV,
  installWorkCounterDump,
  readWorkCounters,
  REDUCE_OUTCOMES_ENV,
  WORK_COUNTER_NAMES,
  WORK_COUNTER_ROLES,
  WORK_COUNTERS_ENV,
  withWorkPhase,
  workCountsObserved,
  type ForbiddenWorkCountPolicy,
  type GitSpawn,
  type GitSpawnDump,
  type LoggedGitSpawn,
  type WorkCounter,
  type WorkCounterDump,
  type WorkCounterRole,
} from './work-counters.js';

// The on-disk plumbing both timing seams share. Exported because
// `resources`' `parse-timing.ts` is the other consumer and now sits a package
// away; nothing else should reach for it.
export {
  ensureTimingDirectory,
  normalizeTimingDirectory,
  readTimingProcess,
  type TimingProcess,
  writeTimingDump,
} from './timing-dump.js';
