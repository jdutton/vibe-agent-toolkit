/**
 * A lock between processes: a file only SQLite's own locks are taken on. The operating system drops
 * them with the process that held them, so one that was killed leaves nothing held and nothing to
 * clean up. The file stays, empty: deleting it could take it from under a run that is waiting for it.
 */

import type { DatabaseSync } from 'node:sqlite';

import type { IoPurpose } from '../place/purposes.js';

import { openDatabase } from './primitives.js';

/** Whether a lock is held beside every other `shared` holder, or by one holder `alone`. */
export type SqliteLockHold = 'shared' | 'alone';

/** `SQLITE_BUSY` (5) and `SQLITE_LOCKED` (6): another connection holds the database. The moment, not the file. */
const CONTENDED_RESULT_CODES: ReadonlySet<number> = new Set([5, 6]);

/** What takes each hold. Neither is committed, so the file stays empty. */
const TAKE: Readonly<Record<SqliteLockHold, (lock: DatabaseSync) => void>> = {
  shared: (lock) => {
    lock.exec('BEGIN');
    // A transaction takes its shared lock at its first read.
    lock.prepare('SELECT count(*) FROM sqlite_schema').get();
  },
  alone: (lock) => {
    // No journal file beside the lock.
    lock.exec('PRAGMA journal_mode = MEMORY');
    lock.exec('BEGIN EXCLUSIVE');
    // SQLite grants `BEGIN EXCLUSIVE` on a read-only file beside other holders; a write it refuses.
    lock.exec('PRAGMA user_version = 0');
  },
};

/**
 * Hold the lock file at `path`, made when there is none, until the returned connection is closed.
 *
 * @param purpose - Why the file may be outside the root
 * @param path - The lock file, which holds nothing else
 * @param hold - Beside other holders, or alone
 * @param busyTimeoutMs - How long to wait for whoever holds it, with this process at a stop
 * @returns The lock: close it to let go
 * @throws SQLite's error, which {@link isSqliteContended} says is another holder's or not
 */
export function holdSqliteLock(purpose: IoPurpose, path: string, hold: SqliteLockHold, busyTimeoutMs: number): DatabaseSync {
  const lock = openDatabase(purpose, path);
  try {
    lock.exec(`PRAGMA busy_timeout = ${String(Math.trunc(busyTimeoutMs))}`);
    TAKE[hold](lock);
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

/**
 * @param error - Anything thrown
 * @returns SQLite's primary result code when `error` itself is a SQLite error, else `undefined`
 */
export function sqlitePrimaryResultCode(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const { code, errcode } = error as Error & { code?: unknown; errcode?: unknown };
  return code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' ? errcode & 0xff : undefined;
}

/**
 * @param error - Anything thrown
 * @returns Whether `error` itself is SQLite's word that another connection holds the database
 */
export function isSqliteContended(error: unknown): boolean {
  const primary = sqlitePrimaryResultCode(error);
  return primary !== undefined && CONTENDED_RESULT_CODES.has(primary);
}
