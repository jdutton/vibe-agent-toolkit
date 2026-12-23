/**
 * The SQLite primitives: every database VAT opens is opened here, and each open is counted. What its
 * statements then do is not: with io timed, each statement's time goes to the timer alone
 * ({@link SQLITE_STATEMENT}), so the counters are the same whether a run is timed or not.
 *
 * With io not timed the caller is handed Node's object as Node made it. Timed, it is the same object
 * with its own `exec` and `prepare`, and each statement one with its own `run`, `get`, `all` and
 * `iterate`: still a real `DatabaseSync`, whose answers and errors are Node's.
 */

import nodeSqlite, { type DatabaseSync, type StatementSync } from 'node:sqlite';

import { ioTimer, SQLITE_STATEMENT, type TimedPlace } from '../place/io-timing.js';
import { performNowhere, performSync } from '../place/primitives.js';
import type { IoPurpose } from '../place/purposes.js';

/** Node's own name for a database that is in no file. */
const IN_MEMORY = ':memory:';

type Method = (...args: unknown[]) => unknown;

/** Give `target` a method of its own that `made` builds from the one it inherits, called as Node would call that. */
function replaceMethod<T extends object, K extends keyof T>(target: T, name: K, made: (inherited: Method) => Method): void {
  const inherited = target[name] as Method;
  target[name] = made((...args) => Reflect.apply(inherited, target, args)) as T[K];
}

/** Time each of `target`'s `names` as one statement at `place`. */
function timeEach<T extends object>(target: T, names: readonly (keyof T)[], place: TimedPlace): void {
  for (const name of names) {
    replaceMethod(target, name, (inherited) => (...args) => ioTimer.sync(SQLITE_STATEMENT, place, () => inherited(...args)));
  }
}

/** Read row by row what `begin` starts: one call, timed step by step, as what its reader does between rows is not SQLite's. */
function timedRows(begin: () => unknown, place: TimedPlace): unknown {
  const step = ioTimer.steps(SQLITE_STATEMENT, place);
  const stepped = (inner: Method): Method => (...given) => step(() => inner(...given));
  const rows = step(begin) as Required<Pick<NodeJS.Iterator<unknown>, 'next' | 'return'>>;
  replaceMethod(rows, 'next', stepped);
  replaceMethod(rows, 'return', stepped);
  return rows;
}

/** Time `statement`'s calls. */
function timedStatement(statement: StatementSync, place: TimedPlace): StatementSync {
  timeEach(statement, ['run', 'get', 'all'], place);
  replaceMethod(statement, 'iterate', (inherited) => (...args) => timedRows(() => inherited(...args), place));
  return statement;
}

/** `database`, its statements timed at `place` when io is. */
function timedDatabase(database: DatabaseSync, place: TimedPlace): DatabaseSync {
  if (!ioTimer.on) return database;
  timeEach(database, ['exec', 'prepare'], place);
  replaceMethod(database, 'prepare', (inherited) => (...args) => timedStatement(inherited(...args) as StatementSync, place));
  return database;
}

/**
 * Open the database in the file at `path`, made when there is none: `new DatabaseSync(path)`.
 *
 * @param purpose - Why the file may be outside the root
 * @param path - The file
 * @returns The open database; the caller closes it
 * @throws What Node throws
 */
export function openDatabase(purpose: IoPurpose, path: string): DatabaseSync {
  return performSync('openDatabase', 'io.sqlite.opens', path, purpose, (place) => timedDatabase(new nodeSqlite.DatabaseSync(path), place));
}

/**
 * Open a database in memory, in no file and at no place.
 *
 * @returns The open database; the caller closes it
 */
export function openMemoryDatabase(): DatabaseSync {
  return performNowhere('io.sqlite.opens', () => timedDatabase(new nodeSqlite.DatabaseSync(IN_MEMORY), 'none'));
}
