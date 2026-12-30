/**
 * Deterministic work counters: how much work a vat process did, counted at the
 * code sites that do it.
 *
 * Wall time says a command is slow and moves with the machine; a count of rows
 * decoded, extents derived or git processes started does not. The fact-extractor
 * ADR (`docs/architecture/fact-extractors.md`, I10) gates the warm path on these
 * counts rather than on milliseconds, and this module is the one contract they
 * are counted through. Nothing here gates anything: it counts, and the lab's
 * `work` facet reads the counts.
 *
 * This is the pure counting core: it imports no io module, so every io
 * primitive can count through it without an import cycle. The exit dump that files the
 * counts is `exit-dumps.ts`, outside io, and reads them through the internal hooks
 * below ({@link observeWorkCounts}, {@link installGitSpawnLog},
 * {@link readWorkCountersByPhase}, {@link readIoIntent}, {@link resetWorkCounterState}).
 *
 * ## One contract
 *
 * - The name set is closed ({@link WORK_COUNTER_NAMES}); a count against any
 *   other name throws, and the lab's strict schema derives its names from the
 *   same tuple.
 * - Counting is always on. `WORK_COUNTERS_ENV` decides only whether the
 *   process writes a dump at exit.
 * - `n` is required and must be a count: a negative or non-integer `n` throws,
 *   so a site cannot quietly subtract or record a fraction.
 * - {@link countWork} counts every counter but two families: `git.calls`, counted only by
 *   {@link countGitSpawn}, and the io family, counted only by the io module.
 *
 * ## The io family
 *
 * {@link IO_COUNTER_NAMES} counts the I/O the utils io module performs, one count per
 * operation, at the primitive that performs it (`io/<area>/primitives.ts`), whether the
 * operation succeeds or throws; the byte counters count the bytes actually moved. Primitives
 * count through the internal {@link countIo}, never through {@link countWork}, which refuses
 * an io name at compile time and at run time.
 *
 * - Per operation: `io.fs.*` (the filesystem), `io.process.spawns`, `io.process.threads` (started),
 *   `io.process.outputs` (calls of `writeOutput`), `io.net.requests`,
 *   `io.resolve.calls`, `io.import.dynamic`, `io.sqlite.opens` (databases opened, in memory ones too),
 *   `io.library.calls` (calls into a library whose native code does I/O no other counter sees).
 * - Beside a request, no operation of its own: `io.net.requests.loopback` or
 *   `io.net.requests.remote`, by the host as written, and `io.net.redirects`, one per redirect
 *   followed. `io.net.requests` counts every request made: each redirect, retry and answer to a login challenge.
 * - Per place: `io.place.*`, one per operation, by the place the operation touched: the place
 *   classifier's answer (`io/place/classify.ts`), or `io.place.git` by construction for the git
 *   primitives. A thread start, a `writeOutput` and a database in memory touch no place, and count none.
 * - Intent: `io.place.unintended` (an ordinary call outside the root) and
 *   `io.place.purposeMismatch` (a purpose call outside its purpose's places), counted by
 *   {@link noteIntent}, which also keeps, while the counts are observed, a count and the first
 *   {@link IO_INTENT_PATHS_KEPT} paths per entry point for the dump ({@link readIoIntent}).
 *
 * What the family does not count, by design:
 *
 * - The classifier counts for counting only, and its known gaps skew counters, never answers:
 *   (a) an unwalked read through a link in the root that leads out counts as inside; (b) a path
 *   spelled in neither of the root's spellings (case, 8.3 short names, a third link path) counts
 *   as outside; (c) `isUnderRoot` calls the root itself outside, the classifier calls it inside;
 *   (d) a git-tracked file read from disk counts as root; (e) VAT packages in other
 *   `node_modules` count as host, and other programs' temp files count as vatState.
 * - Library I/O inside the io module is counted once at its edge, per call, not per operation
 *   the library makes (`@vibe-validate/git`, `which`, `adm-zip`, Node's resolver; `proxy-agent`'s
 *   own request to a proxy, and its download of a PAC file, are part of the one request). A child
 *   process's own I/O counts once, as its `io.process.spawns`; objects read through an open git
 *   `cat-file` child add no io counter.
 * - What a statement of an open database reads and writes: its time is in the io timing dump alone, so
 *   timing a run moves no counter.
 * - Environment reads and writes, `os.homedir()` and the temp root's name read process state and
 *   are not counted; a path built from them is classified when a later primitive acts on it.
 * - stderr, the console and `process.stdout`, which most documents go through, are the run's answer,
 *   not an input, and are not counted; a `writeOutput` is, for its time.
 * - The io family counts beside, never instead of, the purpose counters (`fs.stat`, `fs.lstat`,
 *   `content.read`, `schema.files.read`, `parse.refused.inputCap.read`): those answer "which
 *   layer read", `io.*` "how much I/O".
 *
 * ## Threads
 *
 * The code never asks `isMainThread`: unit tests run in threads and an adopter
 * may embed VAT in a worker of its own, so the main thread is not where counting
 * belongs. Instead a thread whose work is counted elsewhere says so —
 * `parse-worker.ts` calls {@link forbidWorkCounting} at startup, because its
 * parent counts every job it dispatches and settles. A count after that is a
 * site counting on the wrong side of the boundary: it is reported once on
 * stderr and dropped, never thrown into an adopter's run. No environment
 * variable changes that. A test that wants the throw turns it on through
 * `__throwOnForbiddenWorkCountForTest` on `./testing`, and because that flag is
 * per thread, the thread that starts a worker hands it over: it reads
 * {@link forbiddenWorkCountPolicy} and the worker passes what it was given to
 * {@link forbidWorkCounting}.
 *
 * The worker's own I/O is still the run's I/O, so a worker also calls
 * {@link deferIoCounting}: its io counts go to a per-thread tally instead (never "forbidden"),
 * every reply carries {@link takeIoTally}'s drain, and the parent adds it with
 * {@link settleIoTally}. A worker killed before it replied loses the tally it had not sent, so
 * the io counters are a lower bound on the run's I/O, exact when no worker died mid-job. A
 * deferring thread keeps no intent lists: it writes no dump of its own, and its intent counts
 * reach the parent in the tally.
 */

