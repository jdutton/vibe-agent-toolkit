/** What the SQLite primitives' suites share: a database used every way there is, and what the timer took. */

import { DatabaseSync } from 'node:sqlite';

import { expect } from 'vitest';

import { ioTimer, type IoTimeRow } from '../../src/io/place/io-timing.js';
import { resetWorkCounterState } from '../../src/work-counters.js';

import { ioDeltaSinceReset } from './io-delta.js';

/** The rows of the timer that are statements: calls by mode and place, without the time. */
export const statementRows = (): Omit<IoTimeRow, 'ms'>[] =>
  ioTimer.read().rows.filter(({ op }) => op === 'sqlite statement').map(({ op, place, mode, calls }) => ({ op, place, mode, calls }));

/** What a caller can see of a database it wrote, read back every way there is. */
export function used(database: DatabaseSync): unknown {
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

/** `run`, which resets and answers {@link used}, gives the same rows, errors and counters timed and untimed, and as Node gives them. */
export async function expectSameTimedAndUntimed(run: (timed: boolean) => unknown): Promise<void> {
  const untimed = await run(false);
  const untimedCounts = ioDeltaSinceReset();
  const timed = await run(true);
  expect(timed).toEqual(untimed);
  expect(timed).toEqual(used(new DatabaseSync(':memory:')));
  expect(ioDeltaSinceReset()).toEqual(untimedCounts);
  expect(untimedCounts['io.sqlite.opens']).toBe(1);
}

/** What `work` threw: its class, code and message. */
export function failure(work: () => unknown): unknown {
  try {
    return { answered: work() };
  } catch (error: unknown) {
    const { name, message, code } = error as Error & { readonly code?: string };
    return { name, message, code };
  }
}

/** The methods timing would have replaced that `of` holds itself. */
export const ownMethods = (of: object): string[] => ['exec', 'prepare', 'run', 'get', 'all', 'iterate'].filter((name) => Object.hasOwn(of, name));

/** Set the counters and the timer to nothing, the timer started when `timed`. */
export function resetTimed(timed: boolean): void {
  resetWorkCounterState();
  ioTimer.reset();
  if (timed) ioTimer.start();
}
