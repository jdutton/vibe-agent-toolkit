/**
 * The number a row set's stored rows carry stays inside the store file and decides nothing: not the
 * order of a read, a copy or an eviction, and not which row set a row belongs to.
 *
 * Reds, each planted once and seen failing:
 *
 * - the copy or the store's `data__values` join ordered by the number: the two fill orders;
 * - an eviction tie broken by `rowid`: the two fill orders under one stamp;
 * - no `AUTOINCREMENT`: the reuse case;
 * - a ledger row `REPLACE`d by a write, or rows inserted ahead of their ledger row's transaction: the
 *   orphan cases;
 * - the instance left out of the copy's or the join's ledger predicate: the two-instance case;
 * - a ledger or row table scanned rather than searched: the plans case;
 * - a number kept from one transaction to the next: the evict-and-return case.
 *
 * A store filled in hash order numbers its row sets in hash order, so it cannot show an order taken
 * from the number: each comparison is with a store filled shuffled.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  compareRowSetIds,
  type DataRouteRow,
  type DataVariant,
  type FactStore,
  isStoredRowsEvicted,
  ROW_SET_TABLES,
  type RowSetId,
  type RowSetIdOf,
  rowSetIdText,
  type RowSetRows,
} from '@vibe-agent-toolkit/resources';
import { contractRowSet, contractRowSetId, contractTsRowSet, contractTsRowSetId, uncoveredRowSetWrite } from '@vibe-agent-toolkit/resources/testing';
import { compareCodeUnits, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hydrateRunDatabase, type RelationSource, type RunDatabase } from '../../src/run-database.js';
import { ROW_SET_ID_COLUMN, queryableSpecs, rowSetSpecs } from '../../src/schema-sql.js';
import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  evictRowSetForTest,
  openSqliteFactStore,
} from '../../src/store.js';
import { storedRowSetRows, storedRowSetText } from '../fixtures.js';

/** Every row-set table: what a whole read names. */
const TABLES = rowSetSpecs().map((spec) => spec.key);

let directory: string;
const opened: FactStore[] = [];

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-row-set-numbers-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(opened.splice(0).map((store) => store.close()));
  rmSync(directory, { recursive: true, force: true });
});

/** A store under this case's directory. */
interface OpenStore {
  readonly store: FactStore;
  readonly at: string;
}

function openAt(name: string, rowSetTierBudgetBytes = DEFAULT_ROW_SET_TIER_BUDGET_BYTES): OpenStore {
  const at = safePath.join(directory, name);
  const store = openSqliteFactStore({
    directory: at,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  });
  opened.push(store);
  return { store, at };
}

/** Run `use` on a second connection to a store's file. */
function onFile<T>({ at }: OpenStore, use: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(safePath.join(at, 'projection.db'));
  try {
    return use(database);
  } finally {
    database.close();
  }
}

/** Each row set the ledger tracks, by text, with its number. */
function numbers(of: OpenStore): Map<string, number> {
  return onFile(of, (database) => new Map((database.prepare('SELECT * FROM "row_set_keys"').all() as Record<string, string | number>[])
    .map((row) => [storedRowSetText(row['contentKey'], row['instance'], row['variant']), Number(row[ROW_SET_ID_COLUMN])])));
}

/** The row sets the stored rows belong to, by text, in order; an orphan row throws. */
function rowSetsWithRows(of: OpenStore): string[] {
  return onFile(of, (database) => [...new Set(rowSetSpecs().flatMap((spec) => storedRowSetRows(database, spec).map(({ text }) => text)))].sort(compareCodeUnits));
}

/** Every member the two fill orders write: data row sets in two variants, and ts row sets, in hash order. */
const DATA_IDS = Array.from({ length: 12 }, (_, index) => [contractRowSetId(`n-${String(index)}`), contractRowSetId(`n-${String(index)}`, 'jsonc')])
  .flat().sort(compareRowSetIds);
const TS_IDS = Array.from({ length: 6 }, (_, index) => contractTsRowSetId(`n-${String(index)}`)).sort(compareRowSetIds);
const IDS: readonly RowSetId[] = [...DATA_IDS, ...TS_IDS].sort(compareRowSetIds);

/** The same members in an order far from hash order, the same on every run: 7 and the count share no factor. */
const SHUFFLED: readonly RowSetId[] = IDS.map((_, index) => IDS[(index * 7 + 3) % IDS.length] as RowSetId);

function rowsOf(id: RowSetId): RowSetRows {
  return id.instance === 'data' ? contractRowSet(id as RowSetIdOf<'data'>) : contractTsRowSet(id as RowSetIdOf<'ts'>);
}