import { toForwardSlash } from './path-core.js';

/**
 * The io family, in dump order: the last entries of {@link WORK_COUNTER_NAMES}, counted only by
 * the io module ({@link countIo}, {@link noteIntent}) or settled from a worker's tally
 * ({@link settleIoTally}). What each counts, and what none counts: the module header.
 */
export const IO_COUNTER_NAMES = [
  'io.fs.stat',
  'io.fs.lstat',
  'io.fs.readdir',
  'io.fs.realpath',
  'io.fs.readlink',
  'io.fs.access',
  'io.fs.open',
  'io.fs.reads',
  'io.fs.readBytes',
  'io.fs.writes',
  'io.fs.writtenBytes',
  'io.fs.mkdir',
  'io.fs.remove',
  'io.fs.rename',
  'io.fs.symlink',
  'io.fs.chmod',
  'io.process.spawns',
  'io.process.threads',
  'io.process.outputs',
  'io.net.requests',
  'io.net.requests.loopback',
  'io.net.requests.remote',
  'io.net.redirects',
  'io.net.bytes',
  'io.resolve.calls',
  'io.import.dynamic',
  'io.sqlite.opens',
  'io.library.calls',
  'io.place.git',
  'io.place.root',
  'io.place.package',
  'io.place.vatInstall',
  'io.place.vatState',
  'io.place.host',
  'io.place.network',
  'io.place.unclassified',
  'io.place.unintended',
  'io.place.purposeMismatch',
] as const;

/** One io counter's name. */
export type IoCounter = (typeof IO_COUNTER_NAMES)[number];

/**
 * A thread's io counts not yet in any counter ({@link deferIoCounting}): only the counters it
 * counted, each a positive count. What a parse worker's every reply carries.
 */
export type IoTally = Readonly<Partial<Record<IoCounter, number>>>;

