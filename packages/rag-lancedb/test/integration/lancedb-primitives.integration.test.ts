/** What the one file that calls LanceDB hands back: rows as the library reads them, copied, and every call counted. */

import * as lancedb from '@lancedb/lancedb';
import { forEachInOrder, readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { registerScratchTmpdir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openRagStore } from '../../src/lancedb-primitives.js';

const scratch = registerScratchTmpdir('vat-lancedb-primitives-', { beforeEach, afterEach });

/** Values a 32-bit float holds only nearly, a text SQL must escape, and a column later rows leave out. */
const ROWS = [
  { id: "it's", vector: [0.1, -0.2, 3e-7, 1], note: 'n', count: 1.5 },
  { id: 'b', vector: [0, 0, 1, 0], note: '', count: -1 },
];

const COLUMNS = { samples: { ...ROWS[0] }, holds: { note: 'string' } };

/** The rows the library itself reads, in the form this package has always read them. */
async function asTheLibraryReads(path: string): Promise<unknown[]> {
  const connection = await lancedb.connect(path);
  const table = await connection.openTable('t');
  // eslint-disable-next-line unicorn/prefer-structured-clone -- the round trip is the form compared
  const rows = JSON.parse(JSON.stringify(await table.query().toArray())) as unknown[];
  table.close();
  connection.close();
  return rows;
}

describe('openRagStore', () => {
  it('reads the rows the library reads, vectors and nulls included, and they outlive the table', async () => {
    const path = safePath.join(scratch(), 'db');
    const store = await openRagStore(path);
    const table = await store.createTable('t', ROWS, COLUMNS);
    await table.add([{ id: 'c', vector: [1, 1, 1, 1] }]);

    const rows = await table.rows({});
    await table.close();
    await store.close();

    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row['id'] === 'c')).toEqual({ id: 'c', vector: [1, 1, 1, 1], note: null, count: null });
    expect(rows.find((row) => row['id'] === "it's")?.['vector']).toEqual([...new Float32Array([0.1, -0.2, 3e-7, 1])]);
    expect(rows).toEqual(await asTheLibraryReads(path));
  });

  it('projects, filters and limits a read, and orders a search by distance', async () => {
    const store = await openRagStore(safePath.join(scratch(), 'db'));
    const table = await store.createTable('t', ROWS, COLUMNS);

    expect(await table.rows({ where: "id = 'it''s'", columns: ['id'] })).toEqual([{ id: "it's" }]);
    expect(await table.rows({ limit: 1 })).toHaveLength(1);
    const found = await table.search([0, 0, 1, 0], { limit: 5 });
    expect(found.map((row) => [row['id'], typeof row['_distance']])).toEqual([['b', 'number'], ["it's", 'number']]);
    expect((await table.search([0, 0, 1, 0], { limit: 1 })).map((row) => row['id'])).toEqual(['b']);
    expect(await table.search([0, 0, 1, 0], { limit: 5, where: "id != 'b'" })).toHaveLength(1);
    await store.close();
  });

  it('describes, widens and empties a table', async () => {
    const store = await openRagStore(safePath.join(scratch(), 'db'));
    const table = await store.createTable('t', ROWS, COLUMNS);
    await table.addColumns({ samples: { added: 0 }, holds: { added: 'date' } });
    await table.delete("id = 'b'");

    expect(await store.tableNames()).toEqual(['t']);
    expect(await table.countRows()).toBe(1);
    expect(await (await store.openTable('t')).rows({ columns: ['id', 'added'] })).toEqual([{ id: "it's", added: null }]);
    expect(await table.fields()).toEqual([
      { name: 'id', holds: null, listSize: null },
      { name: 'vector', holds: null, listSize: 4 },
      { name: 'note', holds: 'string', listSize: null },
      { name: 'count', holds: null, listSize: null },
      { name: 'added', holds: 'date', listSize: null },
    ]);
    await store.close();
  });

  it('counts each call into the library', async () => {
    const callsOf = async <T>(work: () => Promise<T>): Promise<T> => {
      const before = readWorkCounters()['io.library.calls'];
      const result = await work();
      expect(readWorkCounters()['io.library.calls'] - before, String(work)).toBe(1);
      return result;
    };
    const store = await callsOf(() => openRagStore(safePath.join(scratch(), 'db')));
    const table = await callsOf(() => store.createTable('t', ROWS, COLUMNS));
    const same = await callsOf(() => store.openTable('t'));
    await forEachInOrder<() => Promise<unknown>>([
      () => store.tableNames(),
      () => table.fields(),
      () => table.countRows(),
      () => table.rows({}),
      () => expect(table.rows({ where: 'no such column = 1' })).rejects.toThrow(),
      () => table.search([0, 0, 1, 0], {}),
      () => table.add([{ id: 'c', vector: [1, 1, 1, 1] }]),
      () => table.addColumns({ samples: { added: 0 }, holds: {} }),
      () => table.delete("id = 'c'"),
      () => same.close(),
      () => table.close(),
      () => store.close(),
    ], async (call) => {
      await callsOf(call);
    });
  });
});
