/**
 * A row set evicted while a query holds it: the attempt retries once, re-extracting exactly the
 * evicted row set, and answers as the unseeded run does; a second eviction refuses
 * `PROJECTION_STORE_ROWS_EVICTED`. Driven through the real CLI by the data stage's test seam between
 * its write and the run database's reads of the store (`VAT_TEST_EVICT_ROW_SET`: the query attempts at
 * which the first `facts` row set is evicted), honoured only in a test process. Both reads find it
 * gone: the copy, for a statement naming `data__nodes`, and the join, for one naming `data__values`.
 *
 * Each arm is cold: the first attempt extracts every pair, so a retry's one extra extraction and one
 * extra head decode are exactly the evicted row set's, and the retry's coverage read serves the rest.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { TEST_EVICT_ROW_SET_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  answeredRows,
  CLEAN_NODES,
  countedQuery,
  countersOf,
  DATA_CONFIG,
  DATA_RUN_COUNTERS,
  expectEvictedTwice,
  freshDataArm,
  NODES_SQL,
  ROUTED_PAIRS,
  VALUES_SQL,
  writeCleanCorpus,
  type CountedQuery,
} from '../helpers/data-rows.js';
import { commitTestFixture } from '../test-helpers.js';

import { createSuiteContext } from './test-common.js';

const context = createSuiteContext('vat-data-rows-eviction-', import.meta.url);
let cwd = '';
beforeAll(() => {
  context.setup();
  cwd = safePath.join(context.createTempDir(), 'corpus');
  writeCleanCorpus(cwd, DATA_CONFIG);
  commitTestFixture(cwd);
});
afterAll(() => context.cleanup());

/**
 * One cold run of `sql`, with the seam variable naming `attempts`, or none.
 *
 * @param sql - The statement
 * @param attempts - The attempts that evict, or undefined for the unseeded arm
 * @returns The run
 */
function coldRun(sql: string, attempts?: string): Promise<CountedQuery> {
  return countedQuery(context, cwd, freshDataArm(context, false), sql, attempts === undefined ? {} : { [TEST_EVICT_ROW_SET_ENV]: attempts });
}

/** Holds the seeded run to the unseeded one's counters but for the evicted row set, extracted and read back again. */
function expectOneMoreExtraction(seeded: CountedQuery, unseeded: CountedQuery): void {
  const base = countersOf(unseeded.counters, DATA_RUN_COUNTERS);
  expect(base['rowSet.extracted'], 'the unseeded arm extracts every pair').toBe(ROUTED_PAIRS);
  expect(countersOf(seeded.counters, DATA_RUN_COUNTERS)).toEqual({
    ...base,
    'rowSet.extracted': base['rowSet.extracted'] + 1,
    // The retry's coverage read: every pair but the evicted one, still held by the run's reader.
    'rowSet.storeServed': ROUTED_PAIRS - 1,
    'rowSet.rows.decoded': base['rowSet.rows.decoded'] + 1,
  });
}

describe('a row set evicted while a query holds it', () => {
  // Red, seeded once and reverted: the blob tier's retry applied to row sets
  // (`projection-query.ts` `blobRowsAfterEviction` returning `'rows'` for every tier, forgetting
  // nothing): the retry is served the evicted head its reader still holds, the copy misses it again,
  // and the run refuses as evicted twice where the unseeded arm answers, 1 failure.
  it('between write and copy: one more extraction, one more head decode, the same rows', async () => {
    const unseeded = await coldRun(NODES_SQL);
    const seeded = await coldRun(NODES_SQL, '1');
    expect(answeredRows(seeded)).toEqual(answeredRows(unseeded));
    expect(answeredRows(unseeded)).toHaveLength(CLEAN_NODES);
    expectOneMoreExtraction(seeded, unseeded);
  });

  it('between write and copy, twice: the retry refuses', async () => {
    expectEvictedTwice(await coldRun(NODES_SQL, '1,2'));
  });

  // The join reads the stored nodes itself, with its own ledger check: red without that check, the
  // seeded run answered without the evicted pair's values.
  it('between write and the data__values join: retried once, the same rows', async () => {
    const unseeded = await coldRun(VALUES_SQL);
    const seeded = await coldRun(VALUES_SQL, '1');
    expect(answeredRows(seeded)).toEqual(answeredRows(unseeded));
    expectOneMoreExtraction(seeded, unseeded);
  });
});
