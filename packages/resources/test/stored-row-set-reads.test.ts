/**
 * The row-set tier through the run's one reader: each table of a row set is held from one read,
 * a later request reads only the tables not yet held, an id a read finds absent from the ledger is
 * forgotten whole and answered uncovered, rows joined from several reads equal one whole read's,
 * each row set's under its own id, and a write forgets the ids it files.
 */

import { createHook } from 'node:async_hooks';

import { describe, expect, it } from 'vitest';

import { orderContentKeys, type ContentKey } from '../src/content-key.js';
import { emptyRowSetRows } from '../src/projection/derived-table-registry.js';
import { ROW_SET_ID_FIELDS, rowSetIdOf, rowSetIdText, type RowSetId, type RowSetIdText } from '../src/projection/row-set-id.js';
import type { RowSetTableName } from '../src/projection/row-set-table-registry.js';
import { rowSetCoverage, STORE_REQUEST_UNMET } from '../src/projection/store-hydration.js';
import type { FactStore, RowSetRead, RowSetRequest, RowSetWrite } from '../src/projection/store.js';
import { PROJECTION_STORE_READ_FAILED_CODE, runStoredReads, type StoreReads } from '../src/projection/stored-reads.js';
import type { DataFileRow, DataNodeRow } from '../src/schemas/projection-data.js';
import { testContentKey } from '../src/testing.js';

import { NO_REDUCES } from './helpers/no-reduces.js';

/** Every row-set table, empty. */
const emptyRowSets = emptyRowSetRows;

/** One stored row set: its id, and its rows by table. */
interface StoredRowSet {
  readonly id: RowSetId;
  readonly keepsText: boolean;
  readonly rows: ReturnType<typeof emptyRowSets>;
}

/** A row set of `key` read as `json`: its head row, one document, and `nodes` node rows. */
function rowSetOf(key: ContentKey, nodes: number): StoredRowSet {
  const id = rowSetIdOf(key, 'data', 'json');
  const rows = emptyRowSets();
  rows.dataFiles.push({ blob: key, variant: 'json', documents: 1, bom: false, nodeCount: nodes, maxDepth: 1 } satisfies DataFileRow);
  rows.dataDocuments.push({ blob: key, variant: 'json', doc: 0, rootType: 'object', nodeCount: nodes, maxDepth: 1 });
  for (let ordinal = 0; ordinal < nodes; ordinal++) {
    rows.dataNodes.push({
      blob: key, variant: 'json', doc: 0, ordinal, parent: ordinal === 0 ? null : 0, pointer: ordinal === 0 ? '' : `/k${String(ordinal)}`,
      key: ordinal === 0 ? null : `k${String(ordinal)}`, idx: null, depth: ordinal === 0 ? 1 : 2, type: ordinal === 0 ? 'object' : 'number',
      value: ordinal === 0 ? null : ordinal, lexeme: ordinal === 0 ? null : String(ordinal), childCount: ordinal === 0 ? nodes - 1 : 0, tag: null, aliasOf: null,
      shadowed: false, line: ordinal + 1, column: 1,
    } satisfies DataNodeRow);
  }
  return { id, keepsText: true, rows };
}

/** What one port read was asked: the ids, as text, and the tables. */
interface AskedRead {
  readonly ids: readonly RowSetIdText[];
  readonly tables: readonly string[];
}

/**
 * The row-set members of a store, held in memory, recording every read: the rest of the port is
 * not the row-set tier's and throws. A row set's rows are answered in the order they were filed, which
 * the fixtures file in primary-key order, so a whole read is the oracle a join must equal.
 */
class RowSetStore implements FactStore {
  readonly asked: AskedRead[] = [];
  /** Set to make the next reads reject with `failure`. */
  failing = false;
  readonly failure = new Error('disk I/O error');
  /** Set to answer every requested id present, whatever the ledger holds: the presence-blind mutant. */
  presenceBlind = false;
  /** Set to answer an object of the rows by table, naming no row set: a backend that ignores the port. */
  withoutPresence = false;
  /** Set to answer without the tables of a request: a backend that ignores the port. */
  withoutTables = false;
  private readonly held = new Map<RowSetIdText, StoredRowSet>();

  /** @param rowSets - The row sets the store holds, in primary-key order */
  constructor(rowSets: readonly StoredRowSet[]) {
    for (const rowSet of rowSets) this.held.set(rowSetIdText(rowSet.id), rowSet);
  }