/**
 * Every work counter, in dump order. Closed: a new counter is a new entry here,
 * and the lab's schema follows from this tuple. The io family ({@link IO_COUNTER_NAMES}) closes it.
 *
 * `store.*` counts the file-backed fact store a warm run reads and writes:
 * `store.reads.extent` one per `FactStore.readExtent` (a miss included, since
 * the manifest was read), `store.reads.blob` one per `FactStore.readBlobFacts`
 * that asked for at least one key, `store.reads.useStampLost` one per served extent
 * read whose recency stamp SQLite refused (the read still served; the tree keeps its
 * previous use), and `store.rows.decoded.persistent` the rows
 * either decoded or an extent write read back, `store.rows.decoded.repeated` those this process decoded before;
 * `hydration.*` counts loading the per-run run database a query's SQL runs on,
 * which I10 does not bound: one write per hydration that filled a relation, and
 * the rows of the relations the run's statements name, inserted (`hydration.rows.written`)
 * or copied from the store or joined inside SQLite (`hydration.rows.copied`). `statement.explained`
 * counts every `EXPLAIN` the SQL gate prepares — one per gated statement, and
 * the four virtual-table reference reads each handle makes when it is opened.
 *
 * `blob.storeServed` counts the content keys a derivation serves from the stored blob
 * tier rather than extracting them; `harness.pairsDerived` counts the `(blob, harness)`
 * pairs the harness pass derives facts for, one per pair it derived, a refused or
 * unreadable pair not included. Together with the parse lookups they say what one
 * extent miss extracted and what it reused.
 *
 * `parse.cache.written` counts parse-cache entries whose write was reported, parent side only:
 * `ParseCache.setByKey`, and the pool's settlement of a worker's `stored` reply. A worker killed
 * after its entry reached the final path but before its reply arrived wrote an entry this does not
 * count, so it is a lower bound on the entries written, exact when no worker died mid-job.
 * `content.read` counts a member file's bytes read to be keyed (`readContentWithKey`),
 * one per read that returned bytes; a read refused at the input cap is
 * `parse.refused.inputCap.read` instead. `content.gitRead` counts an object's bytes read from git's
 * object store instead (`GitObjectReaders.read`), one per object returned, and `content.gitSized` an
 * object's size asked of it (`GitObjectReaders.size`), one per size returned. `registry.built` counts every resource
 * registry constructed, and `registry.admitted` every resource a registry admitted
 * from disk (a crawl or `addResource`), never one handed to `fromResources`.
 * The `fs.*` counters count syscalls on the admission path, each at its call,
 * and only there: `fs.stat` counts the registry's `stat` of each file it
 * prepares, a realization's followed `stat` of a link, and the warm
 * admission's readability probe (an open and a close, counted as the stat it
 * stands in for); `fs.lstat` counts a realization's own `lstat` of its path,
 * and every `lstat` the link-chain walk (`hostPlaceKind`) makes: per path, the
 * components walked below the root plus one per link hop followed. A direct
 * `stat` or `lstat` elsewhere is not counted. The one member read neither
 * sees is the skills lane's `readFileSync` of a file it scans
 * (`skill-text-lane.ts`), whose own `fstat` happens inside Node, uncounted.
 * Together they let a test pin rule 4 of "Decision: content identity is per
 * source" (docs/architecture/content-keying-and-git.md).
 *
 * `skillText.*` counts the skills lane's scans, once per (run, file) however many skills reach
 * the file. `storeMiss`: scanned from its text in a run with a store
 * (`ResourcePopulationSource.holdsStore`) because the source answered no stored document: on a hit,
 * the files the store does not cover; on a miss, the files the run's own derived population does
 * not cover (a miss answers from the rows it derived). `noStore`: scanned because the run has
 * no store (`vat audit`, the store off, or no run); never beside `storeMiss`. `storeUnopened`: once
 * per run at most, when the stored-document questions met a failure opening the store or building
 * the home population (a read-only cache, the store's lock held, git giving no answer); every scan
 * then is a `storeMiss`. `outsideRoot`: a question about a file outside the run's root, answered
 * nothing without opening the store, and also a `storeMiss` (or `noStore`) when scanned.
 *
 * `git.snapshots` counts `gitTreeSnapshot` memo misses, one per snapshot however many git
 * processes it starts.
 *
 * `git.listings` counts the git crawl's listability checks (`GitCrawlSource.assertListable`): one
 * ignored-side `ls-files --others --directory` listing, read for its stderr alone, run by a warm run
 * that is served its extent from the store and demands git content, so an unlistable directory
 * refuses. The cold crawl's own two prune listings are NOT counted here (each is already one
 * `git.calls`), so a cold run and a warm run that demands no git content both count zero, and a
 * warm run that demands it counts one per root (and again on the lane's one eviction retry).
 *
 * `resolve.tsconfig.*` counts the tsconfig resolve step's work, per run: `configs` the demanded
 * configs of each root's final answer, served from the store or computed (a served run counts them too);
 * `waves` the parse jobs dispatched (one per root per wave, the final one included; zero when the store
 * served every subject); `entriesListed` the git-content entries the step listed, once per root with a
 * demanded config (invoked or declared), whether or not a job is dispatched (a fully served run still
 * counts the listing); `reachesOutsideGit` the `TSCONFIG_REACHES_OUTSIDE_GIT` rows answered; `declared` every
 * `resources.typescript.configs` entry the data stage placed, under a root or outside every root,
 * once per run that runs the tsconfig step (zero for a run naming no TypeScript relation, which never
 * resolves an entry).
 *
 * `resolve.ts.*` counts the resolved import graph's step, per run: `configs` every demanded
 * config, served from the store or walked; `files` the config-file pairs walked (one per file per config); `references`
 * the module references resolved; `hosts` the module and type-reference resolution-cache pairs
 * created (one per config it walked, so a served config adds none; the step builds one resolution host per root); `outputMapBuilds` the output maps built (one per emitting demanded config) and
 * `outputMapEntries` their entries; `modeStandIns` the stand-in source files created to ask
 * TypeScript a file's module-ness or a reference's resolution mode.
 *
 * `reduce.<step>.*` counts the stored reduce, per step (`tsconfig`, `tsResolve`): `subjectsServed` the
 * demanded subjects answered from the store; `subjectsRecomputed` those computed instead, one reason
 * each: `recomputed.absent` (no stored candidate for this exact config text, so an edit is `absent`), `recomputed.changed` (a candidate existed and none held, a corrupt or tampered one included),
 * `recomputed.rootDependent` (the answer depends on the root) or `recomputed.storeOff`; the four sum
 * to `subjectsRecomputed`. `rootDependent.output`, `rootDependent.outsideQuestion` and
 * `rootDependent.absoluteInWrite` split `recomputed.rootDependent` by its first reason and sum to it (the resolve step has no
 * `outsideQuestion`: its outside questions are answered by rule and decide nothing);
 * `callsValidated` the recorded calls re-checked against the tree before a stored subject served.
 * `reduce.restampFailed` counts each reduce write that filed nothing and whose re-stamp of the keys
 * the run held did not land: the run still answers, and the failure does not fail it. A run writes
 * once per filing (the data stage's, and each validation's data-schema verdicts), so one run can
 * count it more than once.
 *
 * `checks.gate.rows.read` counts the tier rows the admission request reads for the checks overlap
 * gate, summed per member (resource-scanning-and-caching.md 3.7b).
 *
 * `collection.matchers.compiled` counts every collection whose include/exclude patterns are
 * compiled to a matcher (`compileCollectionMatcher`, the one place a collection's globs are
 * compiled): once per collection per holder of the config (a registry, a MIME resolver, a scoped
 * filter), never once per file matched.
 *
 * `rowSet.*` counts the row-set tier, only in a run whose statements name a row-set relation, a
 * derived relation a row-set instance produces or a map's table:
 * `rowSet.extracted` one per row set extracted from its bytes; `rowSet.storeServed` one per
 * row set the coverage read found stored (paths with the same bytes and variant share one row set); `rowSet.refused` one per routed pair that is
 * defective or refused; `rowSet.rows.decoded` the row-set rows decoded into JavaScript from the
 * store, head rows included. A copy counts in `hydration.rows.copied`, a repeat decode in
 * `store.rows.decoded.repeated`.
 *
 * `map.modulesLoaded` counts each adopter map whose module a run compiled and ran to read what it
 * declares; `map.filesMapped` each distinct content one map gave rows for. Both are 0 in a run whose
 * statements name no map's table, and in one the store serves all its maps' rows. A row set of a map
 * the store serves counts in `rowSet.storeServed`; one made anew counts here, never in `rowSet.extracted`.
 * `reduce.modulesLoaded` and `reduce.run` count each adopter reduce whose module a run loaded, and each it then ran, all
 * its roots as one. Both are 0 in a run whose statements reach no reduce.
 *
 * `dataSchema.verdicts.*` counts the validate lane's data-schema verdicts, one per distinct (row
 * set, schema set) pair asked, with the store on or off: `served` from the store, `computed` from
 * the rows. A pair the run refused (a parse limit, a changed file, a dead worker) is neither: its
 * refusal is no verdict. `written` counts the computed ones handed to the store to file, once the
 * write resolved: writes requested, not rows inserted (a verdict another writer filed first is
 * re-stamped and still counted); `unstorable` the computed ones never filed because their stored
 * form would not read back equal. `schema.files.read` counts each schema file the loader read.
 */
