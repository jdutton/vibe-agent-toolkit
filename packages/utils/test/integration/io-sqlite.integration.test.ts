/**
 * The SQLite primitives on real databases: what a caller gets and what is counted are the same whether
 * io is timed or not, and with timing on every statement's time is in the timer and nowhere else.
 */

import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ioTimer, type IoTimeRow } from '../../src/io/place/io-timing.js';
import { resolvedRootSpellingsOf, vatStateSpellings } from '../../src/io/place/primitives.js';
import { withPlaceRoot } from '../../src/io/place/root-store.js';
import { safePath } from '../../src/path-core.js';
import { openDatabase, openMemoryDatabase } from '../../src/sqlite.js';
import { hostileTreePerTest } from '../../src/testing/hostile-tree.js';
import { resetWorkCounterState } from '../../src/work-counters.js';
import { ioDeltaSinceReset } from '../helpers/io-delta.js';

const hostile = hostileTreePerTest('io-sqlite-');

beforeEach(() => {
  hostile.plant();
});
afterEach(() => {
  resetWorkCounterState();
  ioTimer.reset();
  hostile.clear();
});

/** The rows of the timer that are statements: calls by mode and place, without the time. */
const statementRows = (): Omit<IoTimeRow, 'ms'>[] =>
  ioTimer.read().rows.filter(({ op }) => op === 'sqlite statement').map(({ op, place, mode, calls }) => ({ op, place, mode, calls }));

/** Run `work` from a reset, inside the tree's root, timed or not. */
async function counted<T>(timed: boolean, work: () => T): Promise<T> {
  const made = resolvedRootSpellingsOf(hostile.tree().root);
  vatStateSpellings();
  resetWorkCounterState();
  ioTimer.reset();
  if (timed) ioTimer.start();
  return await withPlaceRoot(made, async () => await Promise.resolve(work()));
}

/** What a caller can see of a database it wrote, read back every way there is. */
function used(database: DatabaseSync): unknown {
  database.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, data BLOB, big INTEGER)');
  database.function('doubled', (value) => Number(value) * 2);
  const insert = database.prepare('INSERT INTO t (name, data, big) VALUES (?, ?, ?)');
  const changes = [
    insert.run('a', new Uint8Array([1, 2]), 2n ** 60n),
    insert.run(null, null, 1n),
    insert.run('c', new Uint8Array(), null),
  ];
  const select = database.prepare('SELECT id, name, data, doubled(id) AS twice FROM t ORDER BY id');
  const bigs = database.prepare('SELECT big FROM t WHERE big > $least');
  bigs.setReadBigInts(true);
  const stopped: unknown[] = [];
  for (const row of select.iterate()) {
    stopped.push(row);
    if (stopped.length === 2) break;
  }
  const seen = {
    real: database instanceof DatabaseSync,
    changes,
    all: select.all(),
    one: select.get(),
    none: database.prepare('SELECT 1 WHERE 0').get(),
    iterated: [...select.iterate()],
    stopped,
    columns: select.columns().map(({ name }) => name),
    bigs: bigs.all({ least: 5 }),
    refused: ['SELECT nope FROM t', 'SELECT', 'INSERT INTO t (id) VALUES (1)'].map((sql) => failure(() => database.prepare(sql).run())),
    refusedExec: failure(() => database.exec('nonsense')),
  };
  database.close();
  return { ...seen, closed: failure(() => select.all()) };
}

/** What `work` threw: its class, code and message. */
function failure(work: () => unknown): unknown {
  try {
    return { answered: work() };
  } catch (error: unknown) {
    const { name, message, code } = error as Error & { readonly code?: string };
    return { name, message, code };
  }
}

describe.each([
  ['in memory', () => openMemoryDatabase()],
  ['in a file', () => openDatabase('vatState', safePath.join(hostile.tree().root, 'a.db'))],
] as const)('a database %s', (_where, open) => {
  it('gives the same rows, errors and counters timed and untimed, and as Node gives them', async () => {
    const untimed = await counted(false, () => used(open()));
    const untimedCounts = ioDeltaSinceReset();
    hostile.clear();
    hostile.plant();
    const timed = await counted(true, () => used(open()));
    expect(timed).toEqual(untimed);
    expect(timed).toEqual(used(new DatabaseSync(':memory:')));
    expect(ioDeltaSinceReset()).toEqual(untimedCounts);
    expect(untimedCounts['io.sqlite.opens']).toBe(1);
  });

  it('is Node\'s own object, untouched, when io is not timed', async () => {
    const database = await counted(false, open);
    const statement = database.prepare('SELECT 1');
    const own = (of: object): string[] => ['exec', 'prepare', 'run', 'get', 'all', 'iterate'].filter((name) => Object.hasOwn(of, name));
    expect([own(database), own(statement)]).toEqual([[], []]);
    database.close();
  });
});

describe('with timing on', () => {
  it('each call is timed once: a statement that throws too, and one read row by row however far it was read', async () => {
    await counted(true, () => {
      const database = openMemoryDatabase();
      database.exec('CREATE TABLE t (id INTEGER)');
      const insert = database.prepare('INSERT INTO t VALUES (?)');
      for (const id of [1, 2, 3]) insert.run(id);
      expect(() => database.prepare('SELECT nope FROM t')).toThrow('nope');
      for (const row of database.prepare('SELECT id FROM t').iterate()) {
        expect(row).toEqual({ id: 1 });
        break;
      }
      database.close();
    });
    // The table, three prepares (one refused), three inserts and one read.
    expect(statementRows()).toEqual([{ op: 'sqlite statement', place: 'none', mode: 'sync', calls: 8 }]);
  });

  it('every way to read is timed, and so is each step of a read row by row', async () => {
    /** How often `work` was timed, and how many statements it counted as. */
    const timed = (work: () => unknown): [number, number] => {
      const statements = (): number => statementRows().reduce((sum, { calls }) => sum + calls, 0);
      const [pairsBefore, before] = [ioTimer.clockPairs, statements()];
      work();
      return [ioTimer.clockPairs - pairsBefore, statements() - before];
    };
    await counted(true, () => {
      const database = openMemoryDatabase();
      const select = database.prepare('SELECT 1 AS one UNION ALL SELECT 2');
      expect(timed(() => select.get())).toEqual([1, 1]);
      expect(timed(() => select.all())).toEqual([1, 1]);
      const rows = select.iterate() as Required<ReturnType<typeof select.iterate>>;
      expect(timed(() => rows.next())).toEqual([1, 0]);
      expect(timed(() => rows.return())).toEqual([1, 0]);
      database.close();
    });
  });

  it('a file\'s statements are timed where the file was opened', async () => {
    await counted(true, () => {
      const database = openDatabase('vatState', safePath.join(hostile.tree().root, 'a.db'));
      database.exec('CREATE TABLE t (id INTEGER)');
      database.close();
    });
    expect(statementRows()).toEqual([{ op: 'sqlite statement', place: 'root', mode: 'sync', calls: 1 }]);
    expect(ioDeltaSinceReset()).toEqual({ 'io.sqlite.opens': 1, 'io.place.root': 1 });
  });
});

it('an open that is refused is counted, and says what SQLite says', async () => {
  const at = safePath.join(hostile.tree().root, 'no-directory', 'a.db');
  const refused = await counted(false, () => failure(() => openDatabase('vatState', at)));
  expect(refused).toEqual(failure(() => new DatabaseSync(at)));
  expect(ioDeltaSinceReset()).toEqual({ 'io.sqlite.opens': 1, 'io.place.root': 1 });
});