/** Write row sets one write each, in the order given, so each is numbered in that order. */
async function fill(store: FactStore, ids: readonly RowSetId[]): Promise<void> {
  const [first, ...rest] = ids;
  if (first === undefined) return;
  await store.writeRowSets(uncoveredRowSetWrite(rowsOf(first)));
  await fill(store, rest);
}

/** Several data row sets as one write's rows, in the order given. */
function together(ids: readonly RowSetIdOf<'data'>[]): RowSetRows {
  const bundles = ids.map((id) => contractRowSet(id));
  return Object.fromEntries(TABLES.map((table) => [table, bundles.flatMap((bundle): readonly unknown[] => bundle[table])])) as unknown as RowSetRows;
}

/** What one contract data row set measures in the ledger. */
async function contractBytes(): Promise<number> {
  const probe = openAt('probe');
  await fill(probe.store, DATA_IDS.slice(0, 1));
  return onFile(probe, (database) => (database.prepare('SELECT "bytes" FROM "row_set_keys"').get() as { bytes: number }).bytes);
}

/** A route naming one data row set. */
function routeTo(id: RowSetId, index: number): DataRouteRow {
  return { root: 'root-1', path: `file-${String(index).padStart(2, '0')}.json`, blob: id.contentKey, variant: id.variant as DataVariant, state: 'facts', code: null };
}

/** The sources of a run holding `ids`: every row-set table copied, or `data__values` joined from the stored nodes. */
function tableSources(store: FactStore, ids: readonly RowSetId[]): Map<string, RelationSource> {
  return new Map(rowSetSpecs().map((spec) => [spec.name, { stored: { tier: 'rowSet', store, ids: ids.filter((id) => id.instance === spec.instance) } }]));
}

function valuesSource(store: FactStore, ids: readonly RowSetId[]): Map<string, RelationSource> {
  const data = ids.filter((id) => id.instance === 'data');
  return new Map([['data__values', { joined: { routes: data.map((id, index) => routeTo(id, index)), nodes: { stored: { tier: 'rowSet', store, ids: data } } } }]]);
}

/** Every hydrated relation's rows as they lie in the run database, `rowid` included, with no `ORDER BY`. */
async function scanned(sources: ReadonlyMap<string, RelationSource>): Promise<Record<string, readonly Record<string, unknown>[]>> {
  const database: RunDatabase = hydrateRunDatabase({ rootId: 'root-1', relations: sources });
  try {
    return Object.fromEntries([...sources.keys()].map((name) => [name, database.query(`SELECT rowid AS physical, * FROM "${name}"`)]));
  } finally {
    await database.close();
  }
}

describe('two stores holding the same row sets, one filled in hash order and one shuffled', () => {
  it('read and copy alike, rowids included', async () => {
    const [sorted, shuffled] = [openAt('sorted'), openAt('shuffled')];
    await fill(sorted.store, IDS);
    await fill(shuffled.store, SHUFFLED);
    // The premise: numbered in hash order in one store, and not in the other.
    const inHashOrder = (of: OpenStore): number[] => { const held = numbers(of); return IDS.map((id) => held.get(rowSetIdText(id)) ?? 0); };
    expect(inHashOrder(sorted)).toEqual(inHashOrder(sorted).toSorted((left, right) => left - right));
    expect(inHashOrder(shuffled)).not.toEqual(inHashOrder(shuffled).toSorted((left, right) => left - right));

    const read = { tables: TABLES };
    expect(await shuffled.store.readRowSets(IDS, read)).toStrictEqual(await sorted.store.readRowSets(IDS, read));
    const [copied, values] = [await scanned(tableSources(sorted.store, IDS)), await scanned(valuesSource(sorted.store, IDS))];
    expect(Object.entries(copied).filter(([, rows]) => rows.length === 0).map(([name]) => name), 'the contract row sets hold no condition').toEqual(['data__conditions']);
    expect(values['data__values']).toHaveLength(DATA_IDS.length);
    expect(await scanned(tableSources(shuffled.store, IDS))).toStrictEqual(copied);
    expect(await scanned(valuesSource(shuffled.store, IDS))).toStrictEqual(values);
  });

  it('evict the same members when one stamp covers them all', async () => {
    const bytes = await contractBytes();
    const kept = 5;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00.000Z') });

    const survivors = async (name: string, ids: readonly RowSetId[]): Promise<string[]> => {
      await fill(openAt(name).store, ids);
      const small = openAt(name, kept * bytes);
      await small.store.writeRowSets(uncoveredRowSetWrite(contractRowSet(contractRowSetId('last'))));
      return [...numbers(small).keys()].sort(compareCodeUnits);
    };
    const fromSorted = await survivors('sorted', DATA_IDS);
    expect(fromSorted).toHaveLength(kept);
    expect(await survivors('shuffled', SHUFFLED.filter((id) => id.instance === 'data'))).toEqual(fromSorted);
  });

  it('keep the first members by identity when an eviction takes part of one write', async () => {
    const kept = 5;
    const bytes = await contractBytes();
    const last = contractRowSetId('last');
    const survivors = async (name: string, ids: readonly RowSetIdOf<'data'>[]): Promise<string[]> => {
      await openAt(name).store.writeRowSets(uncoveredRowSetWrite(together(ids)));
      const small = openAt(name, kept * bytes);
      await small.store.writeRowSets(uncoveredRowSetWrite(contractRowSet(last)));
      return [...numbers(small).keys()].sort(compareCodeUnits);
    };
    const expected = [...DATA_IDS.slice(0, kept - 1), last].map((id) => rowSetIdText(id)).sort(compareCodeUnits);
    expect(await survivors('one-write', DATA_IDS)).toEqual(expected);
    expect(await survivors('one-write-reversed', DATA_IDS.toReversed())).toEqual(expected);
  });
});