export const WORK_COUNTER_NAMES = [
  'store.rows.decoded.persistent',
  'store.rows.decoded.repeated',
  'store.reads.extent',
  'store.reads.blob',
  'store.reads.useStampLost',
  'store.writes.persistent',
  'store.rows.written.persistent',
  'hydration.writes',
  'hydration.rows.written',
  'hydration.rows.copied',
  'statement.explained',
  'extent.derived',
  'extent.served',
  'blob.storeServed',
  'harness.pairsDerived',
  'store.miss.refusedPairs',
  'parse.cache.hit',
  'parse.cache.written',
  'parse.dispatched',
  'parse.redispatched',
  'parse.refused.keyDetermined',
  'parse.refused.inputCap.read',
  'parse.refused.inputCap.dispatch',
  'parse.refused.load',
  'content.hashed',
  'content.hashedBytes',
  'content.read',
  'content.gitRead',
  'content.gitSized',
  'fs.stat',
  'fs.lstat',
  'registry.built',
  'registry.admitted',
  'skillText.storeMiss',
  'skillText.noStore',
  'skillText.storeUnopened',
  'skillText.outsideRoot',
  'git.calls',
  'git.snapshots',
  'git.listings',
  'resolve.tsconfig.configs',
  'resolve.tsconfig.waves',
  'resolve.tsconfig.entriesListed',
  'resolve.tsconfig.reachesOutsideGit',
  'resolve.tsconfig.declared',
  'resolve.ts.configs',
  'resolve.ts.files',
  'resolve.ts.references',
  'resolve.ts.hosts',
  'resolve.ts.outputMapBuilds',
  'resolve.ts.outputMapEntries',
  'resolve.ts.modeStandIns',
  'reduce.tsconfig.subjectsServed',
  'reduce.tsconfig.subjectsRecomputed',
  'reduce.tsconfig.recomputed.absent',
  'reduce.tsconfig.recomputed.changed',
  'reduce.tsconfig.recomputed.rootDependent',
  'reduce.tsconfig.recomputed.storeOff',
  'reduce.tsconfig.rootDependent.output',
  'reduce.tsconfig.rootDependent.outsideQuestion',
  'reduce.tsconfig.rootDependent.absoluteInWrite',
  'reduce.tsconfig.callsValidated',
  'reduce.tsResolve.subjectsServed',
  'reduce.tsResolve.subjectsRecomputed',
  'reduce.tsResolve.recomputed.absent',
  'reduce.tsResolve.recomputed.changed',
  'reduce.tsResolve.recomputed.rootDependent',
  'reduce.tsResolve.recomputed.storeOff',
  'reduce.tsResolve.rootDependent.output',
  'reduce.tsResolve.rootDependent.absoluteInWrite',
  'reduce.tsResolve.callsValidated',
  'reduce.restampFailed',
  'checks.gate.rows.read',
  'collection.matchers.compiled',
  'rowSet.extracted',
  'rowSet.storeServed',
  'rowSet.refused',
  'rowSet.rows.decoded',
  'map.modulesLoaded',
  'map.filesMapped',
  'reduce.modulesLoaded',
  'reduce.run',
  'dataSchema.claimed',
  'dataSchema.extracted',
  'dataSchema.validated',
  'dataSchema.verdicts.served',
  'dataSchema.verdicts.computed',
  'dataSchema.verdicts.written',
  'dataSchema.verdicts.unstorable',
  'schema.files.read',
  ...IO_COUNTER_NAMES,
] as const;

