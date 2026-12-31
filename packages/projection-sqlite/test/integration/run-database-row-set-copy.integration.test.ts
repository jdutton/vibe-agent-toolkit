/**
 * A row-set table is hydrated by copying the store's rows inside SQLite, filtered by each row set's
 * whole identity and checked against `row_set_keys` by the same, and the
 * copy answers exactly as the rows lane does: the same rows, in the same scan order, `rowid`
 * included, for exactly the run's row sets.
 *
 * The store holds three row sets: `(A, json)`, `(A, jsonc)` and `(B, jsonc)`. A run routing
 * `(A, json)` and `(B, jsonc)` names both content keys and both variants, so a copy filtering
 * `blob IN (...) AND variant IN (...)` admits the foreign `(A, jsonc)`; only a pair match does not.
 *
 * `data__values` is joined there from the routes and those nodes: the same rows whether the nodes are
 * in hand or stored, and whether the run names them too.
 *
 * Scalar classes (spec 3.3's absolute table) are asserted through both hydration lanes: the rows
 * lane binds each row through `encodeRow`, and the copy lane keeps the class the store's writer
 * bound, since a `scalar` column has no declared type.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  type ContentKey,
  type DataConditionRow,
  type DataDocumentRow,
  type DataFileRow,
  type DataNodeRow,
  type DataRouteRow,
  type DataVariant,
  isStoredRowsEvicted,
  ROW_SET_ID_FIELDS,
  type FactStore,
  type RowSetId,
  rowSetIdOf,
  type RowSetRows,
  type RowSetSource,
  type RowSetWrite,
  type StoredRowsEvictedError,
  type WholeRowSet,
} from '@vibe-agent-toolkit/resources';
import { contractTsRowSet, contractTsRowSetId } from '@vibe-agent-toolkit/resources/testing';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hydrateRunDatabase, type RelationSource } from '../../src/run-database.js';
import { contentKey, LEDGER_IDENTITY, ROW_SET_LEDGER } from '../fixtures.js';

const A = contentKey('a');
const B = contentKey('b');
const SCALARS_BLOB = contentKey('5');

/** The data instance's four row-set tables, by SQL name, in the order a run would hydrate them. */
const ROW_SET_RELATIONS = ['data__files', 'data__documents', 'data__nodes', 'data__conditions'] as const;

type Variant = DataVariant;

/** The data instance's tables' rows: what these row sets hold. */
type DataRowSets = Pick<RowSetRows, 'dataFiles' | 'dataDocuments' | 'dataNodes' | 'dataConditions'>;

/** One scalar node's value, as the extractor hands it over. */
interface ScalarSeed {
  readonly type: 'string' | 'number' | 'boolean';
  readonly value: string | number | boolean;
  readonly lexeme: string | null;
}

/** Spec 3.3's absolute table, one node per row, in order. */
const ABSOLUTE_TABLE: readonly ScalarSeed[] = [
  { type: 'string', value: '1', lexeme: null },
  { type: 'number', value: 1, lexeme: '1' },
  { type: 'number', value: 1, lexeme: '1.0' },
  { type: 'boolean', value: true, lexeme: null },
  // 2^53+1: the double is 2^53, so the lexeme's value is lost; REAL, never INTEGER.
  { type: 'number', value: Number('9007199254740993'), lexeme: '9007199254740993' },
  { type: 'number', value: -0, lexeme: '-0' },
];

/** What `SELECT typeof(value), value` answers for {@link ABSOLUTE_TABLE}, row by row. */
const ABSOLUTE_CLASSES = [
  { class: 'text', value: '1' },
  { class: 'integer', value: 1 },
  { class: 'real', value: 1 },
  { class: 'integer', value: 1 },
  { class: 'real', value: 9_007_199_254_740_992 },
  { class: 'integer', value: 0 },
];

/** The id of one `data` row set. */
function idOf(key: ContentKey, variant: Variant): RowSetId {
  return rowSetIdOf(key, 'data', variant);
}

