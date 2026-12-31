/**
 * The tables of an adopter's map, filled by the backend from the routes and the row sets: the same rows whether the row
 * sets are in hand or in the store, each value as the map gave it, and nothing of any other map's.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';

import {
  type ContentKey,
  type FactStore,
  isStoredRowsEvicted,
  MAP_ROW_SET_TABLES,
  type MapRelations,
  type MapRowRow,
  PROJECTION_STATEMENT_REFUSED_CODE,
  type RowSetId,
  rowSetIdText,
  type RowSetWrite,
} from '@vibe-agent-toolkit/resources';
import { encodedRows, MAP_INSTANCE, mapRoutesSpec, mapTableSpec } from '@vibe-agent-toolkit/resources/testing';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { insertMapTableSql } from '../../src/map-tables.js';
import { hydrateRunDatabase, type RunDatabase } from '../../src/run-database.js';
import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, evictRowSetForTest, openSqliteFactStore } from '../../src/store.js';
import { bytesByMember, contentKey, rowSetLedgerBytes, storedRowSetRows } from '../fixtures.js';

let directory: string;
let store: FactStore;
beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-map-tables-'));
  store = openSqliteFactStore({
    directory, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  });
});
afterEach(async () => {
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

/** Two tables, so a row of one could be taken for the other's. */
const TABLES: Parameters<typeof encodedRows>[1] = {
  values: { flag: { type: 'boolean', nullable: true }, whole: { type: 'integer', nullable: true }, real: { type: 'real', nullable: true }, words: { type: 'text', max: 100, nullable: true } },
  marks: { whole: { type: 'integer' } },
};
type Values = { flag: boolean | null; whole: number | null; real: number | null; words: string | null };
const NONE: Values = { flag: null, whole: null, real: null, words: null };

function idOf(key: ContentKey): RowSetId {
  return { contentKey: key, variant: 'raw', instance: MAP_INSTANCE, parametersDigest: 'p', codeDigest: 'c', tablesDigest: 't', runtimeDigest: 'r', mapsBelowDigest: '' };
}

interface File { readonly path: string; readonly key: ContentKey; readonly state?: 'defective' }

/** One map's relations over some files, all of whose rows are in `rowSets`. */
function relationsOf(files: readonly File[], rowSets: MapRelations['rowSets'], map = 'm'): MapRelations {
  return {
    routes: { spec: mapRoutesSpec(map), rows: files.map(({ path, key, state }) => ({ root: 'r', path, blob: key, variant: 'raw', state: state ?? 'facts', code: state === undefined ? null : 'MADE_UP' })) },
    tables: Object.entries(TABLES).map(([table, columns]) => mapTableSpec(map, table, columns)),
    rowSets,
  };
}

const rowSet = (id: RowSetId, rows: readonly MapRowRow[]): RowSetWrite['sets'][number] => ({ id, keepsText: true, rows: { mapFailures: [], mapRows: rows } });

async function withMaps<T>(maps: readonly MapRelations[], use: (database: RunDatabase) => T): Promise<T> {
  const database = hydrateRunDatabase({ rootId: 'r', relations: new Map() });
  try {
    await database.writeMaps(maps);
    return use(database);
  } finally {
    await database.close();
  }
}

/** What a statement answers of some files, first with their rows in hand and then from the store. */
async function bothWays(files: readonly File[], sets: readonly { readonly id: RowSetId; readonly rows: readonly MapRowRow[] }[], sql: string): Promise<{ readonly inHand: unknown; readonly stored: unknown }> {
  await store.writeRowSets({ sets: sets.map(({ id, rows }) => rowSet(id, rows)), coveredAtRead: [], restampsCovered: true });
  const answer = (rowSets: MapRelations['rowSets']): Promise<unknown> => withMaps([relationsOf(files, rowSets)], (database) => database.query(sql));
  return {
    inHand: await answer({ rows: sets.flatMap(({ rows }) => rows) }),
    stored: await answer({ stored: { store, instance: idOf(A) } }),
  };
}

const [A, B] = [contentKey('a'), contentKey('b')];