/**
 * What a thread that forbids counting does with a count: report it once and
 * drop it (production), or throw (a test that turned the throw on).
 */
export type ForbiddenWorkCountPolicy = 'report' | 'throw';

/** One work counter's name. */
export type WorkCounter = (typeof WORK_COUNTER_NAMES)[number];

/**
 * Which process wrote a dump. `wrapper` is the context-detecting `vat` binary
 * that spawns the CLI; `cli` is the CLI itself, where the work happens.
 */
export const WORK_COUNTER_ROLES = ['wrapper', 'cli'] as const;

/** One {@link WORK_COUNTER_ROLES} entry. */
export type WorkCounterRole = (typeof WORK_COUNTER_ROLES)[number];

/** What one io entry point noted of one intent kind ({@link noteIntent}). */
export interface IoIntentList {
  /** Every note of the kind at the entry point while the counts were observed. */
  readonly count: number;
  /** The first {@link IO_INTENT_PATHS_KEPT} paths noted, in order. */
  readonly paths: readonly string[];
}

/** One io entry point's intent notes, both kinds present. */
export interface IoIntentEntry {
  readonly unintended: IoIntentList;
  readonly purposeMismatch: IoIntentList;
}

/**
 * The dump's intent lists ({@link readIoIntent}): by io entry point (the primitive's export name,
 * `outside.`-prefixed for a purpose call), one entry per entry point that noted any. `{}` when none did.
 */
export type IoIntent = Readonly<Record<string, IoIntentEntry>>;

/** The two intent kinds {@link noteIntent} takes. */
type IoIntentKind = keyof IoIntentEntry;

/** How many paths {@link noteIntent} keeps per entry point and kind. */
export const IO_INTENT_PATHS_KEPT = 20;

/** One process's dump: no version field — the reader's strict schema decides what it reads. */
export interface WorkCounterDump {
  readonly pid: number;
  readonly role: WorkCounterRole;
  readonly counters: Readonly<Record<WorkCounter, number>>;
  /**
   * The same counts split by the phase they were counted in ({@link withWorkPhase}),
   * one entry per phase that ran; work outside every phase is in `counters` only.
   */
  readonly phases: Readonly<Record<string, Readonly<Record<WorkCounter, number>>>>;
  /** The io intent lists ({@link readIoIntent}); always present, `{}` when nothing was noted. */
  readonly ioIntent: IoIntent;
}

/**
 * One git process a VAT process started, counted as one `git.calls` ({@link countGitSpawn}).
 *
 * - `runGit`: one `git <args>` (`runGit`, `runGitBytes`), run in `cwd`.
 * - `snapshot`: one `getGitTreeSnapshot` from `@vibe-validate/git`, which starts several git
 *   processes of its own (`rev-parse`, `add --all` into a temporary index, `ls-files -s`,
 *   `write-tree`); `args` is empty, because they are not VAT's to name.
 * - `objectReader`: one long-lived `git cat-file --batch-command` (`openGitObjectReaders`), run at
 *   the repository root, or on a git before 2.36 one `--batch-check` for sizes and one `--batch` for
 *   bytes; each answers every ask of its kind at that root until it is retired or closed.
 */
export interface GitSpawn {
  readonly via: 'runGit' | 'snapshot' | 'objectReader';
  readonly args: readonly string[];
  /** Where it ran; the log records it forward-slashed ({@link toForwardSlash}). */
  readonly cwd: string;
}

/** A {@link GitSpawn} as the log records it: with the phase it ran in, `null` outside every phase. */
export interface LoggedGitSpawn extends GitSpawn {
  readonly phase: string | null;
}

/** One process's git spawn log, as `GIT_SPAWNS_ENV` files it. */
export interface GitSpawnDump {
  readonly pid: number;
  readonly role: WorkCounterRole;
  readonly spawns: readonly LoggedGitSpawn[];
}

/** Each counter's slot in {@link counts}. */
const SLOT = new Map<string, number>(WORK_COUNTER_NAMES.map((name, slot) => [name, slot]));

