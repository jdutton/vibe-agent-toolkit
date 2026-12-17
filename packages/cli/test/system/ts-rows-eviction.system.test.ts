/**
 * The `ts` instance under the row-set tier's budget, through the real CLI:
 *
 * - **Eviction between write and copy** (`VAT_TEST_EVICT_ROW_SET`, honoured only in a test process):
 *   the attempt retries once, re-extracting exactly the evicted row set, and answers as the unseeded
 *   run does; a second eviction refuses `PROJECTION_STORE_ROWS_EVICTED`.
 * - **Two instances, the default budget (spec D2):** a run naming `data__*` and `ts__*` together, at
 *   the store's default row-set budget, writes both instances' row sets cold and extracts nothing
 *   warm. That is the default-budget claim only: nothing is evicted at that budget, so the test
 *   cannot fail on the cross-instance mechanism, which `projection-row-set-stage-ts.test.ts` owns.
 *
 * - **Reduce-tier eviction between validation and copy** (`VAT_TEST_EVICT_REDUCE_BEFORE_COPY`, a test
 *   process only): a fully served `ts_import_targets` run whose first stored answer is evicted before its
 *   rows are read retries once with the reduce tier off. The retry answers as the unseeded run does, at exit
 *   0, with `reduce.*.recomputed.storeOff` equal to the demanded count; the unseeded control reads 0 there
 *   and serves every subject, so the case cannot pass without evicting. Listing the second attempt too
 *   changes nothing: the retry reads no reduce answer, so there is nothing to evict twice.
 * - **No graph demanded:** a run naming no `ts_*` or `tsconfig_*` relation moves no `reduce.*` counter and
 *   leaves `reduce_keys` empty (no load and no write; task 11's in-process case owns "no tier call").
 * - **Served runs publish the version:** `typescriptVersion` on a fully served run equals the cold run's.
 *
 * Each row-set eviction arm is cold: the first attempt extracts every pair, so a retry's one extra extraction
 * and one extra head decode are exactly the evicted row set's.
 */

import { DatabaseSync } from 'node:sqlite';

import { DEFAULT_ROW_SET_TIER_BUDGET_BYTES } from '@vibe-agent-toolkit/projection-sqlite';
import { safePath, WORK_COUNTER_NAMES, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_EVICT_REDUCE_BEFORE_COPY_ENV, TEST_EVICT_ROW_SET_ENV } from '../../src/utils/projection-store.js';
import {
  answeredRows,
  countedQuery,
  countersOf,
  DATA_CONFIG,
  DATA_RUN_COUNTERS,
  expectEvictedTwice,
  freshDataArm,
  ROUTED_PAIRS,
  ROW_SET_COUNTERS,
  rowSetLedgerByInstance,
  writeCleanCorpus,
  type CountedQuery,
} from '../helpers/data-rows.js';
import { storeFilesUnder } from '../helpers/projection-store-probe.js';
import { TS_RESOLVE_FILES } from '../helpers/ts-resolve-rows.js';
import { TS_ROUTED_PAIRS, writeTsCorpus } from '../helpers/ts-rows.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

import { createSuiteContext } from './test-common.js';

const context = createSuiteContext('vat-ts-rows-eviction-', import.meta.url);
/** The clean `ts` corpus beside the clean data corpus: both instances route files here. */
let cwd = '';
beforeAll(() => {
  context.setup();
  cwd = safePath.join(context.createTempDir(), 'corpus');
  writeCleanCorpus(cwd, DATA_CONFIG);
  writeTsCorpus(cwd, { config: DATA_CONFIG });
});
afterAll(() => context.cleanup());

/** Each `ts` row set's head row: a copy from the store. */
const TS_FILES_SQL = 'SELECT blob, variant, moduleSyntax, hasJsx FROM ts__files ORDER BY blob, variant';

/** Both instances' head rows in one statement, so one run demands both. */
const BOTH_SQL = "SELECT 'data' AS instance, blob, variant FROM data__files UNION ALL SELECT 'ts', blob, variant FROM ts__files ORDER BY 1, 2, 3";

/**
 * One cold run of `sql` naming the eviction seam's `attempts`, or none.
 *
 * @param sql - The statement
 * @param attempts - The attempts the seam evicts at, or undefined for the unseeded arm
 * @returns The run
 */
function coldRun(sql: string, attempts?: string): Promise<CountedQuery> {
  return countedQuery(context, cwd, freshDataArm(context, false), sql, attempts === undefined ? {} : { [TEST_EVICT_ROW_SET_ENV]: attempts });
}

