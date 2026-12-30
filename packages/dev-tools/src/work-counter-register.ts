/**
 * Each `accepted, counted` row of the hazard register, keyed by its line number,
 * mapped to the counters that count it ({@link COUNTED_COST_ROWS}) or to the
 * unbuilt mechanism whose counter waits on it ({@link UNCOUNTED_COST_ROWS}).
 * The change that builds a mechanism adds its counter and moves its row.
 */

import { IO_COUNTER_NAMES, type IoCounter, type WorkCounter } from '@vibe-agent-toolkit/utils';

/** The register, repo-relative. */
export const HAZARD_REGISTER_PATH = 'docs/architecture/fact-extractors-hazard-register.md';

/** The status prefix that marks a counted cost row. */
export const COUNTED_STATUS_PREFIX = 'accepted, counted';

/** Register line number to the counters that count that row. */
export const COUNTED_COST_ROWS: Readonly<Record<number, readonly [WorkCounter, ...WorkCounter[]]>> = {
  30: [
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
  ],
  58: ['skillText.storeMiss', 'skillText.noStore', 'skillText.storeUnopened', 'skillText.outsideRoot'],
  60: ['store.reads.extent', 'store.reads.blob'],
  61: ['store.rows.decoded.persistent'],
  79: ['extent.derived', 'extent.served', 'blob.storeServed', 'harness.pairsDerived'],
  90: ['rowSet.rows.decoded'],
  104: ['resolve.tsconfig.configs', 'resolve.tsconfig.waves', 'resolve.tsconfig.entriesListed'],
  105: [
    'resolve.ts.configs', 'resolve.ts.files', 'resolve.ts.references', 'resolve.ts.hosts',
    'resolve.ts.outputMapBuilds', 'resolve.ts.outputMapEntries', 'resolve.ts.modeStandIns',
  ],
  139: ['hydration.rows.written', 'hydration.rows.copied'],
  143: ['parse.cache.hit', 'parse.dispatched', 'parse.redispatched'],
  152: ['parse.refused.keyDetermined', 'parse.refused.inputCap.read', 'parse.refused.inputCap.dispatch'],
  196: ['schema.files.read', 'dataSchema.verdicts.served', 'dataSchema.verdicts.computed'],
  199: ['resolve.tsconfig.declared'],
};

/** I10's own term for the store's write side, which no counted row restates. */
const I10_STORE_WRITES = 'I10 "store writes included"';

/** What the content-hashing counters baseline: two rows whose mechanisms are unbuilt. */
const UNBUILT_REHASH_BASELINE = 'the baseline for the unbuilt stat memo and racy re-hash rows';

/** What the disk-read, key and registry counters answer to: an enforced decision, not a cost row. */
const ONCE_PER_FILE =
  'rule 4 of the content-identity decision (content-keying-and-git.md), enforced by work-counters-validate.system.test.ts';

/** What the row-set counters no counted row names answer to. */
const ROW_SET_TIER =
  "the row-set tier's shared proofs (cold, warm, one-file edit, eviction, not demanded: every row-set counter zero in a run naming no row-set relation), enforced by the data-rows system tests; no cost row yet";

/** What the counters of an adopter's maps answer to. */
const MAPS_RUN = 'zero in a run whose statements reach no map, enforced by maps-in-a-run.integration.test.ts, and in one the store serves, by stored-maps.integration.test.ts; each distinct content once a map in one that maps files, enforced by the MAPPED_SEED of work-counter-seeds.ts; no cost row yet';

/** What the counters of an adopter's reduces answer to. */
const REDUCES_RUN = 'zero in a run whose statements reach no reduce, and one each however many statements reach it, enforced by reduces-in-a-run.integration.test.ts and the REDUCED_SEED of work-counter-seeds.ts; no cost row yet';

/**
 * What every io counter answers to: the primitives' counting table, proved per primitive, not a cost row.
 */
const IO_PRIMITIVES_COUNTED =
  "one count per operation and one place per operation the utils io primitives make, each primitive's counters pinned by PRIMITIVE_COUNTERS and proved against a hostile tree in io-primitives-count.integration.test.ts; no cost row";

