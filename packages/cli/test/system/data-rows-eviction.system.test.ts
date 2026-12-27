/**
 * A row set evicted while a query holds it: the run asks once more with no store, extracting every
 * pair itself, and answers as the unseeded run does. Driven through the real CLI by the data stage's test seam between
 * its write and the run database's reads of the store (`VAT_TEST_EVICT_ROW_SET`: the first `facts`
 * row set is evicted), honoured only in a test process. Both reads find it
 * gone: the copy, for a statement naming `data__nodes`, and the join, for one naming `data__values`.
 *
 * Each arm is cold: the first attempt extracts every pair, and the retry every pair again.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  answeredRows,
  CLEAN_NODES,
  coldRun,
  countersOf,
  DATA_CONFIG,
  DATA_RUN_COUNTERS,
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
 * Holds the seeded run to the unseeded one's counters but for the retry, which extracts every pair
 * and hydrates every node from the rows in its hand.
 *
 * @param copied - What the retry's run database still counts as copied: the `data__values` join's rows
 */
function expectAskedAgainWithoutStore(seeded: CountedQuery, unseeded: CountedQuery, copied: number): void {
  const base = countersOf(unseeded.counters, DATA_RUN_COUNTERS);
  expect(base['rowSet.extracted'], 'the unseeded arm extracts every pair').toBe(ROUTED_PAIRS);
  expect(countersOf(seeded.counters, DATA_RUN_COUNTERS)).toEqual({
    ...base,
    'rowSet.extracted': 2 * ROUTED_PAIRS,
    'hydration.rows.copied': copied,
    'hydration.rows.written': base['hydration.rows.written'] + CLEAN_NODES,
  });
}

describe('a row set evicted while a query holds it', () => {
  it('between write and copy: run again with no store, the same rows', async () => {
    const unseeded = await coldRun(context, cwd, NODES_SQL);
    const seeded = await coldRun(context, cwd, NODES_SQL, true);
    expect(answeredRows(seeded)).toEqual(answeredRows(unseeded));
    expect(answeredRows(unseeded)).toHaveLength(CLEAN_NODES);
    expectAskedAgainWithoutStore(seeded, unseeded, 0);
  });

  // The join reads the stored nodes itself, with its own ledger check: red without that check, the
  // seeded run answered without the evicted pair's values.
  it('between write and the data__values join: retried once, the same rows', async () => {
    const unseeded = await coldRun(context, cwd, VALUES_SQL);
    const seeded = await coldRun(context, cwd, VALUES_SQL, true);
    expect(answeredRows(seeded)).toEqual(answeredRows(unseeded));
    expectAskedAgainWithoutStore(seeded, unseeded, answeredRows(unseeded).length);
  });
});