describe('a ts row set evicted between write and copy', () => {
  it('once: one more extraction, one more head decode, the same rows', async () => {
    const unseeded = await coldRun(TS_FILES_SQL);
    const seeded = await coldRun(TS_FILES_SQL, '1');
    expect(answeredRows(unseeded)).toHaveLength(TS_ROUTED_PAIRS);
    expect(answeredRows(seeded)).toEqual(answeredRows(unseeded));
    const base = countersOf(unseeded.counters, DATA_RUN_COUNTERS);
    expect(base['rowSet.extracted'], 'the unseeded arm extracts every ts pair and no data pair').toBe(TS_ROUTED_PAIRS);
    expect(countersOf(seeded.counters, DATA_RUN_COUNTERS)).toEqual({
      ...base,
      'rowSet.extracted': base['rowSet.extracted'] + 1,
      // The retry's coverage read: every pair but the evicted one, still held by the run's reader.
      'rowSet.storeServed': TS_ROUTED_PAIRS - 1,
      'rowSet.rows.decoded': base['rowSet.rows.decoded'] + 1,
    });
  });

  it('twice: the retry refuses', async () => {
    expectEvictedTwice(await coldRun(TS_FILES_SQL, '1,2'));
  });
});

describe('data and ts demanded together, at the default row-set budget (spec D2)', () => {
  // Red, seeded once and reverted, with the budget lowered by a throwaway seam the CLI does not ship:
  // `data-stage.ts` writing each instance's row sets in a write of its own, with no other instance's
  // heads, at a budget derived from this cold run's ledger (data 6,484 bytes, ts 2,349; budget 7,658,
  // below the union and above each alone): the ts write evicted data row sets before their copy, the
  // cold run refused as evicted twice and the warm run extracted 4 and refused, 1 failure. Unseeded at
  // that budget, cold extracted 13 and warm 0. At the default budget nothing is evicted, so this test
  // stays green under that seed: it pins the default-budget claim, the seed pins the mechanism.
  it('at the default budget: cold writes both instances, warm extracts nothing for either', async () => {
    const arm = freshDataArm(context, false);
    const cold = await countedQuery(context, cwd, arm, BOTH_SQL);
    const pairs = ROUTED_PAIRS + TS_ROUTED_PAIRS;
    expect(answeredRows(cold)).toHaveLength(pairs);
    expect(cold.counters['rowSet.extracted'], 'the cold run extracts both instances').toBe(pairs);
    const ledger = rowSetLedgerByInstance(arm.cacheDir);
    expect(Object.fromEntries(Object.entries(ledger).map(([instance, share]) => [instance, share.sets]))).toEqual({ data: ROUTED_PAIRS, ts: TS_ROUTED_PAIRS });
    // Premise: the default budget is the one the run opened under, and the union fits it.
    expect(Object.values(ledger).reduce((sum, share) => sum + share.bytes, 0)).toBeLessThan(DEFAULT_ROW_SET_TIER_BUDGET_BYTES);

    const warm = await countedQuery(context, cwd, arm, BOTH_SQL);
    expect(answeredRows(warm)).toEqual(answeredRows(cold));
    expect(countersOf(warm.counters, [...ROW_SET_COUNTERS, 'store.rows.decoded.repeated'])).toEqual({
      'rowSet.extracted': 0,
      'rowSet.storeServed': pairs,
      'rowSet.refused': 0,
      'rowSet.rows.decoded': pairs,
      'store.rows.decoded.repeated': 0,
    });
  });
});

// ── The reduce tier ─────────────────────────────────────────────────────────

/** Every stored-reduce counter: the ones a run that demands no graph must leave at 0. */
const REDUCE_COUNTERS = WORK_COUNTER_NAMES.filter((name): name is Extract<WorkCounter, `reduce.${string}`> => name.startsWith('reduce.'));

/** The resolved graph, which demands the tsconfig step and then the resolve step. */
const GRAPH_SQL = 'SELECT config, path, ordinal, targetKind, target FROM ts_import_targets ORDER BY config, path, ordinal';

/** A committed resolve corpus, in its own directory. */
function graphCorpus(): string {
  const root = safePath.join(context.createTempDir(), 'graph-corpus');
  writeCorpus(root, TS_RESOLVE_FILES);
  commitTestFixture(root);
  return root;
}

/** How many `reduce_keys` rows the one store under `cacheDir` holds. */
function reduceKeyRows(cacheDir: string): number {
  const [file, ...others] = storeFilesUnder(cacheDir);
  if (file === undefined || others.length > 0) throw new Error(`expected one projection store under ${cacheDir}`);
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return (database.prepare('SELECT count(*) AS n FROM reduce_keys').get() as { n: number }).n;
  } finally {
    database.close();
  }
}