describe('the statements that reach stored rows through the ledger', () => {
  it('search both and scan neither, however many row sets the store holds', async () => {
    const at = openAt('plans');
    await fill(at.store, IDS);
    const plans: string[] = [];
    const prepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function planned(this: DatabaseSync, sql: string) {
      if (sql.includes('"row_set_keys"')) {
        plans.push(prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row['detail'])).join('\n'));
      }
      return prepare.call(this, sql);
    });
    try {
      await scanned(tableSources(at.store, IDS));
      await scanned(valuesSource(at.store, IDS));
    } finally {
      spy.mockRestore();
    }
    // Each table and the join, each with its ledger check ahead of it.
    expect(plans).toHaveLength(2 * (TABLES.length + 1));
    for (const plan of plans) {
      expect(plan).toMatch(/SEARCH \S+ USING (?:COVERING )?INDEX sqlite_autoindex_row_set_keys_1 \(contentKey=\? AND instance=\? AND variant=\?\)/u);
      // The ids asked for and the run's own route: neither grows with the store.
      const scans = plan.split('\n').filter((step) => step.startsWith('SCAN ')).map((step) => step.split(' ')[1]);
      expect(scans.filter((name) => !['ids', 'json_each', 'r'].includes(String(name)))).toEqual([]);
    }
  });
});

