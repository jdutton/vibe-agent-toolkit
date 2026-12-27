/**
 * The store's files on disk, apart from what is in them: who has the store open, and replacing a
 * damaged one.
 *
 * `projection.db.lock` is the one authority on who has the store open. Every connection holds it
 * shared from before it opens the store until after it has closed it ({@link holdLockShared}), so a
 * run that holds it alone knows no other run has the store open, damaged or not. It is an empty
 * database that only SQLite's own locks are taken on, so a killed run leaves nothing held.
 *
 * A run that meets damage deletes nothing. It leaves `projection.db.damaged` beside the store while
 * it still holds the lock ({@link markStoreDamaged}): no run can have replaced the store meanwhile,
 * so the marker is about the file that run has open. The next open that gets the lock alone deletes
 * the store, and the marker last ({@link deleteMarkedStore}), so a run killed anywhere in between
 * leaves a marker, and the open after it starts over.
 */

import type { DatabaseSync } from 'node:sqlite';

import { classifyFsFault, everywhere, fsFaultOf, isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { entryPresentAs, outside } from '@vibe-agent-toolkit/utils/io';
import { openDatabase } from '@vibe-agent-toolkit/utils/sqlite';

import { isContended, lockFaultOf, storeFaultOf } from './store-faults.js';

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

/**
 * @param databasePath - The database file
 * @returns The lock file beside it
 */
export function storeLockPath(databasePath: string): string {
  return `${databasePath}.lock`;
}

/** @returns The marker a run leaves beside a store it found damaged */
function markerPath(databasePath: string): string {
  return `${databasePath}.damaged`;
}

/**
 * Open the lock file and take it as `take` does. It is held until the connection closes.
 *
 * @throws SQLite's error for a lock another run holds or a failing machine, else a `StoreLockError`
 */
function takeLock(databasePath: string, busyTimeoutMs: number, take: (lock: DatabaseSync) => void): DatabaseSync {
  let lock: DatabaseSync | undefined;
  try {
    lock = openDatabase('vatState', storeLockPath(databasePath));
    lock.exec(`PRAGMA busy_timeout = ${String(Math.trunc(busyTimeoutMs))}`);
    take(lock);
    return lock;
  } catch (error) {
    lock?.close();
    throw lockFaultOf(error);
  }
}

/**
 * Hold the store as one of the runs that have it open.
 *
 * @param databasePath - The database file
 * @param busyTimeoutMs - How long to wait for a run that is replacing it
 * @returns The lock: close it once the store's own connection is closed
 * @throws What {@link takeLock} throws
 */
export function holdLockShared(databasePath: string, busyTimeoutMs: number): DatabaseSync {
  return takeLock(databasePath, busyTimeoutMs, (lock) => {
    lock.exec('BEGIN');
    // A transaction takes its shared lock at its first read.
    lock.prepare('SELECT count(*) FROM sqlite_schema').get();
  });
}

/** Hold the store as the only run that has it, or throw. */
function holdLockAlone(databasePath: string, busyTimeoutMs: number): DatabaseSync {
  return takeLock(databasePath, busyTimeoutMs, (lock) => {
    // No journal file beside the lock.
    lock.exec('PRAGMA journal_mode = MEMORY');
    lock.exec('BEGIN EXCLUSIVE');
    // SQLite grants `BEGIN EXCLUSIVE` on a read-only file beside other holders; a write it refuses.
    // Never committed, so the file stays empty.
    lock.exec('PRAGMA user_version = 0');
  });
}

/**
 * Whether a VAT run, in this process or any other, has the store in `directory` open, so deleting
 * it would pull it from under that run (another worktree's, or another release's, under a shared
 * cache root).
 *
 * A lock file that cannot be taken alone for any other reason counts as in use: nothing shows that
 * the store is free. A store with no lock file was never opened, and asking creates none.
 *
 * 🪤 A point-in-time answer: a process can open the store right after it says "free". A caller that
 * deletes on that answer narrows the window to the delete itself; it cannot close it.
 *
 * @param directory - The store's directory, as `defaultStoreDirectory` names one
 * @returns False only when no run has the store open
 */
export function isStoreInUse(directory: string): boolean {
  const databasePath = storeDatabasePath(directory);
  if (!storeFilePresent(storeLockPath(databasePath))) return false;
  try {
    holdLockAlone(databasePath, 0).close();
    return false;
  } catch (error) {
    if (storeFaultOf(error) === undefined) throw error;
    return true;
  }
}

/**
 * @param databasePath - The database file
 * @returns Whether a run found the store damaged and no run has replaced it since
 */
export function isMarkedDamaged(databasePath: string): boolean {
  return storeFilePresent(markerPath(databasePath));
}

/**
 * Leave word that the store is damaged, for the next open that can replace it. Call it only while
 * holding the lock ({@link holdLockShared}).
 *
 * @param databasePath - The database file
 * @returns False when the file system refuses the marker: the damage is then met again
 */
export function markStoreDamaged(databasePath: string): boolean {
  try {
    outside.writeFileSync('vatState', markerPath(databasePath), '');
    return true;
  } catch (error) {
    if (fsFaultOf(error) === undefined) throw error;
    return false;
  }
}

/**
 * Delete a store marked damaged, if no run has it open.
 *
 * @param databasePath - The database file
 * @param busyTimeoutMs - How long to wait for the runs that have it open
 * @returns Whether it was deleted: false when a run has it open, or another has already replaced it
 * @throws {FsFaultError} When the OS refuses to delete one of the files; the marker is then still there
 * @throws What {@link takeLock} throws, but for a lock another run holds
 */
export function deleteMarkedStore(databasePath: string, busyTimeoutMs: number): boolean {
  let lock: DatabaseSync;
  try {
    lock = holdLockAlone(databasePath, busyTimeoutMs);
  } catch (error) {
    if (isContended(error)) return false;
    throw error;
  }
  try {
    // Another run may have replaced it before this one had the lock.
    if (!isMarkedDamaged(databasePath)) return false;
    deleteStoreFiles(databasePath);
    return true;
  } finally {
    lock.close();
  }
}

/**
 * Delete a store's database file, its `-wal`/`-shm` companions and its marker, companions first (a
 * `-wal` left beside a fresh database would be replayed into it) and the marker last.
 *
 * @param databasePath - The database file to delete
 * @throws {FsFaultError} When the OS refuses to delete one of the files
 */
function deleteStoreFiles(databasePath: string): void {
  for (const file of [`${databasePath}-wal`, `${databasePath}-shm`, databasePath, markerPath(databasePath)]) {
    try {
      outside.unlinkSync('vatState', file);
    } catch (error) {
      if (isPathAbsentError(error)) continue;
      throw classifyFsFault(error, { side: 'destination', action: 'discard the damaged projection store', path: file });
    }
  }
}