/** Every io counter, declared rowless for the one reason they share. */
const IO_COUNTERS_WITHOUT_A_ROW = Object.fromEntries(
  IO_COUNTER_NAMES.map((name) => [name, IO_PRIMITIVES_COUNTED]),
) as Readonly<Record<IoCounter, string>>;

/**
 * Each counter no counted row names, with what it answers to instead. With
 * {@link COUNTED_COST_ROWS}, every counter is accounted for exactly once.
 */
export const COUNTERS_WITHOUT_A_COUNTED_ROW: Readonly<Partial<Record<WorkCounter, string>>> = {
  'store.rows.decoded.repeated':
    'one reader per stored row per process: a row decoded twice from one store file while it is open, asserted zero in every arm of work-counters-validate.system.test.ts and work-counters-validate-edit.system.test.ts (expectNoRowDecodedTwice); no cost row, since any is a defect',
  'store.reads.useStampLost':
    "a served extent read whose recency stamp SQLite refused (contention, a read-only file, a full disk, an I/O error): the read still serves and the tree keeps its previous use, so eviction may age it early; reported only, no cost row",
  'store.writes.persistent': I10_STORE_WRITES,
  'store.rows.written.persistent': I10_STORE_WRITES,
  'hydration.writes': "one per hydration that wrote a relation; whole-relation hydration is counted by its rows, not its writes.",
  'statement.explained': 'the schema-introspection row\'s cost, an enforced row, not a counted cost',
  'store.miss.refusedPairs': 'the store-miss row, an enforced row, not a counted cost',
  'parse.refused.load': 'load-dependent, bounded by I8; reported only',
  'parse.cache.written':
    "the parse cache's write side as reported (a worker killed after writing but before replying goes uncounted), which validate's checks overlap reads as its post-spawn parent writes (resource-scanning-and-caching.md 3.7b); no cost row",
  'content.hashed': UNBUILT_REHASH_BASELINE,
  'content.hashedBytes': UNBUILT_REHASH_BASELINE,
  'content.read': ONCE_PER_FILE,
  'content.gitRead':
    'rule 4 of the content-identity decision: a git member is read by its object id for each lane that asks once no read of it is in flight, never held; the reads of a run are stated exactly by work-counter-seeds.ts and the data-rows, ts-rows and skill-text counter tests; no cost row',
  'content.gitSized': ONCE_PER_FILE,
  'fs.stat': ONCE_PER_FILE,
  'fs.lstat':
    'the link-chain walk and the realization lstat, counted by syscall: per path, the components walked below the root plus one per link hop, enforced by relation per phase in validate-in-process-cost.system.test.ts and work-counters-skill-review.system.test.ts',
  'registry.built': ONCE_PER_FILE,
  'registry.admitted': ONCE_PER_FILE,
  'git.calls': 'I10 git calls; git is no longer pinned, so no cost row restates them',
  'git.snapshots':
    "the git tree snapshots taken, a memo miss in gitTreeSnapshot; the parent's snapshot count on a written miss (spec 1.3), enforced by git-snapshot-count.integration.test.ts; no cost row",
  'git.listings':
    "the warm run's listability check (GitCrawlSource.assertListable), one ignored-side untracked listing per warm run served its extent from the store that demands git content; the cold crawl's prune listings are counted by git.calls alone; no cost row",
  'resolve.tsconfig.reachesOutsideGit':
    "the tsconfig step's TSCONFIG_REACHES_OUTSIDE_GIT condition rows, one per literal files or include entry naming a path outside git content: an answer's size, not a cost; equal to those rows in tsconfig-rows-counters.system.test.ts; no cost row",
  'rowSet.extracted': ROW_SET_TIER,
  'rowSet.storeServed': ROW_SET_TIER,
  'rowSet.refused': ROW_SET_TIER,
  'checks.gate.rows.read':
    "the tier rows validate's checks overlap gate reads to judge its members, summed per member (a content key several members share counts once per member), kept off every store counter so the overlapped and sequential runs count alike, but for the shared tier read when no crawled member reads the tier (resource-scanning-and-caching.md 3.7b); no cost row",
  'collection.matchers.compiled':
    'one compile per collection per holder of the config (registry, MIME resolver, scoped filter), never per file matched, and one per collection declaring `dataSchema` per claim-decider build (a listing\'s narrowing, the registry\'s population filter, data routing, the registry\'s claim decider for membership and validation); enforced by collection-matcher.test.ts; no cost row',
  'map.modulesLoaded': MAPS_RUN,
  'map.filesMapped': MAPS_RUN,
  'reduce.modulesLoaded': REDUCES_RUN,
  'reduce.run': REDUCES_RUN,
  'dataSchema.claimed':
    "files a crawl admitted by a claim alone, counted once in ResourceRegistry.populationFrom (the one site the listing and the stored lane both pass through); zero for a project with no `dataSchema`; enforced by `population-claims.integration.test.ts` and `collection-data-schema.integration.test.ts`; no cost row",
  'dataSchema.extracted':
    "row sets the validate lane extracted for a dataSchema collection, one per claimed file from the run's one read of it; zero for a project with no `dataSchema`; enforced by `collection-data-schema.integration.test.ts`, `collection-data-validation.test.ts` and the work-counter seeds; no cost row",
  'dataSchema.validated':
    "file-and-claim verdicts computed; zero for a project with no `dataSchema`; enforced by `collection-data-schema.integration.test.ts`, `collection-data-validation.test.ts` and the work-counter seeds; no cost row",
  'dataSchema.verdicts.written':
    "verdicts a run computed and handed to its store's reduce tier to file, one per distinct (row set, schema set) pair, counted once the write resolved: writes requested, not rows inserted (a key another writer filed first is re-stamped and still counted); zero with the store off; enforced by `stored-data-verdicts.test.ts`, `collection-data-schema.integration.test.ts` and `data-schema-verdicts.system.test.ts`; no cost row, since each is a computed verdict the cost row already counts",
  'dataSchema.verdicts.unstorable':
    "computed verdicts never filed because their stored form would not read back equal (a non-finite param), so they compute every run; enforced by `stored-data-verdicts.test.ts`; no cost row, since each is a computed verdict the cost row already counts",
  ...IO_COUNTERS_WITHOUT_A_ROW,
};

