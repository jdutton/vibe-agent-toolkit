/**
 * The query lane when a row set the hit admitted is evicted before the run database copies it: one
 * retry extracts it again, and a second eviction refuses the run in words a user can act on.
 */

import { PROJECTION_STORE_ROWS_EVICTED_CODE } from '@vibe-agent-toolkit/resources';
import { isVatError, readWorkCounters } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV, TEST_EVICT_ROW_SET_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { rowsByContent } from '../helpers/cache-differential.js';
import { ask, queryLaneDirs } from '../helpers/query-lane-asks.js';

/** What one test makes. */
const { plantTree, freshCache, removeAll } = queryLaneDirs();

afterEach(() => {
  vi.unstubAllEnvs();
  removeAll();
});

/** Every routed data file's node count, in a fixed order: what the run database answers with. */
const NODES_PER_FILE = 'SELECT blob, COUNT(*) AS n FROM data__nodes GROUP BY blob ORDER BY blob';

/** A tree with two routed data files. */
const DATA_TREE = { 'package.json': '{ "name": "seed", "private": true }\n', 'tsconfig.json': '{ // jsonc\n  "compilerOptions": {} }\n' };

/**
 * A fresh cache with {@link DATA_TREE} planted and queried once, then the given query attempts
 * seeded to evict a row set after the data stage's write.
 *
 * @param attempts - The attempts, as the seam's variable lists them (`1`, `1,2`)
 * @returns The tree's root
 */
async function primed(attempts: string): Promise<string> {
  freshCache();
  const tree = plantTree(DATA_TREE);
  await ask(tree, NODES_PER_FILE);
  vi.stubEnv(TEST_EVICT_ROW_SET_ENV, attempts);
  return tree;
}

describe('data__* row sets on a store hit', () => {
  it('runs the data stage once more when a row set is evicted before the copy, and answers as a store-off run', async () => {
    const tree = await primed('1');
    __resetWorkCountersForTest();
    const answered = await ask(tree, NODES_PER_FILE);
    const extracted = readWorkCounters()['rowSet.extracted'];
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    const derived = await ask(tree, NODES_PER_FILE);

    expect(extracted, 'the retry extracted exactly the evicted row set').toBe(1);
    expect((derived.rows as unknown[]).length, 'the premise: both files have nodes').toBe(2);
    // Content identity is per source: the store-on run keys each git member by its object id, the
    // store-off run by its disk checksum, so the two are compared as store-off names the rows.
    expect(rowsByContent(answered.rows as Record<string, unknown>[], tree)).toEqual(rowsByContent(derived.rows as Record<string, unknown>[], tree));
  });

  it('refuses the run when the one retry finds a row set evicted again, naming the concurrent run and what a user can do', async () => {
    const tree = await primed('1,2');
    const refused = await ask(tree, NODES_PER_FILE).catch((error: unknown) => error);

    expect(isVatError(refused, PROJECTION_STORE_ROWS_EVICTED_CODE), String(refused)).toBe(true);
    expect(String(refused)).toMatch(/Another run wrote to the projection store while this query read it/u);
    expect(String(refused)).toMatch(/Run again once the other run has finished, or give concurrent runs separate stores with VAT_CACHE_DIR/u);
    expect(String(refused), 'a row-set eviction names the config that shrinks the tier').toMatch(/resources\.extractors\.data\.exclude/u);
    expect(String(refused), 'never a library constant no CLI user can set').not.toMatch(/DEFAULT_\w+_BUDGET_BYTES/u);
  });
});