/** Some row sets as one write, none of them held before it: each is one content key and variant's rows. */
function writeOf(...sets: readonly DataRowSets[]): RowSetWrite {
  return { sets: sets.map((rows) => ({ id: headId(rows), keepsText: true, rows })), coveredAtRead: [], restampsCovered: true };
}

/** The id a row set's head row names. */
function headId({ dataFiles: [head] }: DataRowSets): RowSetId {
  if (head === undefined) throw new Error('a row set without a head row');
  return idOf(head.blob as ContentKey, head.variant);
}

/**
 * One row set: an array root holding one scalar node per seed, and one condition. Each variant's
 * seeds differ, so a row of the wrong variant is visible in the copied rows.
 *
 * @param key - The content key
 * @param variant - The variant
 * @param seeds - The scalar elements
 * @returns Every table's rows of it
 */
function rowSetOf(key: ContentKey, variant: Variant, seeds: readonly ScalarSeed[]): DataRowSets {
  const nodeCount = seeds.length + 1;
  const file: DataFileRow = { blob: key, variant, documents: 1, bom: false, nodeCount, maxDepth: 1 };
  const document: DataDocumentRow = { blob: key, variant, doc: 0, rootType: 'array', nodeCount, maxDepth: 1 };
  const root: DataNodeRow = {
    blob: key, variant, doc: 0, ordinal: 0, parent: null, pointer: '', key: null, idx: null, depth: 1,
    type: 'array', value: null, lexeme: null, childCount: seeds.length, tag: null, aliasOf: null, shadowed: false, line: 1, column: 1,
  };
  const elements = seeds.map((seed, index): DataNodeRow => ({
    blob: key, variant, doc: 0, ordinal: index + 1, parent: 0, pointer: `/${String(index)}`, key: null, idx: index,
    depth: 2, type: seed.type, value: seed.value, lexeme: seed.lexeme, childCount: 0, tag: null, aliasOf: null, shadowed: false, line: index + 2, column: 3,
  }));
  const condition: DataConditionRow = {
    blob: key, variant, doc: 0, seq: 0, node: null, code: 'DATA_LOSSY_NUMBER', severity: 'warning',
    message: `${variant} condition`, line: 1, column: 1,
  };
  return { dataFiles: [file], dataDocuments: [document], dataNodes: [root, ...elements], dataConditions: [condition] };
}

/** A distinct value per variant, so a foreign variant's row differs from the routed one's. */
function seedsFor(variant: Variant): readonly ScalarSeed[] {
  return [{ type: 'string', value: `${variant}-value`, lexeme: null }, { type: 'number', value: variant === 'json' ? 1 : 2, lexeme: variant === 'json' ? '1' : '2' }];
}

/** Several row sets' rows, each table concatenated. */
function rowsOf(sets: readonly DataRowSets[]): DataRowSets {
  return {
    dataFiles: sets.flatMap((set) => set.dataFiles),
    dataDocuments: sets.flatMap((set) => set.dataDocuments),
    dataNodes: sets.flatMap((set) => set.dataNodes),
    dataConditions: sets.flatMap((set) => set.dataConditions),
  };
}

/** The table's rows carried under its SQL name. */
function tableRows(rows: DataRowSets, relation: (typeof ROW_SET_RELATIONS)[number]): readonly Readonly<Record<string, unknown>>[] {
  switch (relation) {
    case 'data__files': return rows.dataFiles;
    case 'data__documents': return rows.dataDocuments;
    case 'data__nodes': return rows.dataNodes;
    case 'data__conditions': return rows.dataConditions;
  }
}

const A_JSON = rowSetOf(A, 'json', seedsFor('json'));
const A_JSONC = rowSetOf(A, 'jsonc', seedsFor('jsonc'));
const B_JSONC = rowSetOf(B, 'jsonc', seedsFor('jsonc'));
/** The routed row sets, listed out of order, so the copy's order is its own. */
const ROUTED = [idOf(B, 'jsonc'), idOf(A, 'json')];

