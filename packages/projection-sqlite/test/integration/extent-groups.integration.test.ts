/**
 * How trees share stored extent rows: what one edit writes, what two commands on one tree keep, and
 * what happens to a group whose rows are not the ones it was filed with.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { ALL_EXTENT_REQUEST, type ExtentKey, type ExtentScopedRows, type FactStore } from '@vibe-agent-toolkit/resources';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, openSqliteFactStore } from '../../src/store.js';
import { SECOND_BLOB, realizationRow, sampleExtentRows } from '../fixtures.js';

/** Enough files that a group holds several rows, so "whole groups" and "one row" are told apart. */
const FILES = 1024;

/** How many groups a table is dealt into: the contract the cost of an edit is bounded by. */
const GROUPS = 256;

const FS_CONTEXT = 'ext-fs';
const CLOSURE_CONTEXT = 'ext-closure';

let directory: string;
let store: FactStore;

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-extent-groups-'));
  store = openSqliteFactStore({
    directory,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  });
});

afterEach(async () => {
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

/** A tree of the one root these cases write. */
function tree(treeHash: string): ExtentKey {
  return { rootId: 'root-1', treeHash };
}

type Realization = ExtentScopedRows['resourceRealizations'][number];

/** The realizations of a tree of `files` files in one context, in key order. */
function realizations(files: number, extentId: string = FS_CONTEXT): Realization[] {
  return Array.from({ length: files }, (_, index) => {
    const name = String(index).padStart(5, '0');
    return realizationRow({ resourceId: `res-${name}`, extentId, path: `docs/${name}.md` });
  });
}

/** One context's extent holding exactly these realizations, and nothing in the other tables but its context. */
function extentOf(rows: readonly Realization[], contextId: string = FS_CONTEXT): ExtentScopedRows {
  return {
    ...sampleExtentRows('root-1'),
    resources: [],
    resourceExtents: [],
    resourceTags: [],
    realizationConditions: [],
    claudeRulePatterns: [],
    zoneProvenance: [],
    resourceRealizations: rows,
    resolutionContexts: [{ contextId, species: 'extent', kind: 'filesystem', rootId: 'root-1', extentContextId: null, role: null }],
  };
}

/** The same rows with one file's content key changed: what an edit does to a tree. */
function edited(rows: readonly Realization[], index: number): Realization[] {
  return rows.map((row, at) => (at === index ? { ...row, contentKey: SECOND_BLOB } : row));
}

/** The rows one write inserted. */
async function rowsWrittenBy(key: ExtentKey, rows: ExtentScopedRows): Promise<number> {
  __resetWorkCountersForTest();
  await store.writeExtent(key, rows);
  return readWorkCounters()['store.rows.written.persistent'];
}

/** The realizations a tree holds, or `undefined` for a miss. */
async function held(key: ExtentKey): Promise<readonly Realization[] | undefined> {
  return (await store.readExtent(key, ALL_EXTENT_REQUEST))?.resourceRealizations;
}

/** Run statements against the store file from another connection, as a tool or a fault would. */
function damage(sql: string): number {
  const database = new DatabaseSync(safePath.join(directory, 'projection.db'));
  try {
    return Number(database.prepare(sql).run().changes);
  } finally {
    database.close();
  }
}

/** The one number a query of the store file answers, as `n`. */
function count(sql: string): number {
  const database = new DatabaseSync(safePath.join(directory, 'projection.db'), { readOnly: true });
  try {
    return Number(database.prepare(sql).get()?.['n']);
  } finally {
    database.close();
  }
}

/** Delete one stored realization, leaving its group's ledger row as it was. */
function loseOneRow(): void {
  expect(damage('DELETE FROM "resource_realizations" WHERE ("groupId", "groupOrdinal") IN (SELECT "groupId", "groupOrdinal" FROM "resource_realizations" LIMIT 1)')).toBe(1);
}

describe('trees share the rows they have in common', () => {
  it('writes the groups an edit touches, not the tree', async () => {
    const rows = realizations(FILES);
    expect(await rowsWrittenBy(tree('one'), extentOf(rows))).toBeGreaterThan(FILES);

    const written = await rowsWrittenBy(tree('two'), extentOf(edited(rows, 7)));

    // One file, one table, one group: at most four times the mean, since a hash deals unevenly.
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThanOrEqual((FILES / GROUPS) * 4);
    expect((await held(tree('one')))?.[7]).toEqual(rows[7]);
    expect((await held(tree('two')))?.[7]?.contentKey).toBe(SECOND_BLOB);
    expect(await held(tree('two'))).toEqual(edited(rows, 7));
  });

  it('writes no row for a tree whose rows another tree holds, in whatever order they come', async () => {
    const rows = realizations(FILES);
    await store.writeExtent(tree('one'), extentOf(rows));
    expect(await rowsWrittenBy(tree('two'), extentOf(rows.toReversed()))).toBe(0);
  });

  it('reads rows back in primary-key order, whatever order they were written in', async () => {
    const rows = realizations(FILES);
    await store.writeExtent(tree('one'), extentOf(rows.toReversed()));
    expect((await held(tree('one')))?.map((row) => row.path)).toEqual(rows.map((row) => row.path));
  });

  it('keeps every row of a key that holds a NULL, in the order written', async () => {
    // Two conditions on one file, told apart by no key column: SQLite's own key would keep both.
    const condition = { ...sampleExtentRows('root-1').realizationConditions[0], extentId: FS_CONTEXT, resourceId: null } as ExtentScopedRows['realizationConditions'][number];
    const conditions = ['second', 'first'].map((message) => ({ ...condition, message }));
    await store.writeExtent(tree('one'), { ...extentOf([]), realizationConditions: conditions });
    expect((await store.readExtent(tree('one'), ALL_EXTENT_REQUEST))?.realizationConditions.map((row) => row.message)).toEqual(['second', 'first']);
  });

  it('refuses a bundle naming one row twice, and leaves the store as it was', async () => {
    const rows = realizations(2);
    await expect(store.writeExtent(tree('one'), extentOf([...rows, ...rows]))).rejects.toThrow(/same primary key/u);
    expect(await held(tree('one'))).toBeUndefined();
  });
});

describe('a tree written again', () => {
  it('leaves no group behind that no tree lists', async () => {
    const rows = realizations(FILES);
    await store.writeExtent(tree('one'), extentOf(rows));
    await store.writeExtent(tree('one'), extentOf(edited(rows, 7)));
    expect(await held(tree('one'))).toEqual(edited(rows, 7));
    expect(count('SELECT COUNT(*) AS "n" FROM "extent_groups" WHERE "groupId" NOT IN (SELECT "groupId" FROM "extent_tree_groups")')).toBe(0);
    expect(count('SELECT COUNT(*) AS "n" FROM "resource_realizations"')).toBe(FILES);
  });

  it('reads back, for a small context added to a large tree, only the groups it joins', async () => {
    const rows = realizations(FILES);
    const closure = realizations(3, CLOSURE_CONTEXT);
    await store.writeExtent(tree('one'), extentOf(rows));
    __resetWorkCountersForTest();

    await store.writeExtent(tree('one'), extentOf(closure, CLOSURE_CONTEXT));

    // Three rows and one context: four groups at most, each at most four times the mean.
    const counters = readWorkCounters();
    expect(counters['store.rows.decoded.persistent']).toBeLessThanOrEqual(4 * (FILES / GROUPS) * 4);
    expect(counters['store.rows.written.persistent']).toBeLessThanOrEqual(4 * (FILES / GROUPS) * 4);
    expect(await held(tree('one'))).toEqual([...closure, ...rows]);
  });

  it('replaces the rows of the context it names wherever they were, and keeps the others', async () => {
    const closure = realizations(FILES, CLOSURE_CONTEXT);
    await store.writeExtent(tree('one'), extentOf(realizations(FILES)));
    await store.writeExtent(tree('one'), extentOf(closure, CLOSURE_CONTEXT));
    await store.writeExtent(tree('one'), extentOf(realizations(2)));
    expect(await held(tree('one'))).toEqual([...closure, ...realizations(2)]);
  });
});

describe('a string that is not well-formed Unicode', () => {
  it('is compared as SQLite stores it', async () => {
    // `resources` has no context column, so a second write is matched to the held row by its key.
    const resource = { ...sampleExtentRows('root-1').resources[0], resourceId: 'res-\uD800' } as ExtentScopedRows['resources'][number];
    await store.writeExtent(tree('one'), { ...extentOf([]), resources: [resource] });
    await store.writeExtent(tree('one'), { ...extentOf([], CLOSURE_CONTEXT), resources: [resource] });
    expect((await store.readExtent(tree('one'), ALL_EXTENT_REQUEST))?.resources).toEqual([{ ...resource, resourceId: 'res-\uFFFD' }]);
  });

  it('names a context as SQLite stores it, so a second write replaces it', async () => {
    const context = 'ctx-\uD800';
    await store.writeExtent(tree('one'), extentOf(realizations(2, context), context));
    await store.writeExtent(tree('one'), extentOf(realizations(1, context), context));
    expect((await store.readExtent(tree('one'), ALL_EXTENT_REQUEST))?.resourceRealizations).toHaveLength(1);
  });
});

describe('two commands with different contexts on one tree', () => {
  const broad = realizations(40);
  const closure = realizations(3, CLOSURE_CONTEXT);

  it.each([
    ['the broad one first', [extentOf(broad), extentOf(closure, CLOSURE_CONTEXT)]],
    ['the narrow one first', [extentOf(closure, CLOSURE_CONTEXT), extentOf(broad)]],
  ])('keeps both, %s, and leaves a tree sharing the groups alone', async (_label, writes) => {
    await store.writeExtent(tree('other'), extentOf(broad));
    for (const rows of writes) await store.writeExtent(tree('one'), rows);

    // Key order: the closure's extent id sorts first.
    expect(await held(tree('one'))).toEqual([...closure, ...broad]);
    expect(await held(tree('other'))).toEqual(broad);
  });
});

describe('a group whose rows are not all there', () => {
  it('is a miss, and the write that follows repairs it for every tree that lists it', async () => {
    const rows = realizations(FILES);
    await store.writeExtent(tree('one'), extentOf(rows));
    await store.writeExtent(tree('two'), extentOf(rows));
    loseOneRow();
    expect(await held(tree('one'))).toBeUndefined();

    expect(await rowsWrittenBy(tree('one'), extentOf(rows))).toBeLessThanOrEqual((FILES / GROUPS) * 4);

    expect(await held(tree('one'))).toEqual(rows);
    expect(await held(tree('two'))).toEqual(rows);
  });

  it('is rewritten by a new tree that would have shared it', async () => {
    const rows = realizations(FILES);
    await store.writeExtent(tree('one'), extentOf(rows));
    loseOneRow();
    await store.writeExtent(tree('two'), extentOf(edited(rows, 7)));
    expect(await held(tree('two'))).toEqual(edited(rows, 7));
  });

  it('is not carried into a merge as though it were whole', async () => {
    const rows = realizations(FILES);
    await store.writeExtent(tree('one'), extentOf(rows));
    loseOneRow();
    await store.writeExtent(tree('one'), extentOf(realizations(3, CLOSURE_CONTEXT), CLOSURE_CONTEXT));
    // The damaged context is gone, so the command that wants it derives it; it is not there short.
    const extent = await store.readExtent(tree('one'), ALL_EXTENT_REQUEST);
    expect(extent?.resolutionContexts.map((row) => row.contextId)).toEqual([CLOSURE_CONTEXT]);
    expect(extent?.resourceRealizations).toHaveLength(3);
  });

  it.each([
    ['one link', 'DELETE FROM "extent_tree_groups" WHERE "groupId" = (SELECT MIN("groupId") FROM "extent_tree_groups" WHERE "relation" = \'resource_realizations\')'],
    ['every link', 'DELETE FROM "extent_tree_groups"'],
    ['one ledger row', 'DELETE FROM "extent_groups" WHERE "groupId" = (SELECT MIN("groupId") FROM "extent_groups" WHERE "relation" = \'resource_realizations\')'],
  ])('is a miss when what went is %s, and is whole after the next write', async (_label, sql) => {
    const rows = realizations(FILES);
    await store.writeExtent(tree('one'), extentOf(rows));
    expect(damage(sql)).toBeGreaterThan(0);
    expect(await held(tree('one'))).toBeUndefined();
    await store.writeExtent(tree('one'), extentOf(rows));
    expect(await held(tree('one'))).toEqual(rows);
  });

  it.each([
    ['its ledger row', false],
    ['its ledger row and its rows', true],
  ])('never answers with another tree\'s rows, once %s went and the id was given again', async (_label, rowsToo) => {
    // One realization, so the newest group is the one lost and the one written next takes its id.
    const [first, second] = realizations(2);
    if (first === undefined || second === undefined) throw new Error('two realizations');
    await store.writeExtent(tree('one'), extentOf([first]));
    const newest = '(SELECT "groupId" FROM "extent_tree_groups" WHERE "relation" = \'resource_realizations\')';
    if (rowsToo) expect(damage(`DELETE FROM "resource_realizations" WHERE "groupId" = ${newest}`)).toBe(1);
    // Every other ledger row stays at a lower id only when this one was the highest: lose the higher ones too.
    expect(damage(`DELETE FROM "extent_groups" WHERE "groupId" >= ${newest}`)).toBeGreaterThan(0);

    await store.writeExtent(tree('two'), extentOf([second]));

    expect(await held(tree('two'))).toEqual([second]);
    expect(await held(tree('one'))).toBeUndefined();
  });
});
