/**
 * One run opening a store marked damaged, in its own OS process: the parent holds the lock until
 * every child is about to open, so they meet the marker together. Imports the built package, as
 * `store-sharing-child.mjs` does.
 *
 * Usage: node store-replace-child.mjs <storeDirectory>
 *
 * Says `ready` just before it opens, then prints `{ discards, fault }` as JSON.
 */

import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  openSqliteFactStore,
  storeFaultOf,
} from '@vibe-agent-toolkit/projection-sqlite';

const [directory] = process.argv.slice(2);
let discards = 0;
let fault;

process.stdout.write('ready\n');
try {
  await openSqliteFactStore({
    directory,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
    onTierPastBudget: () => undefined,
    onDiscard: () => {
      discards += 1;
    },
  }).close();
} catch (error) {
  fault = storeFaultOf(error, `${directory}/projection.db`);
  if (fault === undefined) throw error;
}
process.stdout.write(`${JSON.stringify({ discards, fault })}\n`);