/** The parts of an identity a built-in instance leaves empty. */
const DIGESTS = ROW_SET_ID_FIELDS.filter((field) => field.endsWith('Digest'));

let directory: string;
let store: FactStore;

beforeEach(async () => {
  __resetWorkCountersForTest();
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-row-set-copy-'));
  const { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, openSqliteFactStore } = await import('../../src/store.js');
  store = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
  await store.writeRowSets(writeOf(B_JSONC, A_JSONC, A_JSON));
});

afterEach(async () => {
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * What a statement without `ORDER BY` answers over each named relation, `rowid` included.
 *
 * @param sources - Each relation's source
 * @returns Each relation's rows, by name
 */
async function answersOf(sources: ReadonlyMap<string, RelationSource>): Promise<ReadonlyMap<string, readonly Record<string, unknown>[]>> {
  const database = hydrateRunDatabase({ rootId: 'root-1', relations: sources });
  try {
    return new Map([...sources.keys()].map((name) => [name, database.query(`SELECT rowid AS physical, * FROM "${name}"`)]));
  } finally {
    await database.close();
  }
}

/** Every row-set table from one source. */
function everyTable(source: (relation: (typeof ROW_SET_RELATIONS)[number]) => RelationSource): ReadonlyMap<string, RelationSource> {
  return new Map(ROW_SET_RELATIONS.map((relation) => [relation, source(relation)]));
}

/** The stored source for `ids`. */
function storedSource(ids: readonly RowSetId[]): RelationSource {
  return { stored: { tier: 'rowSet', store, ids } };
}

/** Remove one row set as the store's eviction does, from a second connection: its rows and its ledger row. */
function evictFromAnotherConnection(id: RowSetId, options: { readonly keepRows: boolean }): void {
  const evictor = new DatabaseSync(safePath.join(directory, 'projection.db'));
  try {
    const gone = evictor.prepare(`SELECT "rowSetId" FROM ${ROW_SET_LEDGER} WHERE (${LEDGER_IDENTITY}) = (${ROW_SET_ID_FIELDS.map(() => '?').join(', ')})`)
      .get(...ROW_SET_ID_FIELDS.map((field) => id[field])) as { rowSetId: number };
    evictor.prepare('DELETE FROM "row_set_keys" WHERE "rowSetId" = ?').run(gone.rowSetId);
    if (!options.keepRows) {
      for (const relation of ROW_SET_RELATIONS) evictor.prepare(`DELETE FROM "${relation}" WHERE "rowSetId" = ?`).run(gone.rowSetId);
    }
  } finally {
    evictor.close();
  }
}

/** Hydrate, and return what it threw. */
function thrownBy(sources: ReadonlyMap<string, RelationSource>): unknown {
  try {
    hydrateRunDatabase({ rootId: 'root-1', relations: sources });
  } catch (error) {
    return error;
  }
  return undefined;
}

/**
 * File the twin first and ask for `asked`: refused, never answered by the twin's rows. Then file both,
 * and each copy answers its own rows, in every table.
 *
 * @param asked - One row set
 * @param twin - Another, whose id differs in one part and whose rows differ
 * @param tables - Each table of their instance, by SQL name, with the key its rows are under
 */
async function expectCopiedApart(asked: WholeRowSet, twin: WholeRowSet, tables: Readonly<Record<string, string>>): Promise<void> {
  const [relation = ''] = Object.keys(tables);
  await store.writeRowSets({ sets: [twin], coveredAtRead: [], restampsCovered: true });
  const thrown = thrownBy(new Map([[relation, storedSource([asked.id])]]));
  expect(isStoredRowsEvicted(thrown), String(thrown)).toBe(true);
  expect((thrown as StoredRowsEvictedError).eviction).toStrictEqual({ tier: 'rowSet', relation, ids: [asked.id] });

  await store.writeRowSets({ sets: [asked], coveredAtRead: [], restampsCovered: true });
  for (const { id, rows } of [asked, twin]) {
    const from = (source: (key: string) => RelationSource): Map<string, RelationSource> => new Map(Object.entries(tables).map(([name, key]) => [name, source(key)]));
    const copied = await answersOf(from(() => storedSource([id])));
    expect(copied).toStrictEqual(await answersOf(from((key) => ({ rows: (rows[key] ?? []) as readonly Readonly<Record<string, unknown>>[] }))));
  }
}

describe('copying a row-set table from the store', () => {
  it('answers exactly as the rows lane: the routed pairs only, never the foreign variant of the same bytes', async () => {
    const routedRows = rowsOf([A_JSON, B_JSONC]);
    const fromRows = await answersOf(everyTable((relation) => ({ rows: tableRows(routedRows, relation) })));
    const copied = await answersOf(everyTable(() => storedSource(ROUTED)));
    expect(copied).toStrictEqual(fromRows);
    for (const relation of ROW_SET_RELATIONS) {
      const pairs = new Set((copied.get(relation) ?? []).map((row) => `${String(row['blob'])}/${String(row['variant'])}`));
      expect(pairs, `${relation}: no row of (A, jsonc)`).toStrictEqual(new Set([`${String(A)}/json`, `${String(B)}/jsonc`]));
    }
    expect(copied.get('data__nodes'), 'the control is not vacuous').toHaveLength(routedRows.dataNodes.length);
  });

  it('copies an id named twice once, and counts every copied row', async () => {
    __resetWorkCountersForTest();
    const copied = await answersOf(new Map([['data__nodes', storedSource([idOf(A, 'json'), idOf(A, 'json')])]]));
    expect(copied.get('data__nodes')).toHaveLength(A_JSON.dataNodes.length);
    expect(readWorkCounters()['hydration.rows.copied']).toBe(A_JSON.dataNodes.length);
  });

  it('refuses, naming exactly the evicted id, when a routed row set left the ledger before the copy', () => {
    evictFromAnotherConnection(idOf(B, 'jsonc'), { keepRows: false });
    const thrown = thrownBy(everyTable(() => storedSource(ROUTED)));
    expect(isStoredRowsEvicted(thrown), String(thrown)).toBe(true);
    expect((thrown as StoredRowsEvictedError).eviction).toStrictEqual({ tier: 'rowSet', relation: 'data__files', ids: [idOf(B, 'jsonc')] });
  });

  it('checks the ledger by the whole identity: another variant of the same bytes held does not hold the routed one', () => {
    // (A, jsonc) stays in the ledger; (A, json) leaves it, its rows left behind as a torn write would.
    evictFromAnotherConnection(idOf(A, 'json'), { keepRows: true });
    const thrown = thrownBy(new Map([['data__nodes', storedSource(ROUTED)]]));
    expect(isStoredRowsEvicted(thrown), String(thrown)).toBe(true);
    expect((thrown as StoredRowsEvictedError).eviction).toStrictEqual({ tier: 'rowSet', relation: 'data__nodes', ids: [idOf(A, 'json')] });
  });

  it.each(DIGESTS)('copies the row set asked for and never one that differs in %s alone, whichever was filed first', async (field) => {
    const id = idOf(B, 'json');
    await expectCopiedApart({ id, keepsText: true, rows: rowSetOf(B, 'json', seedsFor('json')) }, { id: { ...id, [field]: 'another' }, keepsText: true, rows: rowSetOf(B, 'json', seedsFor('jsonc')) }, {
      data__files: 'dataFiles', data__documents: 'dataDocuments', data__nodes: 'dataNodes', data__conditions: 'dataConditions',
    });
  });

  it.each(DIGESTS)('and so for a ts row set (%s)', async (field) => {
    const { id, rows } = contractTsRowSet(contractTsRowSetId('copied'));
    const foreign = { ...rows, tsImports: rows.tsImports.map((row) => ({ ...row, specifier: './foreign.js' })) };
    await expectCopiedApart({ id, keepsText: true, rows }, { id: { ...id, [field]: 'another' }, keepsText: true, rows: foreign }, {
      ts__files: 'tsFiles', ts__imports: 'tsImports', ts__import_names: 'tsImportNames', ts__exports: 'tsExports',
    });
  });

  it('refuses a source of the wrong tier for the relation', () => {
    expect(thrownBy(new Map([['data__nodes', { stored: { tier: 'blob', store, contentKeys: [A] } }]]))).toBeInstanceOf(TypeError);
    expect(thrownBy(new Map([['blob_references', storedSource(ROUTED)]]))).toBeInstanceOf(TypeError);
    expect(thrownBy(new Map([['data__nodes', storedSource([contractTsRowSetId('of-another-instance')])]]))).toBeInstanceOf(TypeError);
  });

  it('refuses a stored source for a partitioned table, which is not copy-eligible', () => {
    expect(String(thrownBy(new Map([['harness_blob_facts', { stored: { tier: 'blob', store, contentKeys: [A] } }]])))).toMatch(/cannot be copied/u);
  });
});

/** `typeof(value)` and `value` of every scalar node, in node order. */
async function classesOf(source: RelationSource): Promise<readonly Record<string, unknown>[]> {
  const database = hydrateRunDatabase({ rootId: 'root-1', relations: new Map([['data__nodes', source]]) });
  try {
    // Spread into plain objects: SQLite's rows carry no prototype, and the strict compare reads it.
    return database.query('SELECT typeof("value") AS class, "value" AS value FROM "data__nodes" WHERE "parent" IS NOT NULL ORDER BY "ordinal"')
      .map((row) => ({ ...row }));
  } finally {
    await database.close();
  }
}

describe('scalar classes through both hydration lanes', () => {
  const scalars = rowSetOf(SCALARS_BLOB, 'json', ABSOLUTE_TABLE);

  it('binds each class from the row on the rows lane (encodeRow)', async () => {
    expect(await classesOf({ rows: scalars.dataNodes })).toStrictEqual(ABSOLUTE_CLASSES);
  });

  it('keeps the class the store bound on the copy lane', async () => {
    await store.writeRowSets(writeOf(scalars));
    expect(await classesOf(storedSource([idOf(SCALARS_BLOB, 'json')]))).toStrictEqual(ABSOLUTE_CLASSES);
  });
});

describe('data__values, joined from the routes and the nodes', () => {
  const TWICE = nodesWithShadow();
  const ROWS = { rows: rowsOf([A_JSON, B_JSONC, TWICE]).dataNodes };
  const IDS = [...ROUTED, idOf(SCALARS_BLOB, 'json')];
  /** Two paths on one row set, a route per variant, and pairs with stored nodes that are not `facts`. */
  const ROUTES: readonly DataRouteRow[] = [
    routeOf('a.json', A, 'json'),
    routeOf('again/a.json', A, 'json'),
    routeOf('b.jsonc', B, 'jsonc'),
    { ...routeOf('bad.json', A, 'json'), state: 'defective', code: 'DATA_PARSE_ERROR' },
    { ...routeOf('gone.json', A, 'json'), blob: null, state: 'refused', code: 'BLOB_UNREADABLE' },
    routeOf('twice.json', SCALARS_BLOB, 'json'),
  ];
  const EXPECTED = [
    ['a.json', 'json', '', null], ['a.json', 'json', '/0', 'json-value'], ['a.json', 'json', '/1', 1],
    ['again/a.json', 'json', '', null], ['again/a.json', 'json', '/0', 'json-value'], ['again/a.json', 'json', '/1', 1],
    ['b.jsonc', 'jsonc', '', null], ['b.jsonc', 'jsonc', '/0', 'jsonc-value'], ['b.jsonc', 'jsonc', '/1', 2],
    ['twice.json', 'json', '', null], ['twice.json', 'json', '/a', 'last'],
  ].map(([path, variant, pointer, value], at) => ({ place: at + 1, path, variant, pointer, value }));

  beforeEach(async () => {
    await store.writeRowSets(writeOf(TWICE));
    __resetWorkCountersForTest();
  });

  /** The two sources, each with `data__nodes` named beside the join or not. */
  const ARMS: readonly { readonly name: string; readonly nodes: () => RowSetSource; readonly beside: boolean; readonly written: number; readonly copied: number }[] = [
    { name: 'rows in hand', nodes: () => ROWS, beside: false, written: ROUTES.length + ROWS.rows.length, copied: EXPECTED.length },
    { name: 'rows in hand, data__nodes named', nodes: () => ROWS, beside: true, written: ROUTES.length + ROWS.rows.length, copied: EXPECTED.length },
    { name: 'the store', nodes: () => storedNodes(IDS), beside: false, written: ROUTES.length, copied: EXPECTED.length },
    { name: 'the store, data__nodes named', nodes: () => storedNodes(IDS), beside: true, written: ROUTES.length, copied: EXPECTED.length + ROWS.rows.length },
  ];

  it.each(ARMS)('answers each facts route its unshadowed nodes in canonical order, from $name', async ({ nodes: sourceOfNodes, beside, written, copied }) => {
    const nodes = sourceOfNodes();
    const database = hydrateRunDatabase({
      rootId: 'root-1',
      relations: new Map<string, RelationSource>([['data__values', { joined: { routes: ROUTES, nodes } }], ...(beside ? [['data__nodes', nodes] as const] : [])]),
    });
    try {
      expect(database.query(EVERY_ROW).map((row) => ({ ...row }))).toStrictEqual(EXPECTED);
      // What the join filled for itself is gone: a relation nobody named refuses, never answers.
      expect(() => database.query('SELECT COUNT(*) FROM "data__routes"')).toThrow(/no such table/u);
      if (beside) expect(database.query('SELECT COUNT(*) AS n FROM "data__nodes"')[0]?.['n']).toBe(ROWS.rows.length);
      else expect(() => database.query('SELECT COUNT(*) FROM "data__nodes"')).toThrow(/no such table/u);
    } finally {
      await database.close();
    }
    const counters = readWorkCounters();
    expect([counters['hydration.writes'], counters['hydration.rows.written'], counters['hydration.rows.copied']]).toStrictEqual([1, written, copied]);
  });

  // A pointer read back through JavaScript is cut at a NUL by some Node 22 releases, which made these
  // two keys one; joined inside SQLite they stay two rows.
  it('keeps two keys that differ only past a NUL apart', async () => {
    const blob = contentKey('6');
    const [root, first, second] = rowSetOf(blob, 'json', seedsFor('json')).dataNodes;
    const keyed = (node: DataNodeRow | undefined, key: string): DataNodeRow[] => (node === undefined ? [] : [{ ...node, key, idx: null, pointer: `/${key}` }]);
    const rows = { ...rowSetOf(blob, 'json', seedsFor('json')), dataNodes: [...(root === undefined ? [] : [root]), ...keyed(first, '\0a'), ...keyed(second, '\0b')] };
    await store.writeRowSets(writeOf(rows));
    const database = hydrateRunDatabase({ rootId: 'root-1', relations: new Map([['data__values', { joined: { routes: [routeOf('nul.json', blob, 'json')], nodes: storedNodes([idOf(blob, 'json')]) } }]]) });
    try {
      expect(database.query('SELECT hex(pointer) AS pointer FROM "data__values"').map((row) => row['pointer'])).toStrictEqual(['', '2F0061', '2F0062']);
    } finally {
      await database.close();
    }
  });

  // One digest stands for all: the join takes the ledger's numbers of the ids, whose match on every
  // field the copy's cases hold.
  it('joins the nodes of the ids it was given, digests and all, and no twin\'s', async () => {
    const twin = { ...idOf(A, 'json'), codeDigest: 'c1' };
    await store.writeRowSets({ sets: [{ id: twin, keepsText: true, rows: rowSetOf(A, 'json', seedsFor('jsonc')) }], coveredAtRead: [], restampsCovered: true });
    const joined = async (...ids: RowSetId[]): Promise<unknown[]> => (await valuesOf([routeOf('a.json', A, 'json')], ids)).map((row) => row['value']);
    expect(await joined(idOf(A, 'json'))).toStrictEqual([null, 'json-value', 1]);
    expect(await joined(twin)).toStrictEqual([null, 'jsonc-value', 2]);
    // Another row set of the first one's instance beside it does not let the first one in.
    expect(await joined(twin, idOf(SCALARS_BLOB, 'json'))).toStrictEqual([null, 'jsonc-value', 2]);
  });

  it('refuses, naming data__values and the evicted id, when a routed row set left the ledger before the join', () => {
    evictFromAnotherConnection(idOf(B, 'jsonc'), { keepRows: true });
    const thrown = thrownBy(new Map([['data__values', { joined: { routes: ROUTES, nodes: storedNodes(IDS) } }]]));
    expect(isStoredRowsEvicted(thrown), String(thrown)).toBe(true);
    expect((thrown as StoredRowsEvictedError).eviction).toStrictEqual({ tier: 'rowSet', relation: 'data__values', ids: [idOf(B, 'jsonc')] });
  });

  it('refuses a join into another relation, and one whose routes or nodes the run hydrates from elsewhere', () => {
    const joined: RelationSource = { joined: { routes: ROUTES, nodes: ROWS } };
    expect(String(thrownBy(new Map([['data__nodes', joined]])))).toMatch(/not joined from routes and nodes/u);
    expect(String(thrownBy(new Map<string, RelationSource>([['data__values', joined], ['data__routes', { rows: ROUTES }]])))).toMatch(/joined from its own routes and nodes/u);
    expect(String(thrownBy(new Map<string, RelationSource>([['data__values', joined], ['data__nodes', storedSource(IDS)]])))).toMatch(/joined from its own routes and nodes/u);
  });
});

const EVERY_ROW = 'SELECT rowid AS place, path, variant, pointer, value FROM "data__values"';

/** `data__values` joined in the store from `routes`, for `ids`. */
async function valuesOf(routes: readonly DataRouteRow[], ids: readonly RowSetId[]): Promise<readonly Record<string, unknown>[]> {
  const database = hydrateRunDatabase({ rootId: 'root-1', relations: new Map([['data__values', { joined: { routes, nodes: storedNodes(ids) } }]]) });
  try {
    return database.query(EVERY_ROW).map((row) => ({ ...row }));
  } finally {
    await database.close();
  }
}

/** The nodes' stored source for `ids`. */
function storedNodes(ids: readonly RowSetId[]): RowSetSource {
  return { stored: { tier: 'rowSet', store, ids } };
}

/** One `facts` route. */
function routeOf(path: string, blob: ContentKey, variant: Variant): DataRouteRow {
  return { root: 'root-1', path, blob, variant, state: 'facts', code: null };
}

/** `{"a": "first", "a": "last"}` as a row set: the first `/a` shadowed. */
function nodesWithShadow(): DataRowSets {
  const set = rowSetOf(SCALARS_BLOB, 'json', [{ type: 'string', value: 'first', lexeme: null }, { type: 'string', value: 'last', lexeme: null }]);
  return { ...set, dataNodes: set.dataNodes.map((node) => (node.parent === null ? { ...node, type: 'object' } : { ...node, pointer: '/a', key: 'a', idx: null, shadowed: node.value === 'first' })) };
}
