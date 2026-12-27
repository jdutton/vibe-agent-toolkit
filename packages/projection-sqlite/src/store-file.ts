/**
 * The store's file on disk, apart from what is in it: who else has it open, and deleting it.
 *
 * ## Deleting a file other runs may have open
 *
 * Every connection holds a lock on the database file from its first read until it closes, so a
 * connection that obtains exclusive use knows no other connection has READ the file. That leaves
 * one gap: a run that has opened the file and not read it yet would keep a deleted file, and then
 * open the `-wal` of whatever store is put in its place. So an open holds `projection.db.lock`
 * shared from before it opens the file until it has read it ({@link whileOpening}), and a run that
 * deletes holds it alone ({@link whileAlone}). The lock file is an empty database SQLite's own
 * locks are taken on, so a killed run leaves nothing held. It stays beside the store: deleting it
 * would open the same gap one file along.
 */

import type { DatabaseSync } from 'node:sqlite';

import { classifyFsFault, everywhere, isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { entryPresentAs, outside } from '@vibe-agent-toolkit/utils/io';
import { openDatabase } from '@vibe-agent-toolkit/utils/sqlite';

import { isContended, sqlitePrimaryResultCode } from './store-faults.js';

/** Fail a contended lock at once instead of waiting: what every best-effort or probing statement runs first. */
export const NO_BUSY_WAIT_SQL = 'PRAGMA busy_timeout = 0';

/** The database file's name inside the store directory. */
const DATABASE_FILENAME = 'projection.db';

/**
 * @param directory - The store's directory
 * @returns The database file in it
 */
export function storeDatabasePath(directory: string): string {
  return safePath.join(directory, DATABASE_FILENAME);
}

/**
 * @param databasePath - A store's database file
 * @returns Whether anything is at that path
 */
export function storeFilePresent(databasePath: string): boolean {
  return entryPresentAs('vatState', databasePath, everywhere('destination'));
}

/** Run `work` holding the store's lock file as `take` takes it. */
function withLockFile<T>(databasePath: string, busyTimeoutMs: number, take: (lock: DatabaseSync) => void, work: () => T): T {
  const lock = openDatabase('vatState', `${databasePath}.lock`);
  try {
    lock.exec(`PRAGMA busy_timeout = ${String(Math.trunc(busyTimeoutMs))}`);
    take(lock);
    return work();
  } finally {
    lock.close();
  }
}

/**
 * Open the store's file and read it, keeping every other run from deleting it meanwhile.
 *
 * @param databasePath - The database file
 * @param busyTimeoutMs - How long to wait for a run that is deleting it
 * @param work - Opens the file and makes the connection's first read
 * @returns What `work` returns
 * @throws SQLite's error when the lock cannot be taken, and what `work` throws
 */
export function whileOpening<T>(databasePath: string, busyTimeoutMs: number, work: () => T): T {
  return withLockFile(databasePath, busyTimeoutMs, (lock) => {
    lock.exec('BEGIN');
    // A transaction takes its shared lock at its first read.
    lock.prepare('SELECT count(*) FROM sqlite_schema').get();
  }, work);
}

/**
 * Run `work` while no other run is between opening the store's file and reading it.
 *
 * @param databasePath - The database file
 * @param busyTimeoutMs - How long to wait for the runs that are
 * @param work - May delete the file, once it also knows no connection holds it
 * @returns What `work` returns
 * @throws SQLite's error when the lock cannot be taken, and what `work` throws
 */
export function whileAlone<T>(databasePath: string, busyTimeoutMs: number, work: () => T): T {
  return withLockFile(databasePath, busyTimeoutMs, (lock) => {
    lock.exec('BEGIN EXCLUSIVE');
  }, work);
}

/**
 * Take exclusive use of a database: granted only when no other connection has read it since it
 * opened. Held until the connection closes.
 *
 * @param database - An open connection, in no transaction
 * @throws SQLite's error when another connection holds the file, or its first page does not read
 */
export function takeExclusiveUse(database: DatabaseSync): void {
  database.exec(NO_BUSY_WAIT_SQL);
  database.exec('PRAGMA locking_mode = EXCLUSIVE');
  database.exec('BEGIN EXCLUSIVE');
  database.exec('ROLLBACK');
}

/**
 * Whether another connection — in this process or any other — has the store
 * in `directory` open, so deleting it would pull it from under a
 * running VAT (another worktree's, or another release's, under a shared cache
 * root).
 *
 * Asks SQLite rather than guessing from `-wal`/`-shm` files, which outlive a
 * crashed process ({@link takeExclusiveUse}). Only contention
 * (`SQLITE_BUSY`/`SQLITE_LOCKED`) means in use; a file
 * SQLite cannot read as a database is held by nothing. An absent file is never
 * created by asking.
 *
 * 🪤 A point-in-time answer, unless asked {@link whileAlone}: a process can open the store right
 * after it says "free". A caller that deletes on that answer narrows the window to the
 * delete itself; it cannot close it.
 *
 * @param directory - The store's directory, as `defaultStoreDirectory` names one
 * @returns True when another connection holds its database open
 */
export function isStoreInUse(directory: string): boolean {
  return isHeldElsewhere(storeDatabasePath(directory));
}

/** {@link isStoreInUse}, of the database file itself. */
export function isHeldElsewhere(databasePath: string): boolean {
  if (!storeFilePresent(databasePath)) return false;
  let probe: DatabaseSync | undefined;
  try {
    probe = openDatabase('vatState', databasePath);
    takeExclusiveUse(probe);
    return false;
  } catch (error) {
    if (sqlitePrimaryResultCode(error) === undefined) throw error;
    return isContended(error);
  } finally {
    probe?.close();
  }
}

/**
 * Delete a store's database file and its `-wal`/`-shm` companions, companions first: a `-wal` left
 * beside a fresh database would be replayed into it.
 *
 * Call it {@link whileAlone}, once no other connection holds the file.
 *
 * @param databasePath - The database file to delete
 * @throws {FsFaultError} When the OS refuses to delete one of the files
 */
export function deleteStoreFiles(databasePath: string): void {
  for (const file of [`${databasePath}-wal`, `${databasePath}-shm`, databasePath]) {
    try {
      outside.unlinkSync('vatState', file);
    } catch (error) {
      if (isPathAbsentError(error)) continue;
      throw classifyFsFault(error, { side: 'destination', action: 'discard the damaged projection store', path: file });
    }
  }
}
