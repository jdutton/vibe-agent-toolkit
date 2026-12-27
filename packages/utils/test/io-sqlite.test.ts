/**
 * The SQLite primitives on databases in memory: what a caller gets and what is counted are the same
 * whether io is timed or not, and with timing on every statement's time is in the timer and nowhere
 * else. What a file adds, its place and a refused open, is in `integration/io-sqlite.integration.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { ioTimer } from '../src/io/place/io-timing.js';
import { openMemoryDatabase } from '../src/sqlite.js';

import { expectSameTimedAndUntimed, ownMethods, resetTimed, statementRows, used } from './helpers/sqlite-use.js';

afterEach(() => {
  resetTimed(false);
});

it('gives the same rows, errors and counters timed and untimed, and as Node gives them', async () => {
  await expectSameTimedAndUntimed((timed) => {
    resetTimed(timed);
    return used(openMemoryDatabase());
  });
});

it('is Node\'s own object, untouched, when io is not timed', () => {
  resetTimed(false);
  const database = openMemoryDatabase();
  expect([ownMethods(database), ownMethods(database.prepare('SELECT 1'))]).toEqual([[], []]);
  database.close();
});

describe('with timing on', () => {
  it('each call is timed once: a statement that throws too, and one read row by row however far it was read', () => {
    resetTimed(true);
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
    // The table, three prepares (one refused), three inserts and one read.
    expect(statementRows()).toEqual([{ op: 'sqlite statement', place: 'none', mode: 'sync', calls: 8 }]);
  });

  it('every way to read is timed, and so is each step of a read row by row', () => {
    /** How often `work` was timed, and how many statements it counted as. */
    const timed = (work: () => unknown): [number, number] => {
      const statements = (): number => statementRows().reduce((sum, { calls }) => sum + calls, 0);
      const [pairsBefore, before] = [ioTimer.clockPairs, statements()];
      work();
      return [ioTimer.clockPairs - pairsBefore, statements() - before];
    };
    resetTimed(true);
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
