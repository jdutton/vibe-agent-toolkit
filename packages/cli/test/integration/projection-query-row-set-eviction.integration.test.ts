/**
 * The query lane when a row set the hit admitted is evicted before the run database copies it: the
 * run extracts every row set again into a file of its own, and answers as a store-off run does.
 */

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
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
 * A fresh cache with {@link DATA_TREE} planted and queried once, then the seam set that evicts a
 * row set after the data stage's write.
 *
 * @returns The tree's root
 */
async function primed(): Promise<string> {
  freshCache();
  const tree = plantTree(DATA_TREE);
  await ask(tree, NODES_PER_FILE);
  vi.stubEnv(TEST_EVICT_ROW_SET_ENV, '1');
  return tree;
}

describe('data__* row sets on a store hit', () => {
  it('extracts again when a row set is evicted before the copy, and answers as a store-off run', async () => {
    const tree = await primed();
    __resetWorkCountersForTest();
    const answered = await ask(tree, NODES_PER_FILE);
    const extracted = readWorkCounters()['rowSet.extracted'];
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    const derived = await ask(tree, NODES_PER_FILE);

    expect(extracted, 'the retry extracted both row sets itself').toBe(2);
    expect((derived.rows as unknown[]).length, 'the premise: both files have nodes').toBe(2);
    // Content identity is per source: the store-on run keys each git member by its object id, the
    // store-off run by its disk checksum, so the two are compared as store-off names the rows.
    expect(rowsByContent(answered.rows as Record<string, unknown>[], tree)).toEqual(rowsByContent(derived.rows as Record<string, unknown>[], tree));
  });
});