  /** @param id - A row set to drop from the store, ledger and rows: an eviction */
  evict(id: RowSetId): void {
    this.held.delete(rowSetIdText(id));
  }

  /**
   * @param id - A row set
   * @param table - A table
   * @returns How many reads asked for the table of the row set
   */
  readsOf(id: RowSetId, table: RowSetTableName): number {
    return this.asked.filter((read) => read.ids.includes(rowSetIdText(id)) && read.tables.includes(table)).length;
  }

  readRowSets<Table extends string>(ids: readonly RowSetId[], request: RowSetRequest<Table>): Promise<RowSetRead<Table>> {
    const texts = new Set(ids.map((id) => rowSetIdText(id)));
    this.asked.push({ ids: [...texts], tables: [...request.tables] });
    if (this.failing) return Promise.reject(this.failure);
    if (this.withoutPresence) return Promise.resolve({ rows: {} } as unknown as RowSetRead<Table>);
    const present = [...texts].filter((text) => this.presenceBlind || this.held.has(text));
    const read = present.map((text) => {
      const rows: Partial<Record<string, readonly object[]>> = this.held.get(text)?.rows ?? {};
      return [text, Object.fromEntries((this.withoutTables ? [] : request.tables).map((table) => [table, rows[table] ?? []]))] as const;
    });
    return Promise.resolve(new Map(read) as unknown as RowSetRead<Table>);
  }

  readMapRowSets(): Promise<never> { return Promise.reject(this.failure); }

  writeRowSets(write: RowSetWrite): Promise<number> {
    for (const { id, keepsText, rows } of write.sets) this.held.set(rowSetIdText(id), { id, keepsText, rows: { ...emptyRowSets(), ...rows } });
    return Promise.resolve(0);
  }

  writeBlobFacts(): Promise<void> { return Promise.reject(new Error('not the row-set tier')); }
  readBlobFacts(): never { throw new Error('not the row-set tier'); }
  writeExtent(): Promise<void> { return Promise.reject(new Error('not the row-set tier')); }
  readExtent(): never { throw new Error('not the row-set tier'); }
  readonly readReduces = NO_REDUCES.readReduces;
  readonly writeReduces = NO_REDUCES.writeReduces;
  readonly readReducedRows = NO_REDUCES.readReducedRows;
  close(): Promise<void> { return Promise.resolve(); }
  attachedTo(): never { throw new Error('not the row-set tier'); }
}

/** Two row sets, A before B in primary-key order, a store holding them, and a run's reader of it. */
function twoRowSets(): { a: StoredRowSet; b: StoredRowSet; store: RowSetStore; reads: StoreReads } {
  const [first, second] = [testContentKey('none', 'a.json'), testContentKey('none', 'b.json')].sort(orderContentKeys);
  if (first === undefined || second === undefined) throw new Error('the premise: two keys');
  const a = rowSetOf(first, 3);
  const b = rowSetOf(second, 2);
  const store = new RowSetStore([a, b]);
  return { a, b, store, reads: runStoredReads().of(store) };
}

/** The ids a head read of `ids` covers, through `reads`. */
async function coveredBy(reads: StoreReads, ids: readonly RowSetId[]): Promise<RowSetIdText[]> {
  const { covered } = rowSetCoverage(await reads.rowSets(ids, { tables: ['dataFiles'] }), ids, () => 'dataFiles');
  return covered.map((id) => rowSetIdText(id));
}

