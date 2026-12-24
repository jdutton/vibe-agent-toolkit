/**
 * What the query lane reads from the store on a hit for a statement over paths alone: no row it
 * never reads is decoded, and it is a hit or a miss as a full read is. What it says of a refused file
 * is `projection-query-path-refusals.integration.test.ts`.
 */

import type { DatabaseSync } from 'node:sqlite';

import { isProjectionTable, storedRelationSpecs } from '@vibe-agent-toolkit/resources';
import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DUMPED_RELATIONS, dumpSqlOf, rowsByContent } from '../helpers/cache-differential.js';
import { ask, askAll, onStore, PATHS, queryLaneDirs, TREE_A } from '../helpers/query-lane-asks.js';

/** What one test makes. */
const own = queryLaneDirs();

afterEach(() => {
  vi.unstubAllEnvs();
  own.removeAll();
});

/** The names of the projection's path relations. */
const PATH_RELATION_NAMES: ReadonlySet<string> = new Set(
  storedRelationSpecs().filter(isProjectionTable).filter(({ scope }) => scope === 'extent').map(({ name }) => name),
);

/** Every row of every path relation, and nothing of a per-file one. */
const EVERY_PATH_ROW = dumpSqlOf(DUMPED_RELATIONS.filter(({ name }) => PATH_RELATION_NAMES.has(name)));

/** Ask a tree the store already holds, and count what the ask did. */
async function warm(tree: string, statement: string): Promise<{ decoded: number; population: string }> {
  __resetWorkCountersForTest();
  const { population } = await ask(tree, statement);
  return { decoded: readWorkCounters()['store.rows.decoded.persistent'], population };
}

/** What a store can lose that a statement over paths alone must notice. */
const LOSSES: Readonly<Record<string, (database: DatabaseSync) => void>> = {
  'every row of a file, as an eviction takes them': (database) => {
    const { key } = database.prepare('SELECT "contentKey" AS key FROM "blob_keys" ORDER BY "contentKey" LIMIT 1').get() as { key: string };
    database.prepare('DELETE FROM "blob_keys" WHERE "contentKey" = ?').run(key);
    for (const spec of storedRelationSpecs().filter(isProjectionTable).filter(({ scope }) => scope === 'blob')) {
      database.prepare(`DELETE FROM "${spec.name}" WHERE "${String(spec.primaryKey[0])}" = ?`).run(key);
    }
  },
  'the blobs rows': (database) => database.exec('DELETE FROM "blobs"'),
  'the harness facts of a memory file': (database) => database.exec('DELETE FROM "harness_blob_facts"'),
};

describe('a statement over paths alone, on a store hit', () => {
  // One tree, stored once: a test that takes rows from its store leaves them filed again.
  const shared = queryLaneDirs();
  let cache = '';
  let tree = '';
  beforeAll(async () => {
    cache = shared.freshCache();
    tree = shared.plantTree({ ...TREE_A, 'CLAUDE.md': '# Memory\n\n@a.md\n' });
    await ask(tree, PATHS);
  });
  beforeEach(() => { vi.stubEnv(VAT_CACHE_DIR_ENV, cache); });
  afterAll(() => { shared.removeAll(); });

  it('decodes no row for what a file holds, where a per-file statement decodes them', async () => {
    const full = own.plantTree({ ...TREE_A, 'CLAUDE.md': `# Memory\n\n@a.md\n${'\n## More\n\nSee b.md.\n'.repeat(40)}` });
    await ask(full, PATHS);

    const [few, many] = [await warm(tree, PATHS), await warm(full, PATHS)];
    const sections = await warm(full, 'SELECT * FROM blob_sections');

    expect([few, many, sections].map(({ population }) => population)).toEqual(['store', 'store', 'store']);
    expect(few.decoded, 'the premise: the hit reads the extent').toBeGreaterThan(0);
    expect(many.decoded, 'no section and no reference is decoded').toBe(few.decoded);
    expect(sections.decoded - many.decoded, 'the premise: the tree holds 40 more sections').toBeGreaterThanOrEqual(40);
  });

  it('answers every row of every path relation as a store-off run does', async () => {
    const served = await askAll(tree, [EVERY_PATH_ROW]);
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    const derived = await ask(tree, EVERY_PATH_ROW);

    expect({ population: served.population, whole: served.whole }).toEqual({ population: 'store', whole: false });
    const byContent = (rows: unknown): unknown => rowsByContent((rows as { relation: string; row: string }[])
      .map(({ relation, row }) => ({ ...(JSON.parse(row) as Record<string, unknown>), 'relation ': relation })), tree);
    expect(byContent(served.rows[0])).toEqual(byContent(derived.rows));
  });

  it('reads every per-file row for a caller that asks for all, so the run notices a damaged one', async () => {
    onStore(cache, (database) => database.exec('DELETE FROM "skill_text_facts"'));

    expect((await askAll(tree, [PATHS])).population, 'the accepted loss: paths alone do not see it').toBe('store');
    expect((await askAll(tree, [PATHS], { perFileRows: 'all' })).population).toBe('derived');
  });

  it.each(Object.entries(LOSSES))('populates again when the store lost %s, whichever rows the run reads, and files them again', async (_lost, lose) => {
    const populationOf = async (perFileRows: 'all' | 'as-named'): Promise<string> => (await askAll(tree, [PATHS], { perFileRows })).population;
    onStore(cache, lose);
    expect(await populationOf('as-named'), 'paths alone').toBe('derived');
    expect(await populationOf('all'), 'filed again').toBe('store');
    onStore(cache, lose);
    expect(await populationOf('all'), 'every per-file row').toBe('derived');
  });
});