/** The io family, for a membership test. */
const IO_COUNTERS: ReadonlySet<string> = new Set(IO_COUNTER_NAMES);

/** The intent counter each kind counts. */
const INTENT_COUNTER: Readonly<Record<IoIntentKind, IoCounter>> = {
  unintended: 'io.place.unintended',
  purposeMismatch: 'io.place.purposeMismatch',
};

/** The counts, one slot per {@link WORK_COUNTER_NAMES} entry. Per thread, as every module state is. */
const counts = new Float64Array(WORK_COUNTER_NAMES.length);

/** Each phase's counts, by phase name, in the order the phases first ran. */
const phaseCounts = new Map<string, Float64Array>();

/** The phase counting now, if any ({@link withWorkPhase}). */
let currentPhase: Float64Array | null = null;

/** The name of {@link currentPhase}, for the git spawn log. */
let currentPhaseName: string | null = null;

/**
 * Every git process this thread started, in order ({@link countGitSpawn}), while
 * {@link spawnLogInstalled}: a process with no log holds no details, so nothing grows for its life.
 */
const gitSpawns: LoggedGitSpawn[] = [];

/** Whether {@link installGitSpawnLog} installed the git spawn log. */
let spawnLogInstalled = false;

/** Set by {@link forbidWorkCounting}: this thread's work is counted by another. */
let forbidden = false;

/** What {@link forbidWorkCounting} said to do with a count here. */
let forbiddenPolicy: ForbiddenWorkCountPolicy = 'report';

/** Whether this thread has already reported a forbidden count. Once per thread. */
let reportedForbidden = false;

/** Set only by {@link __throwOnForbiddenWorkCountForTest}: threads this one starts throw on a count. */
let throwOnForbidden = false;

/** See {@link workCountsObserved}. */
let countsObserved = false;

/** Set by {@link deferIoCounting}: this thread's io counts go to {@link ioTally}. */
let ioDeferred = false;

/** This thread's io counts not yet taken ({@link takeIoTally}), while {@link ioDeferred}. */
const ioTally = new Map<IoCounter, number>();

/** The intent notes by entry point, in the order the entry points first noted ({@link noteIntent}). */
const ioIntent = new Map<string, { unintended: { count: number; paths: string[] }; purposeMismatch: { count: number; paths: string[] } }>();

/**
 * Count `n` units of work against one counter.
 *
 * @param counter - Which counter; never `git.calls`, which only {@link countGitSpawn} counts, and
 *   never an io counter, which only the io module counts
 * @param n - How many: a non-negative integer, never defaulted
 * @throws RangeError for a name outside {@link WORK_COUNTER_NAMES}, for
 *   `git.calls` or an io counter (an untyped caller), or for an `n` that is not a count; Error for
 *   a count on a thread that forbids counting with the `throw` policy
 */
export function countWork(counter: Exclude<WorkCounter, 'git.calls' | IoCounter>, n: number): void {
  if ((counter as WorkCounter) === 'git.calls') throw new RangeError("'git.calls' is counted by countGitSpawn, which names the spawn");
  if (IO_COUNTERS.has(counter)) throw new RangeError(`'${counter}' is counted by the io module`);
  add(counter, n);
}

/**
 * INTERNAL to the io module (on no barrel). Count `n` io operations, bytes or places against one
 * io counter: into this thread's counters, or into its tally while it defers
 * ({@link deferIoCounting}), where a forbidden thread's io count is never reported.
 *
 * @param counter - Which io counter
 * @param n - How many: a non-negative integer
 * @throws RangeError for a name outside {@link IO_COUNTER_NAMES} or an `n` that is not a count;
 *   Error as {@link countWork} for a forbidden, non-deferring thread with the `throw` policy
 */
export function countIo(counter: IoCounter, n: number): void {
  if (!IO_COUNTERS.has(counter)) throw new RangeError(`'${String(counter)}' is not an io counter`);
  assertCount(counter, n);
  if (!ioDeferred) {
    add(counter, n);
    return;
  }
  if (n > 0) ioTally.set(counter, (ioTally.get(counter) ?? 0) + n);
}

/**
 * INTERNAL to the io module (on no barrel). Note one io call whose place its intent did not
 * expect: count its intent counter ({@link countIo}) and, while this thread's counts are
 * observed and land here (not deferred), keep it in the entry point's list for the dump.
 *
 * @param kind - `unintended` (an ordinary call outside the root) or `purposeMismatch` (a purpose
 *   call outside its purpose's places)
 * @param entryPoint - The primitive's export name, `outside.`-prefixed for a purpose call
 * @param path - The path acted on, as the classifier saw it
 */
export function noteIntent(kind: IoIntentKind, entryPoint: string, path: string): void {
  countIo(INTENT_COUNTER[kind], 1);
  if (ioDeferred || forbidden || !workCountsObserved()) return;
  let entry = ioIntent.get(entryPoint);
  if (entry === undefined) {
    entry = { unintended: { count: 0, paths: [] }, purposeMismatch: { count: 0, paths: [] } };
    ioIntent.set(entryPoint, entry);
  }
  const list = entry[kind];
  list.count += 1;
  if (list.paths.length < IO_INTENT_PATHS_KEPT) list.paths.push(path);
}