describe('a row set read through the run\'s reader', () => {
  it('reads and answers exactly the requested tables, under the row set\'s id', async () => {
    const { a, store, reads } = twoRowSets();

    const answer = await reads.rowSets([a.id], { tables: ['dataNodes'] });

    expect(answer).toStrictEqual(new Map([[rowSetIdText(a.id), { dataNodes: a.rows.dataNodes }]]));
    expect(store.asked.map((read) => read.tables)).toEqual([['dataNodes']]);
  });

  it('reads under a wider request only the tables it does not hold, each table once', async () => {
    const { a, b, store, reads } = twoRowSets();

    await reads.rowSets([a.id, b.id], { tables: ['dataFiles'] });
    const wider = await reads.rowSets([a.id, b.id], { tables: ['dataFiles', 'dataNodes'] });
    await reads.rowSets([a.id, b.id], { tables: ['dataNodes'] });

    expect(store.asked.map((read) => read.tables)).toEqual([['dataFiles'], ['dataNodes']]);
    for (const id of [a.id, b.id]) {
      for (const table of ['dataFiles', 'dataNodes'] as const) expect(store.readsOf(id, table), `${table} read once`).toBe(1);
    }
    expect([a, b].map(({ id }) => wider.get(rowSetIdText(id))?.dataNodes)).toEqual([a.rows.dataNodes, b.rows.dataNodes]);
  });

  it('joins rows from several reads into one whole read\'s rows', async () => {
    const { a, b, store } = twoRowSets();
    const whole = await store.readRowSets([a.id, b.id], { tables: ['dataFiles', 'dataDocuments', 'dataNodes', 'dataConditions'] });
    const reads = runStoredReads().of(store);

    // B's head first, then both under the whole request, asked in the reverse of key order: A is
    // read whole and B only for the tables it lacks, two reads joined.
    await reads.rowSets([b.id], { tables: ['dataFiles'] });
    const joined = await reads.rowSets([b.id, a.id], { tables: ['dataFiles', 'dataDocuments', 'dataNodes', 'dataConditions'] });

    expect(store.asked.length - 1, 'the premise: two reads joined').toBe(3);
    expect(joined).toEqual(whole);
  });

  it('shares one read per table between overlapping requests', async () => {
    const { a, store, reads } = twoRowSets();

    const answers = await Promise.all([
      reads.rowSets([a.id], { tables: ['dataFiles'] }),
      reads.rowSets([a.id], { tables: ['dataFiles', 'dataNodes'] }),
      reads.rowSets([a.id], { tables: ['dataNodes'] }),
    ]);

    expect(store.readsOf(a.id, 'dataFiles')).toBe(1);
    expect(store.readsOf(a.id, 'dataNodes')).toBe(1);
    expect(answers[2].get(rowSetIdText(a.id))?.dataNodes).toEqual(a.rows.dataNodes);
  });
});

/** How many promises `work` creates, counted from its call until it settles. */
async function promisesOf(work: () => Promise<unknown>): Promise<number> {
  let made = 0;
  const hook = createHook({ init: (_id, type) => { if (type === 'PROMISE') made += 1; } }).enable();
  try {
    await work();
  } finally {
    hook.disable();
  }
  return made;
}

/** The promises two overlapping reads and a repeated one of `count` row sets create. */
function promisesReading(count: number): Promise<number> {
  const rowSets = Array.from({ length: count }, (_, index) => rowSetOf(testContentKey('none', `${String(index)}.json`), 2));
  const reads = runStoredReads().of(new RowSetStore(rowSets));
  const ids = rowSets.map((rowSet) => rowSet.id);
  return promisesOf(async () => {
    await Promise.all([reads.rowSets(ids, { tables: ['dataFiles'] }), reads.rowSets(ids, { tables: ['dataFiles', 'dataNodes'] })]);
    await reads.rowSets(ids, { tables: ['dataNodes'] });
  });
}

describe('what a read costs', () => {
  it('is a promise per store read, never one per row set or per table of one', async () => {
    const made = await promisesReading(200);

    expect(made, 'the premise: promises are counted').toBeGreaterThan(0);
    expect(made, 'fewer than the row sets read').toBeLessThan(200);
  });
});

/** A head read of A and B, A evicted, then a read of their nodes, and a coverage read after. */
async function evictedBetweenReads(store: RowSetStore, a: StoredRowSet, b: StoredRowSet): Promise<{ before: RowSetIdText[]; nodes: RowSetRead<'dataNodes'>; after: RowSetIdText[] }> {
  const reads = runStoredReads().of(store);
  const before = await coveredBy(reads, [a.id, b.id]);
  store.evict(a.id);
  const nodes = await reads.rowSets([a.id, b.id], { tables: ['dataNodes'] });
  const after = await coveredBy(reads, [a.id, b.id]);
  return { before, nodes, after };
}