describe('the tables of a map', () => {
  /** What JSON or SQLite could bend. The awkward reals are ones SQLite's own reading of JSON gets wrong on some versions. */
  const VALUES: readonly Values[] = [
    NONE,
    { flag: true, whole: 1, real: 1, words: '' },
    { flag: false, whole: Number.MAX_SAFE_INTEGER, real: 1.5, words: 'null' },
    { ...NONE, whole: Number.MIN_SAFE_INTEGER, real: Number.MAX_VALUE, words: 'a\u2028b\u2029c' },
    // JSON writes -0 as 0.
    { ...NONE, whole: -0, real: -0 },
    { ...NONE, whole: 0, real: Number.MIN_VALUE, words: '\u{1F600}"\\\n\t\u0001\uFFFF' },
    ...[0.1 + 0.2, 2 ** 53 + 2, 5e-324, 1.7976931348623155e308, 8.713064197782923e205, 5.892471375825104e-246, 123456789.12345679].map((real) => ({ ...NONE, real })),
  ];

  it('hold every value as the map gave it, with the row sets in hand and from the store', async () => {
    const id = idOf(A);
    const sets = [{ id, rows: encodedRows(id, TABLES, { values: VALUES, marks: [] }) }];
    const answers = await bothWays([{ path: 'a.txt', key: A }], sets, 'SELECT flag, whole, real, words, typeof(whole) AS w, typeof(real) AS r FROM m__values ORDER BY seq');
    const expected = VALUES.map(({ flag, whole, real, words }) => ({
      flag: flag === null ? null : Number(flag), whole: whole === 0 ? 0 : whole, real: real === 0 ? 0 : real, words, w: whole === null ? 'null' : 'integer', r: real === null ? 'null' : 'real',
    }));
    expect(answers).toEqual({ inHand: expected, stored: expected });
  });

  it('give each file its content\'s rows, table by table, in the order of the files and no other', async () => {
    const [a, b] = [idOf(A), idOf(B)];
    const sets = [
      { id: a, rows: encodedRows(a, TABLES, { values: [], marks: [{ whole: 1 }, { whole: 2 }] }) },
      { id: b, rows: encodedRows(b, TABLES, { values: [NONE], marks: [{ whole: 3 }] }) },
    ];
    const files: File[] = [{ path: 'z.txt', key: A }, { path: 'b.txt', key: B }, { path: 'c.txt', key: A }, { path: 'bad.txt', key: B, state: 'defective' }];
    const expected = [['b.txt', 0, 3], ['c.txt', 0, 1], ['c.txt', 1, 2], ['z.txt', 0, 1], ['z.txt', 1, 2]].map(([path, seq, whole]) => ({ path, seq, whole }));
    expect(await bothWays(files, sets, 'SELECT path, seq, whole FROM m__marks')).toEqual({ inHand: expected, stored: expected });
  });

  it.each(['parametersDigest', 'codeDigest', 'tablesDigest', 'runtimeDigest', 'mapsBelowDigest'])('take no row filed of the same content under another %s', async (field) => {
    const mine = idOf(A);
    const other: RowSetId = { ...mine, [field]: 'another' };
    await store.writeRowSets({ sets: [mine, other].map((id, at) => rowSet(id, encodedRows(id, TABLES, { values: [], marks: [{ whole: at }] }))), coveredAtRead: [], restampsCovered: true });
    const answered = await withMaps([relationsOf([{ path: 'a.txt', key: A }], { stored: { store, instance: mine } })], (database) => database.query('SELECT whole FROM m__marks'));
    expect(answered).toEqual([{ whole: 0 }]);
  });

  it('refuse a row set that left the store, though it had no row to miss', async () => {
    const id = idOf(A);
    await store.writeRowSets({ sets: [rowSet(id, [])], coveredAtRead: [], restampsCovered: true });
    evictRowSetForTest(store, id);
    const error: unknown = await withMaps([relationsOf([{ path: 'a.txt', key: A }], { stored: { store, instance: id } })], () => undefined).catch((thrown: unknown) => thrown);
    expect(isStoredRowsEvicted(error)).toBe(true);
  });

  it('exist with no row when no file has one, are read by name alone, and no table the maps\' rows are kept in exists', async () => {
    await withMaps([relationsOf([], { rows: [] })], (database) => {
      expect(database.query('SELECT * FROM m__values')).toStrictEqual([]);
      expect(() => database.query("SELECT seq FROM 'm__values'")).toThrow('single-quoted');
      expect(() => database.query('SELECT * FROM map_rows')).toThrow('no such table: map_rows');
    });
  });

  it('are filled in the order of the routes, then of the rows, by the statement itself: SQLite gives it today unasked, and need not', () => {
    const sql = insertMapTableSql(mapTableSpec('m', 'marks', TABLES['marks'] ?? {}), 'm__routes', { in: 'run' });
    expect(sql).toMatch(/ ORDER BY r\.rowid, \S*"seq"$/u);
  });

  it('are joined on `root`, `path` and `seq` by their key, which needs no `variant`', async () => {
    const files: File[] = [{ path: 'b.txt', key: B }, { path: 'a.txt', key: A }];
    const rows = [A, B].flatMap((key) => encodedRows(idOf(key), TABLES, { values: [], marks: [{ whole: 1 }, { whole: 0 }] }));
    const join = 'SELECT l.path, l.seq, r.seq AS other FROM m__marks l JOIN m__marks r ON r.root = l.root AND r.path = l.path AND r.seq = l.whole ORDER BY l.path, l.seq';
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    try {
      await withMaps([relationsOf(files, { rows })], (database) => {
        expect(database.query(join)).toEqual([['a.txt', 0, 1], ['a.txt', 1, 0], ['b.txt', 0, 1], ['b.txt', 1, 0]].map(([path, seq, other]) => ({ path, seq, other })));
        const connection = prepare.mock.contexts.at(-1) as DatabaseSync;
        const plan = connection.prepare(`EXPLAIN QUERY PLAN ${join}`).all().map(({ detail }) => String(detail));
        expect(plan).toContainEqual(expect.stringMatching(/^SEARCH r USING .*\(root=\? AND path=\? AND seq=\?\)$/u));
      });
    } finally {
      prepare.mockRestore();
    }
  });

  it('give no statement the function that filled them', async () => {
    const rows = encodedRows(idOf(A), TABLES, { values: [], marks: [{ whole: 1 }] });
    await withMaps([relationsOf([{ path: 'a.txt', key: A }], { rows })], (database) => {
      expect(database.query('SELECT whole FROM m__marks')).toEqual([{ whole: 1 }]);
      expect(() => database.query("SELECT vat_json_real('1') FROM m__marks")).toThrow(expect.objectContaining({ code: PROJECTION_STATEMENT_REFUSED_CODE, message: 'no such function: vat_json_real' }));
    });
  });
});