/** A counted cost row whose counter waits on its mechanism. */
export interface UncountedCostRow {
  /** The mechanism the cost comes from. */
  readonly mechanism: string;
  /** Always `unbuilt`: a built mechanism is counted, never listed here. */
  readonly status: 'unbuilt';
}

/** Register line number to the unbuilt mechanism whose cost that row accepts. */
export const UNCOUNTED_COST_ROWS: Readonly<Record<number, UncountedCostRow>> = {
  45: { mechanism: 'start-time probe', status: 'unbuilt' },
  50: { mechanism: 'code identity', status: 'unbuilt' },
  66: { mechanism: 'lease claim', status: 'unbuilt' },
  76: { mechanism: 'leases and pinned bytes', status: 'unbuilt' },
  77: { mechanism: 'stat memo', status: 'unbuilt' },
  140: { mechanism: 'lens', status: 'unbuilt' },
  141: { mechanism: 'racy re-hash', status: 'unbuilt' },
  160: {
    mechanism: "worker round trip (measured by the lab's parse-facet tier row, not a work counter)",
    status: 'unbuilt',
  },
};

/**
 * The register lines whose status column starts with {@link COUNTED_STATUS_PREFIX}.
 *
 * @param register - The register's text
 * @returns Their 1-based line numbers, ascending
 */
export function countedRegisterRows(register: string): number[] {
  return register
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => line.startsWith('|') && statusCell(line).startsWith(COUNTED_STATUS_PREFIX))
    .map(({ number }) => number);
}

/**
 * The work counters a register row's status cell names in backticks, in the order named.
 *
 * @param register - The register's text
 * @param row - A register line number
 * @param counters - Every counter name
 * @returns The names in that row's status cell that are counters
 */
export function countersNamedInStatus(register: string, row: number, counters: readonly string[]): string[] {
  const status = statusCell(register.split('\n')[row - 1] ?? '');
  return [...status.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '').filter((name) => counters.includes(name));
}

/**
 * A table row's second cell, trimmed — the register's status column.
 *
 * @param line - One table row
 * @returns The status, or `''` for a row with fewer cells
 */
function statusCell(line: string): string {
  return (line.split('|')[2] ?? '').trim();
}
