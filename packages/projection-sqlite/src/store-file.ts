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
 * it still holds the lock ({@link markStoreAfter}): no run can have replaced the store meanwhile,
 * so the marker is about the file that run has open. The next open that gets the lock alone
 * ({@link settleMarkedStore}) deletes the store, and the marker last, so a run killed anywhere in
 * between leaves a marker, and the open after it starts over. A failure that a wrong statement of
 * VAT's raises too deletes nothing until that open has found the file unsound.
 */

import type { DatabaseSync } from 'node:sqlite';

import { classifyFsFault, everywhere, fsFaultOf, isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { entryPresentAs, outside } from '@vibe-agent-toolkit/utils/io';
import { openDatabase } from '@vibe-agent-toolkit/utils/sqlite';

import { isContended, lockFaultOf, lockFaultOverMarked, messageOf, storeFaultOf, type StoreMark } from './store-faults.js';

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
 * A store with no lock file beside it is an older release's, so the database itself is asked. Any
 * answer but a clear one counts as in use: a lock file, or such a database, that SQLite cannot read
 * does not show that the store is free. Asking creates no file.
 *
 * 🪤 A point-in-time answer: a process can open the store right after it says "free". A caller that
 * deletes on that answer narrows the window to the delete itself; it cannot close it.
 *
 * @param directory - The store's directory, as `defaultStoreDirectory` names one
 * @returns False only when no run has the store open
 */
export function isStoreInUse(directory: string): boolean {
  const databasePath = storeDatabasePath(directory);
  const locked = storeFilePresent(storeLockPath(databasePath));
  if (!locked && !storeFilePresent(databasePath)) return false;
  try {
    (locked ? holdLockAlone(databasePath, 0) : holdDatabaseAlone(databasePath)).close();
    return false;
  } catch (error) {
    if (storeFaultOf(error, databasePath) === undefined) throw error;
    return true;
  }
}

/**
 * Take the database itself for one connection: a connection in exclusive locking mode cannot begin
 * while any other that has read the file is open, idle or not.
 */
function holdDatabaseAlone(databasePath: string): DatabaseSync {
  const probe = openDatabase('vatState', databasePath);
  try {
    probe.exec(NO_BUSY_WAIT_SQL);
    probe.exec('PRAGMA locking_mode = EXCLUSIVE');
    probe.exec('BEGIN EXCLUSIVE');
    return probe;
  } catch (error) {
    probe.close();
    throw error;
  }
}

/**
 * What a run left beside a store it lost, if any has since the store was last settled.
 *
 * @param databasePath - The database file
 * @returns The mark; one that does not read, as a run killed while writing it leaves, says damaged
 */
export function storeMarkOf(databasePath: string): StoreMark | undefined {
  const path = markerPath(databasePath);
  if (!storeFilePresent(path)) return undefined;
  let text = '';
  try {
    text = outside.readFileSync('vatState', path).toString('utf-8');
  } catch (error) {
    if (isPathAbsentError(error)) return undefined;
    if (fsFaultOf(error) === undefined) throw error;
  }
  const [fault, ...reason] = text.split('\n');
  return {
    fault: fault === 'suspect' ? 'suspect' : 'damaged',
    reason: reason.join('\n') || 'an error it did not record',
  };
}

/**
 * Leave word of a failure that speaks against the store's file, for the next open that can have the
 * store to itself. The first word stands, but `damaged` replaces `suspect`. Call it only while
 * holding the lock ({@link holdLockShared}).
 *
 * @param databasePath - The database file
 * @param failure - What the store threw
 * @returns Whether the store is marked: not when the failure says nothing against the file, nor when
 *   the file system refuses the marker (the damage is then met again)
 */
export function markStoreAfter(databasePath: string, failure: unknown): boolean {
  const fault = storeFaultOf(failure, databasePath);
  if (fault !== 'damaged' && fault !== 'suspect') return false;
  const held = storeMarkOf(databasePath)?.fault;
  return held === 'damaged' || held === fault || writeMark(databasePath, { fault, reason: messageOf(failure) });
}

/** Write the marker, unless the file system refuses it. */
function writeMark(databasePath: string, { fault, reason }: StoreMark): boolean {
  try {
    outside.writeFileSync('vatState', markerPath(databasePath), `${fault}\n${reason}`);
    return true;
  } catch (error) {
    if (fsFaultOf(error) === undefined) throw error;
    return false;
  }
}

/** What became of a marked store. */
interface SettledStore {
  /** What the run that marked it failed with. */
  readonly reason: string;
  /** True when the store was checked and kept, false when it was deleted. */
  readonly sound: boolean;
}

/**
 * Settle a marked store, if no run has it open: delete a damaged one, and keep a suspect one that
 * proves sound.
 *
 * @param databasePath - The database file
 * @param busyTimeoutMs - How long to wait for the runs that have it open
 * @param isSound - Checks a suspect store; it must leave the store closed
 * @returns What became of it, or `undefined` when a run has it open or another has settled it
 * @throws {FsFaultError} When the OS refuses to delete one of the files; the marker is then still there
 * @throws What {@link takeLock} throws, but for a lock another run holds, and what `isSound` throws
 */
export function settleMarkedStore(databasePath: string, busyTimeoutMs: number, isSound: () => boolean): SettledStore | undefined {
  let lock: DatabaseSync;
  try {
    lock = holdLockAlone(databasePath, busyTimeoutMs);
  } catch (error) {
    if (isContended(error)) return undefined;
    const waiting = storeMarkOf(databasePath);
    throw waiting === undefined ? error : lockFaultOverMarked(error, waiting);
  }
  try {
    // Another run may have settled it before this one had the lock.
    const mark = storeMarkOf(databasePath);
    if (mark === undefined) return undefined;
    const sound = mark.fault === 'suspect' && isSound();
    if (sound) {
      discard(markerPath(databasePath));
    } else {
      // A run killed below leaves part of a store, which must not be checked for soundness.
      if (mark.fault === 'suspect') writeMark(databasePath, { ...mark, fault: 'damaged' });
      deleteStoreFiles(databasePath);
    }
    return { reason: mark.reason, sound };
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
  for (const file of [`${databasePath}-wal`, `${databasePath}-shm`, databasePath, markerPath(databasePath)]) discard(file);
}

/** Delete one of the store's files, if it is there. */
function discard(path: string): void {
  try {
    outside.unlinkSync('vatState', path);
  } catch (error) {
    if (!isPathAbsentError(error)) throw classifyFsFault(error, { side: 'destination', action: 'discard the damaged projection store', path });
  }
}