describe('a row set evicted between a head read and a later read', () => {
  // The mutant the presence check catches: to the reader, a store blind to presence is a reader
  // that joins two reads without the check. Asserted, so the seed cannot pass on a setup error.
  it('over a store blind to presence, is judged covered on the first read\'s head row with no nodes', async () => {
    const { a, b, store } = twoRowSets();
    store.presenceBlind = true;

    const { before, nodes, after } = await evictedBetweenReads(store, a, b);

    expect(before, 'the premise: both covered at the head read').toEqual([rowSetIdText(a.id), rowSetIdText(b.id)]);
    expect(after, 'the mutant covers the evicted id').toContain(rowSetIdText(a.id));
    expect(nodes.get(rowSetIdText(a.id))?.dataNodes, 'with none of its nodes').toEqual([]);
  });

  it('is forgotten whole: uncovered, and none of its rows held', async () => {
    const { a, b, store } = twoRowSets();

    const { nodes, after } = await evictedBetweenReads(store, a, b);
    const reads = runStoredReads().of(store);
    const heads = await reads.rowSets([a.id, b.id], { tables: ['dataFiles'] });

    expect(after).toEqual([rowSetIdText(b.id)]);
    expect(nodes).toStrictEqual(new Map([[rowSetIdText(b.id), { dataNodes: b.rows.dataNodes }]]));
    expect([...heads.keys()]).toStrictEqual([rowSetIdText(b.id)]);
  });

  it('stays absent for the run, reading nothing more', async () => {
    const { a, store, reads } = twoRowSets();
    await reads.rowSets([a.id], { tables: ['dataFiles'] });
    store.evict(a.id);
    await reads.rowSets([a.id], { tables: ['dataNodes'] });
    // Another process files it again: the run still holds it absent.
    await store.writeRowSets({ sets: [a], coveredAtRead: [], restampsCovered: true });
    const asked = store.asked.length;

    expect(await coveredBy(reads, [a.id]), 'absent for the run').toEqual([]);
    expect(store.asked.length, 'and read no more').toBe(asked);
  });
});

describe('a row-set write through the reader', () => {
  it('forgets the ids it files and keeps the ids covered at read', async () => {
    const { a, b, store, reads } = twoRowSets();
    await reads.rowSets([a.id, b.id], { tables: ['dataFiles'] });

    await reads.writeSets({ sets: [b], coveredAtRead: [a.id], restampsCovered: true });
    await reads.rowSets([a.id, b.id], { tables: ['dataFiles'] });

    expect(store.readsOf(a.id, 'dataFiles'), 'a covered id is not read again').toBe(1);
    expect(store.readsOf(b.id, 'dataFiles'), 'a moved id is').toBe(2);
  });
});

describe('the reader holds the port to its answer', () => {
  it('codes a rejected read as the store\'s, and reads the tables again after it', async () => {
    const { a, store, reads } = twoRowSets();

    store.failing = true;
    await expect(reads.rowSets([a.id], { tables: ['dataNodes'] })).rejects.toMatchObject({ code: PROJECTION_STORE_READ_FAILED_CODE, cause: store.failure });
    store.failing = false;
    const retried = await reads.rowSets([a.id], { tables: ['dataNodes'] });

    expect(retried.get(rowSetIdText(a.id))?.dataNodes).toEqual(a.rows.dataNodes);
  });

  it('codes a rejected read of the maps\' row sets as the store\'s too', async () => {
    const { store, reads } = twoRowSets();
    await expect(reads.mapSets([])).rejects.toMatchObject({ code: PROJECTION_STORE_READ_FAILED_CODE, cause: store.failure });
  });

  it('refuses an answer without presence', async () => {
    const { a, store } = twoRowSets();
    store.withoutPresence = true;

    await expect(runStoredReads().of(store).rowSets([a.id], { tables: ['dataFiles'] })).rejects.toMatchObject({ code: STORE_REQUEST_UNMET, tier: 'rowSet', table: 'a map' });
  });

  it('refuses an answer lacking a requested table', async () => {
    const { a, store } = twoRowSets();
    store.withoutTables = true;

    await expect(runStoredReads().of(store).rowSets([a.id], { tables: ['dataFiles'] })).rejects.toMatchObject({ code: STORE_REQUEST_UNMET, tier: 'rowSet' });
  });
});

describe('row-set coverage', () => {
  it('covers exactly the ids answered with their head row, in the ids\' order, matched whole', () => {
    const { a, b } = twoRowSets();
    const twins = ROW_SET_ID_FIELDS.map((field) => ({ ...b.id, [field]: 'other' }) as RowSetId);
    const read = new Map([[rowSetIdText(b.id), { dataFiles: b.rows.dataFiles }], [rowSetIdText(a.id), { dataFiles: [] }]]);

    const coverage = rowSetCoverage(read, [...twins, b.id, a.id], () => 'dataFiles');

    expect(coverage.covered).toEqual([b.id]);
    expect(coverage.uncovered).toEqual([...twins, a.id]);
  });
});