describe('what a map\'s row set costs the store', () => {
  it('is its ledger entry alone when the map found nothing in the file', async () => {
    const [none, some] = [idOf(A), idOf(B)];
    await store.writeRowSets({ sets: [rowSet(none, []), rowSet(some, encodedRows(some, TABLES, { values: [], marks: [{ whole: 1 }] }))], coveredAtRead: [], restampsCovered: true });
    const rows = bytesByMember(directory, (database) => Object.values(MAP_ROW_SET_TABLES).flatMap((spec) => storedRowSetRows(database, spec)));
    expect(Object.keys(rows)).toStrictEqual([rowSetIdText(some)]);
    const { [rowSetIdText(none)]: empty, [rowSetIdText(some)]: full } = rowSetLedgerBytes(directory);
    expect((full ?? 0) - (empty ?? 0)).toBe(rows[rowSetIdText(some)]);
    const held = await store.readRowSets([none, idOf(contentKey('c'))], { tables: ['mapFailures'] });
    expect([...held.keys()]).toStrictEqual([rowSetIdText(none)]);
  });
});

const MAPS = 3;

/** How many statements one step runs. */
async function statementsOf(step: () => Promise<unknown>): Promise<number> {
  const spies = (['all', 'get', 'iterate', 'run'] as const).map((method) => vi.spyOn(StatementSync.prototype, method));
  try {
    await step();
    return spies.reduce((total, { mock }) => total + mock.calls.length, 0);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** The statements of each step over some files, every other of which each map fails on. */
async function costOf(fileCount: number): Promise<Readonly<Record<'read' | 'copy' | 'restamp', number>>> {
  const files = Array.from({ length: fileCount }, (_, at): File => ({ path: `${String(at)}.txt`, key: contentKey(`${String(fileCount)} ${String(at)}`), ...(at % 2 === 1 && { state: 'defective' }) }));
  const instances = Array.from({ length: MAPS }, (_, map): RowSetId => ({ ...idOf(A), codeDigest: `map ${String(map)}` }));
  const sets = instances.flatMap((instance) => files.map(({ key, state }) => {
    const id = { ...instance, contentKey: key };
    const failure = { blob: key, variant: 'raw', code: 'MADE_UP', message: 'm', thrown: null, withheld: false };
    return state === undefined ? rowSet(id, encodedRows(id, TABLES, { values: [], marks: [{ whole: 1 }] })) : { id, keepsText: true, rows: { mapFailures: [failure], mapRows: [] } };
  }));
  const ids = sets.map(({ id }) => id);
  await store.writeRowSets({ sets, coveredAtRead: [], restampsCovered: true });
  let failed = 0;
  const read = await statementsOf(async () => {
    const answers = await store.readMapRowSets(instances.map((instance) => ({ instance, variant: 'raw', contentKeys: files.map(({ key }) => key) })));
    for (const { missing, failures } of answers) failed += failures.length + missing.length;
  });
  expect(failed).toBe(MAPS * fileCount / 2);
  const copy = await statementsOf(() => withMaps(instances.map((instance, map) => relationsOf(files, { stored: { store, instance } }, `m${String(map)}`)), (database) => {
    for (const map of instances.keys()) expect(database.query(`SELECT COUNT(*) AS n FROM m${String(map)}__marks`)).toEqual([{ n: fileCount / 2 }]);
  }));
  const restamp = await statementsOf(() => store.writeRowSets({ sets: [], coveredAtRead: ids, restampsCovered: true }));
  // The run's own routes are inserted one by one, for they are in hand.
  return { read, copy: copy - MAPS * fileCount, restamp };
}

describe('what serving maps from the store asks of SQLite', () => {
  it('is as many statements for forty files as for four', async () => {
    const few = await costOf(4);
    expect(await costOf(40)).toStrictEqual(few);
    expect(few.read).toBeLessThanOrEqual(3 * MAPS);
  });
});