/**
 * INTERNAL (on no barrel), for the dump. This thread's intent lists ({@link noteIntent}).
 *
 * @returns A snapshot, `{}` when nothing was noted
 */
export function readIoIntent(): IoIntent {
  return Object.fromEntries(
    [...ioIntent].map(([entryPoint, entry]) => [
      entryPoint,
      {
        unintended: { count: entry.unintended.count, paths: [...entry.unintended.paths] },
        purposeMismatch: { count: entry.purposeMismatch.count, paths: [...entry.purposeMismatch.paths] },
      },
    ]),
  );
}

/**
 * Send this thread's io counts to its tally instead of its counters, for its parent to settle
 * ({@link takeIoTally}, {@link settleIoTally}). Called once at a worker's startup, beside
 * {@link forbidWorkCounting}: an io count here is then never "forbidden".
 */
export function deferIoCounting(): void {
  ioDeferred = true;
}

/**
 * Drain this thread's io tally ({@link deferIoCounting}): what a worker's reply carries.
 *
 * @returns The counts since the last take, only counters with a positive count; `{}` when none
 * @throws Error on a thread that never deferred: its io is in its own counters, and is nobody else's
 */
export function takeIoTally(): IoTally {
  if (!ioDeferred) throw new Error('this thread never deferred its io, so there is none to take');
  const taken = Object.fromEntries(ioTally) as IoTally;
  ioTally.clear();
  return taken;
}

/**
 * Add a tally another thread took ({@link takeIoTally}) into this thread's counters and its
 * current phase. Checked whole before any of it is added, so a bad tally adds nothing.
 *
 * @param tally - What the other thread sent, unchecked
 * @throws TypeError when `tally` is not a plain object; RangeError for a key that is not an io
 *   counter or a value that is not a count
 */
export function settleIoTally(tally: unknown): void {
  if (typeof tally !== 'object' || tally === null || Array.isArray(tally)) {
    throw new TypeError(`an io tally must be an object, not ${tally === null ? 'null' : typeof tally}`);
  }
  const entries = Object.entries(tally);
  for (const [counter, n] of entries) {
    if (!IO_COUNTERS.has(counter)) throw new RangeError(`io tally key '${counter}' is not an io counter`);
    if (typeof n !== 'number') throw new RangeError(`io tally '${counter}' was given a ${typeof n}, not a count`);
    assertCount(counter, n);
  }
  for (const [counter, n] of entries) add(counter as IoCounter, n as number);
}

/**
 * Whether anything will read this thread's counts, so work kept only to be counted (the store's
 * record of every row it decoded, the io intent lists) costs nothing when no reader observes. Set
 * by the dump's install, an in-process read, a test reset, or the global the
 * repo's shared vitest setup sets, which imports no package. Gated
 * work done before the first read is not kept: the parse-timing dump turns the ledger on mid-run,
 * from its read.
 *
 * @returns True when anything observes this thread's counts
 */
export function workCountsObserved(): boolean {
  return countsObserved || (globalThis as { __vatWorkCountsObserved?: unknown }).__vatWorkCountsObserved === true;
}

/**
 * INTERNAL (on no barrel), for the dump's install: from now on something reads this thread's counts
 * ({@link workCountsObserved}).
 */
export function observeWorkCounts(): void {
  countsObserved = true;
}

/**
 * INTERNAL (on no barrel), for the dump's install: from now on {@link countGitSpawn} logs each
 * spawn's details ({@link readGitSpawns}).
 */
export function installGitSpawnLog(): void {
  spawnLogInstalled = true;
}

/**
 * Count one git process (`git.calls`) and, when the spawn log is installed ({@link installGitSpawnLog}),
 * log it: what it ran, where, and in which phase. The one way `git.calls` is counted, so every
 * counted spawn is one a log could name.
 *
 * @param spawn - The process, every field stated
 * @throws As {@link countWork} does
 */
export function countGitSpawn(spawn: GitSpawn): void {
  add('git.calls', 1);
  // Every logged directory forward-slashed here, whichever site spelled it (a caller's, or
  // `runGit`'s `process.cwd()` fallback, native on Windows).
  if (!forbidden && spawnLogInstalled) gitSpawns.push({ via: spawn.via, args: [...spawn.args], cwd: toForwardSlash(spawn.cwd), phase: currentPhaseName });
}

/**
 * Refuse an `n` that is not a count.
 *
 * @param counter - Which counter, for the message
 * @param n - The value given
 * @throws RangeError for a negative or non-integer `n`
 */
function assertCount(counter: string, n: number): void {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`work counter '${counter}' was given ${String(n)}, which is not a non-negative integer`);
  }
}

/**
 * The body of {@link countWork}, {@link countIo} and {@link settleIoTally}, for any counter.
 *
 * @param counter - Which counter
 * @param n - How many
 */