describe('a reduce-tier answer evicted between validation and copy', () => {
  // Reds, seeded once and reverted:
  // - The retry keeps the tier on (`reduceTier: 'on'` on attempt 2). Observed: `reduce.tsResolve.recomputed.storeOff`
  //   reads 0, where 16 are demanded (the retry misses the evicted key as `absent`, not as `storeOff`), the
  //   case listing the retry too is refused as evicted twice, and the mixed case (a row-set eviction on the
  //   first attempt, a reduce eviction on the retry) reads `storeOff` 0 as well. A correct build runs every retry with the tier off,
  //   whichever tier the first eviction was, so every demanded subject reads `storeOff` and no second
  //   eviction exists to refuse.
  // - The seam evicting nothing (the eviction call replaced by a no-op). Observed: the seeded run reads
  //   `storeOff` 0 and the second case reads it 0 too. A correct build evicts, retries with the tier off, and
  //   reads `storeOff` equal to the control's served count; the control, which sets no seam, can never read it.
  it('retries once with the tier off: the cold answer, exit 0, every subject recomputed storeOff', async () => {
    const corpus = graphCorpus();
    const arm = freshDataArm(context, false);
    const cold = await countedQuery(context, corpus, arm, GRAPH_SQL);
    const control = await countedQuery(context, corpus, arm, GRAPH_SQL);
    const coldRows = answeredRows(cold);
    expect(coldRows.length, 'premise: the graph has rows').toBeGreaterThan(0);
    expect(answeredRows(control)).toEqual(coldRows);
    const demanded = {
      tsconfig: control.counters['reduce.tsconfig.subjectsServed'],
      tsResolve: control.counters['reduce.tsResolve.subjectsServed'],
    };
    expect(demanded.tsResolve, 'premise: the control serves every resolve subject').toBeGreaterThan(0);
    expect(countersOf(control.counters, ['reduce.tsconfig.recomputed.storeOff', 'reduce.tsResolve.recomputed.storeOff', 'reduce.tsResolve.subjectsRecomputed'])).toEqual({
      'reduce.tsconfig.recomputed.storeOff': 0,
      'reduce.tsResolve.recomputed.storeOff': 0,
      'reduce.tsResolve.subjectsRecomputed': 0,
    });

    const seeded = await countedQuery(context, corpus, arm, GRAPH_SQL, { [TEST_EVICT_REDUCE_BEFORE_COPY_ENV]: '1' });
    expect(answeredRows(seeded)).toEqual(coldRows);
    expect(seeded.counters['reduce.tsResolve.recomputed.storeOff']).toBe(demanded.tsResolve);
    expect(seeded.counters['reduce.tsconfig.recomputed.storeOff']).toBe(demanded.tsconfig);
  });

  it('after a row-set eviction on the first attempt, a reduce eviction on the retry still answers at exit 0 with cold rows', async () => {
    const corpus = graphCorpus();
    const coldRun = await countedQuery(context, corpus, freshDataArm(context, false), GRAPH_SQL);
    const seeded = await countedQuery(context, corpus, freshDataArm(context, false), GRAPH_SQL, { [TEST_EVICT_ROW_SET_ENV]: '1', [TEST_EVICT_REDUCE_BEFORE_COPY_ENV]: '2' });
    expect(answeredRows(seeded)).toEqual(answeredRows(coldRun));
    expect(seeded.counters['reduce.tsResolve.recomputed.storeOff'], 'the retry ran with the reduce tier off').toBeGreaterThan(0);
  });

  it('cannot be evicted twice: listing the retry too still answers at exit 0', async () => {
    const corpus = graphCorpus();
    const arm = freshDataArm(context, false);
    const cold = await countedQuery(context, corpus, arm, GRAPH_SQL);
    const seeded = await countedQuery(context, corpus, arm, GRAPH_SQL, { [TEST_EVICT_REDUCE_BEFORE_COPY_ENV]: '1,2' });
    expect(answeredRows(seeded)).toEqual(answeredRows(cold));
    expect(seeded.counters['reduce.tsResolve.recomputed.storeOff']).toBeGreaterThan(0);
  });
});

describe('a run that demands no graph, and the version a served run publishes', () => {
  it('names no ts_* or tsconfig_* relation: every reduce counter 0 and reduce_keys empty', async () => {
    const corpus = graphCorpus();
    const arm = freshDataArm(context, false);
    const run = await countedQuery(context, corpus, arm, 'SELECT count(*) AS n FROM resource_realizations');
    expect(answeredRows(run)).toHaveLength(1);
    expect(countersOf(run.counters, REDUCE_COUNTERS), 'a reduce counter moved').toEqual(Object.fromEntries(REDUCE_COUNTERS.map((name) => [name, 0])));
    expect(reduceKeyRows(arm.cacheDir)).toBe(0);
    // Premise, so the empty ledger says something: a run that does demand the graph fills it.
    await countedQuery(context, corpus, arm, GRAPH_SQL);
    expect(reduceKeyRows(arm.cacheDir)).toBeGreaterThan(0);
  });

  it('typescriptVersion on a fully served run equals the cold run\'s', async () => {
    const corpus = graphCorpus();
    const arm = freshDataArm(context, false);
    const cold = await countedQuery(context, corpus, arm, GRAPH_SQL);
    const warm = await countedQuery(context, corpus, arm, GRAPH_SQL);
    expect(warm.counters['reduce.tsResolve.subjectsRecomputed'], 'premise: the warm run served every subject').toBe(0);
    const version = (run: CountedQuery): unknown => (run.document['data'] as Record<string, unknown>)['typescriptVersion'];
    expect(typeof version(cold)).toBe('string');
    expect(version(warm)).toBe(version(cold));
  });
});
