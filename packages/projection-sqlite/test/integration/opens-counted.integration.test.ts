/** Every database this package opens is counted: a run's, a compile probe's, a store's, and the look at whether one is in use. */

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { withTempDir } from '@vibe-agent-toolkit/utils/io';
import { expect, it } from 'vitest';

import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  isStoreInUse,
  openProjectionCompileProbe,
  openSqliteFactStore,
} from '../../src/index.js';
import { hydrateEveryTable, sampleProjection } from '../fixtures.js';

/** How many opens `work` counted. */
async function opensOf(work: () => unknown): Promise<number> {
  const before = readWorkCounters()['io.sqlite.opens'];
  await work();
  return readWorkCounters()['io.sqlite.opens'] - before;
}

it('counts one open for each database file', async () => {
  await withTempDir('vat-opens-counted-', async (directory) => {
    const options = {
      directory,
      blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
      reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
      onTierPastBudget: () => undefined,
      rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    };
    expect(await opensOf(() => openProjectionCompileProbe().close())).toBe(1);
    expect(await opensOf(() => hydrateEveryTable(sampleProjection()).close())).toBe(1);
    // The store's file, and the lock file it holds.
    expect(await opensOf(() => openSqliteFactStore(options).close())).toBe(2);
    expect(await opensOf(() => isStoreInUse(directory))).toBe(1);
  });
});