describe('a row set\'s number', () => {
  it('is kept by a re-stamp and by a replace, whose rows stay reachable', async () => {
    const at = openAt('kept');
    const [a, b] = [contractRowSetId('a'), contractRowSetId('b')];
    await fill(at.store, [a, b]);
    const before = numbers(at);
    const head = { ...contractRowSet(a), dataDocuments: [], dataNodes: [] };
    await at.store.writeRowSets({ rows: head, coveredAtRead: [a] });
    await at.store.writeRowSets(uncoveredRowSetWrite(contractRowSet(b, 9)));
    expect(numbers(at)).toEqual(before);
    expect((await at.store.readRowSets([a, b], { tables: ['dataNodes'] })).rows.dataNodes).toHaveLength(2);
    expect(rowSetsWithRows(at)).toEqual([...before.keys()].sort(compareCodeUnits));
  });

  it('is never given to another row set, the newest one\'s after its eviction included', async () => {
    const at = openAt('reuse');
    const [a, b, c] = [contractRowSetId('a'), contractRowSetId('b'), contractRowSetId('c')];
    await fill(at.store, [a, b]);
    const evicted = numbers(at).get(rowSetIdText(b));
    evictRowSetForTest(at.store, b);
    await fill(at.store, [c]);
    expect(evicted).toBeDefined();
    expect([...numbers(at).values()]).not.toContain(evicted);
    const heads = (await at.store.readRowSets([a, b, c], { tables: ['dataFiles'] })).rows.dataFiles;
    expect(heads).toHaveLength(2);
    expect(new Set(heads.map((row) => row.blob))).toEqual(new Set([a.contentKey, c.contentKey]));
  });

  it('names a ledger row in every stored row after a replace, an eviction and a write rolled back', async () => {
    const at = openAt('orphans');
    const [a, b, torn, bad] = [contractRowSetId('a'), contractRowSetId('b'), contractRowSetId('torn'), contractRowSetId('torn-too')];
    await fill(at.store, [a, b]);
    await at.store.writeRowSets(uncoveredRowSetWrite(contractRowSet(a, 40)));
    evictRowSetForTest(at.store, b);
    // The second row set repeats a node's key, so SQLite refuses the write after the first is stored whole.
    const [good, broken] = [contractRowSet(torn), contractRowSet(bad)];
    const rows = Object.fromEntries(TABLES.map((table) => [table, [...good[table], ...broken[table], ...(table === 'dataNodes' ? broken[table] : [])]])) as unknown as RowSetRows;
    await expect((async () => at.store.writeRowSets(uncoveredRowSetWrite(rows)))()).rejects.toThrow(/UNIQUE/u);
    expect([...numbers(at).keys()]).toEqual([rowSetIdText(a)]);
    expect(rowSetsWithRows(at)).toEqual([rowSetIdText(a)]);
  });

  it('is looked up afresh by each read, so a row set evicted and written back is served whole', async () => {
    const at = openAt('returned');
    const [a, b] = [contractRowSetId('a'), contractRowSetId('b')];
    await fill(at.store, [a]);
    const first = await at.store.readRowSets([a], { tables: TABLES });
    const copied = await scanned(tableSources(at.store, [a]));
    const before = numbers(at).get(rowSetIdText(a));
    evictRowSetForTest(at.store, a);
    await fill(at.store, [b, a]);
    expect(numbers(at).get(rowSetIdText(a)), 'the premise: it came back under another number').not.toBe(before);
    expect(await at.store.readRowSets([a], { tables: TABLES })).toStrictEqual(first);
    expect(await scanned(tableSources(at.store, [a]))).toStrictEqual(copied);
  });

  it('is matched with its instance: another instance\'s row set of the same bytes and variant is not copied', async () => {
    const at = openAt('instances');
    const a = contractRowSetId('a');
    await fill(at.store, [a]);
    const [copied, values] = [await scanned(tableSources(at.store, [a])), await scanned(valuesSource(at.store, [a]))];
    // No two instances share a variant today, so the foreign row set is planted: ts by its ledger row, its rows in the data tables.
    onFile(at, (database) => {
      const { id } = database.prepare('INSERT INTO "row_set_keys" ("contentKey", "instance", "variant", "writtenAt", "bytes") VALUES (?, \'ts\', ?, \'2026-01-01\', 1) RETURNING "rowSetId" AS id')
        .get(a.contentKey, a.variant) as { id: number };
      for (const spec of rowSetSpecs().filter((each) => each.instance === 'data')) {
        const own = spec.columns.filter((column) => column !== 'blob' && column !== 'variant').map((column) => `"${column}"`).join(', ');
        database.prepare(`INSERT INTO "${spec.name}" ("rowSetId", ${own}) SELECT ?, ${own} FROM "${spec.name}"`).run(id);
      }
      expect(database.prepare('SELECT COUNT(*) AS n FROM "data__nodes"').get()).toEqual({ n: 2 });
    });
    expect((await at.store.readRowSets([a], { tables: ['dataNodes'] })).rows.dataNodes).toHaveLength(1);
    expect(await scanned(valuesSource(at.store, [a]))).toStrictEqual(values);
    expect(await scanned(tableSources(at.store, [a]))).toStrictEqual(copied);
  });

  it('leaves the store in no relation, row or refusal', async () => {
    const at = openAt('inside');
    const [a, gone] = [contractRowSetId('a'), contractRowSetId('gone')];
    await fill(at.store, [a, gone]);
    for (const relation of queryableSpecs()) expect(relation.createSql, relation.spec.name).not.toContain(ROW_SET_ID_COLUMN);
    const { rows } = await at.store.readRowSets([a], { tables: TABLES });
    expect(Object.keys(rows.dataFiles[0] ?? {})).toEqual([...ROW_SET_TABLES.dataFiles.columns]);
    expect(JSON.stringify([rows, await scanned(tableSources(at.store, [a])), await scanned(valuesSource(at.store, [a]))])).not.toContain(ROW_SET_ID_COLUMN);

    evictRowSetForTest(at.store, gone);
    const refused = await scanned(tableSources(at.store, [a, gone])).then(() => undefined, (error: unknown) => error);
    expect(isStoredRowsEvicted(refused)).toBe(true);
    expect((refused as { eviction: unknown }).eviction).toStrictEqual({ tier: 'rowSet', relation: 'data__files', ids: [gone] });
  });
});