function add(counter: WorkCounter, n: number): void {
  const slot = SLOT.get(counter);
  if (slot === undefined) throw new RangeError(`'${String(counter)}' is not a work counter`);
  assertCount(counter, n);
  if (forbidden) {
    const finding = `work counter '${counter}' counted on a thread that forbids work counting (its parent counts this work)`;
    if (forbiddenPolicy === 'throw') throw new Error(finding);
    if (!reportedForbidden) {
      reportedForbidden = true;
      process.stderr.write(`vat: ${finding}; not counted\n`);
    }
    return;
  }
  counts[slot] = (counts[slot] ?? 0) + n;
  if (currentPhase !== null) currentPhase[slot] = (currentPhase[slot] ?? 0) + n;
}

/**
 * Attribute every count `work` makes to a named phase as well as to the process.
 *
 * Phases are sequential: a phase opened inside another replaces it for its
 * duration and restores it after, so an orchestrator that awaits one phase
 * before the next attributes each count to exactly one phase. Counting stays on
 * either way; the phase only adds a split to the dump.
 *
 * @param phase - The phase's name, as the dump reports it
 * @param work - The phase's work
 * @returns Whatever `work` returned
 */
export async function withWorkPhase<T>(phase: string, work: () => Promise<T>): Promise<T> {
  let slots = phaseCounts.get(phase);
  if (slots === undefined) {
    slots = new Float64Array(WORK_COUNTER_NAMES.length);
    phaseCounts.set(phase, slots);
  }
  const outer = currentPhase;
  const outerName = currentPhaseName;
  currentPhase = slots;
  currentPhaseName = phase;
  try {
    return await work();
  } finally {
    currentPhase = outer;
    currentPhaseName = outerName;
  }
}

/**
 * One slot array as a record, every counter present.
 *
 * @param slots - Counts by slot
 * @returns Counts by name
 */
function countsOf(slots: Float64Array): Record<WorkCounter, number> {
  return Object.fromEntries(WORK_COUNTER_NAMES.map((name, slot) => [name, slots[slot] ?? 0])) as Record<
    WorkCounter,
    number
  >;
}

/**
 * This thread's counts, every counter present, zeros included.
 *
 * @returns A snapshot; later counts do not change it
 */
export function readWorkCounters(): Readonly<Record<WorkCounter, number>> {
  countsObserved = true;
  return countsOf(counts);
}

/**
 * INTERNAL (on no barrel), for the dump. This thread's counts per phase ({@link withWorkPhase}).
 *
 * @returns A snapshot, one entry per phase that has run
 */
export function readWorkCountersByPhase(): Readonly<Record<string, Readonly<Record<WorkCounter, number>>>> {
  return Object.fromEntries([...phaseCounts].map(([phase, slots]) => [phase, countsOf(slots)]));
}

/**
 * Declare that this thread's work is counted by another thread — see the
 * module header. Called once at a worker's startup.
 *
 * @param policy - What a count here does: what the starting thread's
 *   {@link forbiddenWorkCountPolicy} said, handed over at the worker's start
 */
export function forbidWorkCounting(policy: ForbiddenWorkCountPolicy): void {
  forbidden = true;
  forbiddenPolicy = policy;
}

/**
 * What a thread this one starts should do with a count, once it forbids
 * counting: `throw` only after a test called `__throwOnForbiddenWorkCountForTest`
 * here, so the throw reaches across the thread boundary it guards.
 *
 * @returns The policy to hand the new thread
 */
export function forbiddenWorkCountPolicy(): ForbiddenWorkCountPolicy {
  return throwOnForbidden ? 'throw' : 'report';
}

/**
 * This thread's git spawn log ({@link countGitSpawn}).
 *
 * @returns A snapshot; later spawns do not change it
 */
export function readGitSpawns(): readonly LoggedGitSpawn[] {
  return [...gitSpawns];
}

/**
 * INTERNAL (on no barrel), for the test reset (`__resetWorkCountersForTest` on `./testing`, which
 * also takes back the dump's exit writes). Zero every counter, the tally and the intent lists; lift
 * a {@link forbidWorkCounting}, a {@link deferIoCounting} and the test throw; uninstall the git
 * spawn log; mark the counts observed.
 */
export function resetWorkCounterState(): void {
  counts.fill(0);
  phaseCounts.clear();
  currentPhase = null;
  currentPhaseName = null;
  gitSpawns.length = 0;
  spawnLogInstalled = false;
  forbidden = false;
  forbiddenPolicy = 'report';
  reportedForbidden = false;
  throwOnForbidden = false;
  ioDeferred = false;
  ioTally.clear();
  ioIntent.clear();
  countsObserved = true;
}

/**
 * TEST ONLY. Make every thread this one starts from now on throw on a count
 * once it forbids counting ({@link forbiddenWorkCountPolicy}), so a test
 * catches a site counting on the wrong side of a thread boundary. Lifted by
 * {@link resetWorkCounterState}.
 */
export function __throwOnForbiddenWorkCountForTest(): void {
  throwOnForbidden = true;
}
