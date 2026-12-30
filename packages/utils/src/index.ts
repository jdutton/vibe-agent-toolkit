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
 * `./io` (filesystem, content reads, VAT environment names), `./crawl`, `./git`, `./process`,
 * `./yaml`. Reachability is the criterion, not the import a module happens to write.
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
export * from './path-core.js';
// The Dirent classifiers a walk uses instead of a bare isFile()/isDirectory().
export * from './dirent-kind.js';

// THE content-decoding seam: bytes to text, in one place. `decodeTextContent` is
// pure and also reachable from the dependency-free `./text` entry; the two
// file-reading wrappers need `node:fs` and are on `./io`. Other routes from
// bytes to text — `buf.toString('utf-8')`, `new TextDecoder()`,
// `readFile(p, 'utf-8')` — are a lint error under `local/no-raw-text-decode`
// WHERE IT IS REGISTERED (this package's `src` and `resources`' `src`); the rest
// of the repo is a migration ledger in `eslint.config.js`, not a covered claim.
export * from './text-content.js';
// THE one way a message shows text it did not write: `shownName` (quoted) and `visibleText`.
export * from './shown-text.js';
// A URL a person gave, for a message, a name or a record: without its login or query.
export { hideUrlSecrets, loginCannotBePlaced, shownUrl } from './shown-url.js';

// Errno classification and the fs-fault error.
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
  isRetryableShortageError,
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
// The one fold for "are these two names one entry on some volume".
export { foldedSegment } from './name-fold.js';
// Faults raised while a failure was being handled, recorded beside it (never on its cause chain).
export { recordSuppressedFault, suppressedFaultsOf } from './errors/suppressed-faults.js';

// Zod type introspection (version-agnostic)
export * from './zod-introspection.js';

// Skill target resolution (cross-platform flat skill install paths)
export * from './skill-targets.js';

// Glob pattern helpers (isGlob, staticGlobBase, globMagicRemainder)
export * from './glob/glob-pattern.js';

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
// A string cut from a file's text, copied where a record that outlives the file is made of it.
export { ownCopy } from './own-copy.js';

export { memoized } from './memoized.js';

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
// sites are in this package, so it is not exported. The `io.*` counters are counted only by the
// io primitives; a worker hands its io to its parent with each reply (`worker-io.ts`).
export {
  countWork,
  forbiddenWorkCountPolicy,
  forbidWorkCounting,
  IO_COUNTER_NAMES,
  readWorkCounters,
  WORK_COUNTER_NAMES,
  WORK_COUNTER_ROLES,
  withWorkPhase,
  workCountsObserved,
  type ForbiddenWorkCountPolicy,
  type GitSpawn,
  type GitSpawnDump,
  type IoCounter,
  type IoIntent,
  type IoIntentEntry,
  type IoIntentList,
  type LoggedGitSpawn,
  type WorkCounter,
  type WorkCounterDump,
  type WorkCounterRole,
} from './work-counters.js';
// The exit writer of these counts and of the io times, outside io so the counting core imports no io module.
export { installExitDumps } from './exit-dumps.js';
