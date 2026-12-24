/**
 * The query lane's `blob_references` on a store hit: copied from the store inside SQLite for
 * exactly the keys the hit admitted. Four claims through the real lane and the real backend:
 * no other repository's rows reach the run database from the store both share, the copy holds
 * what a store-off run derives (and ran: every row counted copied), a key evicted between the hit
 * and the copy makes the lane populate again rather than answer short, and that second population
 * hands its own rows, never a second copy, and repeats none of the first's warnings.
 */

import { writeFileSync } from 'node:fs';

import type * as ProjectionSqlite from '@vibe-agent-toolkit/projection-sqlite';
import { StoredRowsEvictedError } from '@vibe-agent-toolkit/resources';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest, overOutputRowsMarkdown } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { rowsByContent } from '../helpers/cache-differential.js';
import { ask, EVERY_REFERENCE, onStore, queryLaneDirs, TREE_A } from '../helpers/query-lane-asks.js';

/** Set by a test: run once, before the first hydration that copies from the store. */
let beforeFirstCopy: ((source: ProjectionSqlite.StoredRows) => void) | undefined;

vi.mock('@vibe-agent-toolkit/projection-sqlite', async (importOriginal) => {
  const original = await importOriginal<typeof ProjectionSqlite>();
  return {
    ...original,
    hydrateRunDatabase: (hydration: ProjectionSqlite.RunDatabaseHydration) => {
      const stored = [...hydration.relations.values()].find((source) => 'stored' in source);
      if (stored !== undefined && 'stored' in stored && beforeFirstCopy !== undefined) {
        const run = beforeFirstCopy;
        beforeFirstCopy = undefined;
        run(stored.stored);
      }
      return original.hydrateRunDatabase(hydration);
    },
  };
});

/** What one test makes. */
const { plantTree, freshCache, removeAll } = queryLaneDirs();

afterEach(() => {
  beforeFirstCopy = undefined;
  vi.unstubAllEnvs();
  removeAll();
});

/** Another repository's tree, its own bytes and its own references. */
const TREE_B = { 'c.md': '# C\n\nSee [d](./d.md) and @d.md.\n', 'd.md': '# D of tree B\n' };

describe('blob_references on a store hit', () => {
  it('holds the run\'s own rows and no other repository\'s, as a store-off run derives them', async () => {
    freshCache();
    const treeA = plantTree(TREE_A);
    const treeB = plantTree(TREE_B);
    await ask(treeA, EVERY_REFERENCE);
    await ask(treeB, EVERY_REFERENCE);

    __resetWorkCountersForTest();
    const served = await ask(treeA, EVERY_REFERENCE);
    const copied = readWorkCounters()['hydration.rows.copied'];
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    const derived = await ask(treeA, EVERY_REFERENCE);

    expect(served.population).toBe('store');
    expect(copied, 'the served run copied every row it answers with').toBe((derived.rows as unknown[]).length);
    expect(derived.population).toBe('derived');
    // The premise: both kinds of form, so a copy that drops either differs.
    expect(JSON.stringify(derived.rows)).toContain('"markdown-link"');
    expect(JSON.stringify(derived.rows)).toContain('"at-prefixed"');
    // By content: the store-on run keys a git member by its object, store-off by its bytes.
    expect(rowsByContent(served.rows as Record<string, unknown>[], treeA)).toEqual(rowsByContent(derived.rows as Record<string, unknown>[], treeA));
  });

  it('answers a rebuild from the store it filed, populating once though a parse was refused', async () => {
    freshCache();
    // A refused parse is never filed, so a copy that asked for its key would find it missing.
    const tree = plantTree({ ...TREE_A, 'refused.md': overOutputRowsMarkdown(null) });
    await ask(tree, EVERY_REFERENCE);
    writeFileSync(safePath.join(tree, 'b.md'), '# B edited\n\nBack to @a.md.\n', 'utf8');

    __resetWorkCountersForTest();
    const rebuilt = await ask(tree, EVERY_REFERENCE);
    const counted = readWorkCounters();
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    const derived = await ask(tree, EVERY_REFERENCE);

    expect(rebuilt.population).toBe('derived');
    expect(counted['extent.derived'], 'one population').toBe(1);
    expect(counted['hydration.rows.copied'], 'every reference came from the store').toBe((derived.rows as unknown[]).length);
    expect(rowsByContent(rebuilt.rows as Record<string, unknown>[], tree)).toEqual(rowsByContent(derived.rows as Record<string, unknown>[], tree));
  });

  it('populates again when a key the hit admitted is evicted before the copy', async () => {
    const cache = freshCache();
    const tree = plantTree(TREE_A);
    const derived = await ask(tree, EVERY_REFERENCE);
    const evicted: string[] = [];
    beforeFirstCopy = (source) => {
      if (source.tier !== 'blob') throw new Error(`the query lane copies blob_references from the blob tier, not the ${source.tier} tier`);
      const [key] = source.contentKeys;
      if (key === undefined) throw new Error('the hit admitted no key');
      onStore(cache, (database) => {
        database.prepare('DELETE FROM "blob_keys" WHERE "contentKey" = ?').run(key);
        database.prepare('DELETE FROM "blob_references" WHERE "blob" = ?').run(key);
      });
      evicted.push(key);
    };

    const answered = await ask(tree, EVERY_REFERENCE);

    expect(evicted, 'the eviction ran, between the hit and its copy').toHaveLength(1);
    expect(answered.population, 'the second population misses on the evicted key and derives').toBe('derived');
    expect(answered.rows).toEqual(derived.rows);
  });

  it('populates again from its own rows, warning once, when the copy refuses although the store holds the key', async () => {
    freshCache();
    // A refused binary member, so each population has a warning to give.
    const tree = plantTree({ ...TREE_A, 'blob.md': '\u0000\u0001\u0002 binary\n' });
    const derived = await ask(tree, EVERY_REFERENCE);
    let refused = 0;
    // The race the retry exists for, seen from the copy: the ledger misses a key a moment after the
    // hit read it, and the key is back (filed again) by the time the lane populates again.
    beforeFirstCopy = () => {
      refused += 1;
      throw new StoredRowsEvictedError({ tier: 'blob', relation: 'blob_references', missing: 1 });
    };
    const warnings: string[] = [];
    __resetWorkCountersForTest();

    const answered = await ask(tree, EVERY_REFERENCE, warnings);

    expect(refused, 'the copy refused once').toBe(1);
    expect(answered.population, 'the second population is served from the store again').toBe('store');
    expect(readWorkCounters()['hydration.rows.copied'], 'and hands its own rows: no second copy to refuse').toBe(0);
    expect(answered.rows).toEqual(derived.rows);
    expect(warnings.length, 'the premise: the population warns').toBeGreaterThan(0);
    expect(warnings, 'each warning once').toEqual([...new Set(warnings)]);
  });
});
