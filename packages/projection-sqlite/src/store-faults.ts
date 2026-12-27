/**
 * What a failed store call or open says about the store: the one reading of SQLite's result codes,
 * and the errors this package raises for a store file it cannot use.
 */

import { dirname } from 'node:path';

import type { StoreFault } from '@vibe-agent-toolkit/resources';
import { VatError, fsFaultOf, isPathAbsentError, isReadOnlyFilesystemError, isRetryableShortageError, isVatError } from '@vibe-agent-toolkit/utils';
import { outside } from '@vibe-agent-toolkit/utils/io';

/** The code {@link StoreMarkedError} carries. */
const PROJECTION_STORE_MARKED_CODE = 'PROJECTION_STORE_MARKED';

/** The code {@link StoreLockError} carries. */
const PROJECTION_STORE_LOCK_CODE = 'PROJECTION_STORE_LOCK';

/** The code {@link StoredRowUndecodableError} carries. */
const PROJECTION_STORE_ROW_UNDECODABLE_CODE = 'PROJECTION_STORE_ROW_UNDECODABLE';

/** The code of the error a database that will not go into WAL mode raises. */
const PROJECTION_STORE_NOT_WAL_CODE = 'PROJECTION_STORE_NOT_WAL';

/**
 * SQLite's primary result codes that say the FILE's bytes are the problem,
 * not the moment: `SQLITE_CORRUPT` (11) and `SQLITE_NOTADB` (26).
 *
 * 🪤 Deliberately not `SQLITE_BUSY`/`SQLITE_LOCKED`: a store another process
 * holds is healthy, and discarding it would destroy a working cache under a
 * concurrent run. Nor `SQLITE_CANTOPEN`/`SQLITE_IOERR`/`SQLITE_FULL`/
 * `SQLITE_READONLY`: those are the machine's state (a permission, a path, a
 * full disk), and a fresh file would fail the same way.
 */
const DAMAGED_DATABASE_RESULT_CODES: ReadonlySet<number> = new Set([11, 26]);

/**
 * SQLite's primary result codes that say another connection holds the
 * database: `SQLITE_BUSY` (5) and `SQLITE_LOCKED` (6). The moment, not the file.
 */
const CONTENDED_RESULT_CODES: ReadonlySet<number> = new Set([5, 6]);

/**
 * SQLite's primary result codes that say this connection may not use the store
 * file here: `SQLITE_READONLY` (8), its whole family (a read-only file, a
 * read-only directory for the journal, a recovery it may not run), and
 * `SQLITE_CANTOPEN` (14), its whole family (a read-only directory with no
 * database file yet, which SQLite cannot create). Mostly the machine's state,
 * not the file's; one member is not: `SQLITE_CANTOPEN_ISDIR` (a directory where
 * the store file should be) is in the family too, so an optional question
 * connection swallows it as well and goes without the store.
 */
const NOT_WRITABLE_HERE_RESULT_CODES: ReadonlySet<number> = new Set([8, 14]);

/** `SQLITE_FULL`: the disk, or the user's quota, has no room. */
const FULL_RESULT_CODE = 13;

/**
 * The machine out of memory (7) or failing to read or write (10), or a race with another connection
 * that outlasted SQLite's own retries (15 `SQLITE_PROTOCOL`, 17 `SQLITE_SCHEMA`): not the file.
 */
const MACHINE_RESULT_CODES: ReadonlySet<number> = new Set([7, 10, 15, 17]);

/** `SQLITE_MISUSE` (21) and `SQLITE_RANGE` (25): SQLite called wrongly, whatever is in the file. */
const VAT_DEFECT_RESULT_CODES: ReadonlySet<number> = new Set([21, 25]);

/** What a run leaves beside a store it lost to a failure that speaks against the file. */
export interface StoreMark {
  /** `suspect` when the failure may be VAT's own, so the file is checked before it is deleted. */
  readonly fault: 'damaged' | 'suspect';
  /** The failure's message. */
  readonly reason: string;
}

/** A store a run marked, which cannot be checked or replaced while anything has it open. */
export class StoreMarkedError extends VatError {
  /** Whether the store is damaged, or may be. */
  readonly fault: StoreMark['fault'];

  /** @param mark - What the run left beside the store */
  constructor(mark: StoreMark) {
    super(PROJECTION_STORE_MARKED_CODE, `a run marked it after "${mark.reason}", and it is still in use`);
    this.fault = mark.fault;
  }
}

/** The lock file beside the store cannot be used. */
class StoreLockError extends VatError {
  /**
   * @param cause - SQLite's error, over the lock file
   * @param consequence - What cannot be done without the lock, when it is more than sharing the store
   */
  constructor(cause: unknown, consequence = '') {
    super(PROJECTION_STORE_LOCK_CODE, `${messageOf(cause)}${consequence}`, { cause });
  }
}

/**
 * What a failure to take the lock alone says of a store waiting for it.
 *
 * @param error - What taking it threw
 * @param mark - What a run left beside the store
 * @returns A {@link StoreLockError} that names the store's mark too, or any other error as it is
 */
export function lockFaultOverMarked(error: unknown, mark: StoreMark): unknown {
  if (!(error instanceof StoreLockError)) return error;
  return new StoreLockError(error.cause, `; the store was marked after "${mark.reason}", and no run can check or replace it without this lock`);
}

/** The message of anything thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What a failure to take the lock file says.
 *
 * @param error - What taking it threw
 * @returns The same error for a lock another run holds, a failing machine or a defect in VAT, else a
 *   {@link StoreLockError}
 */
export function lockFaultOf(error: unknown): unknown {
  const primary = sqlitePrimaryResultCode(error);
  if (primary === undefined || CONTENDED_RESULT_CODES.has(primary) || MACHINE_RESULT_CODES.has(primary) || primary === FULL_RESULT_CODE) return error;
  return new StoreLockError(error);
}

/** A stored row whose bytes no longer read as the row that was written: a damaged file. */
export class StoredRowUndecodableError extends VatError {
  /** @param cause - What decoding it threw */
  constructor(cause: unknown) {
    super(PROJECTION_STORE_ROW_UNDECODABLE_CODE, `a stored row does not decode: ${messageOf(cause)}`, { cause });
  }
}

/**
 * The error of a database that stayed on its rollback journal, as on a file system SQLite cannot
 * share memory over.
 *
 * @returns The error to throw
 */
export function notInWalError(): VatError {
  return new VatError(PROJECTION_STORE_NOT_WAL_CODE, 'Could not put the projection store into WAL mode: it is still using a rollback journal');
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
export function isContended(error: unknown): boolean {
  const primary = sqlitePrimaryResultCode(error);
  return primary !== undefined && CONTENDED_RESULT_CODES.has(primary);
}

/**
 * Whether `error`, or any error in its `cause` chain, is a SQLite failure that
 * says the store cannot answer now: another connection holds it
 * (`SQLITE_BUSY`, `SQLITE_LOCKED`), this one may not write it
 * (`SQLITE_READONLY`), or this one cannot open or create it (`SQLITE_CANTOPEN`,
 * including `SQLITE_CANTOPEN_ISDIR`, a directory at the store's path, which is
 * not a sound file). For a caller whose use of the store is optional and that
 * would rather go without, unsaid, than wait.
 *
 * @param error - Anything a store call or open threw
 * @returns True when the store is contended, read-only or cannot be opened here
 */
export function isStoreUnavailableNow(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    const primary = sqlitePrimaryResultCode(current);
    if (primary !== undefined && (CONTENDED_RESULT_CODES.has(primary) || NOT_WRITABLE_HERE_RESULT_CODES.has(primary))) return true;
  }
  return false;
}

/**
 * Whether what a store call or open threw is the store failing, and how. Ask it only of an error
 * the store raised: a caller's own SQL raises the same codes from the run database.
 *
 * @param error - What was thrown
 * @param databasePath - The store's database file, looked at only when a write or an open was refused
 * @returns How the store failed, or nothing when the error is not the store's (a defect in VAT)
 */
export function storeFaultOf(error: unknown, databasePath: string): StoreFault | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof StoreLockError) return 'lock';
    if (current instanceof StoreMarkedError) return current.fault;
    if (isVatError(current, PROJECTION_STORE_NOT_WAL_CODE)) return 'moment';
    // Node refuses to read a stored integer no JavaScript number holds, and VAT stores none.
    if (current instanceof StoredRowUndecodableError || (current as { code?: unknown }).code === 'ERR_OUT_OF_RANGE') return 'damaged';
    const primary = sqlitePrimaryResultCode(current);
    if (primary !== undefined) return NOT_WRITABLE_HERE_RESULT_CODES.has(primary) ? faultOfUnwritable(current, databasePath) : faultOfResultCode(primary);
  }
  return faultOfFileSystem(error, databasePath);
}

/**
 * Whether the file system refuses this user a write to the store: to its directory, its database
 * file, or the `-wal` or `-shm` of a run that did not close it. A file that is not there refuses
 * nothing. SQLite's own word is not enough: it says the same of a file whose header names a format
 * newer than SQLite writes, and of a directory in the file's place.
 */
function isWriteRefused(databasePath: string): boolean {
  return writeRefusalAt(dirname(databasePath)) !== undefined
    || ['', '-wal', '-shm'].some((suffix) => {
      const refusal = writeRefusalAt(`${databasePath}${suffix}`);
      return refusal !== undefined && !isPathAbsentError(refusal);
    });
}

/** Why the file system refuses this user a write to `path`, a path that is not there included. */
function writeRefusalAt(path: string): unknown {
  try {
    outside.accessSync('vatState', path, ['write']);
    return undefined;
  } catch (refusal) {
    if (fsFaultOf(refusal) === undefined) throw refusal;
    return refusal;
  }
}

/**
 * How a store failed that SQLite would not write, or not open. When the file system refuses nothing,
 * plain `SQLITE_READONLY` speaks against the file's own bytes; the extended codes name a directory,
 * a lock or a recovery, and `SQLITE_CANTOPEN` a directory in the file's place, say.
 */
function faultOfUnwritable(error: Error, databasePath: string): StoreFault {
  if (isWriteRefused(databasePath)) return 'readOnly';
  return (error as { errcode?: unknown }).errcode === 8 ? 'suspect' : 'moment';
}

/** The directory could not be made, or a damaged file not deleted. */
function faultOfFileSystem(error: unknown, databasePath: string): StoreFault | undefined {
  const fault = fsFaultOf(error);
  if (fault === undefined) return undefined;
  if (isReadOnlyFilesystemError(error) || (fault.faultClass === 'refused' && isWriteRefused(databasePath))) return 'readOnly';
  return fault.faultClass === 'exhausted' && !isRetryableShortageError(error) ? 'full' : 'moment';
}

function faultOfResultCode(primary: number): StoreFault {
  if (DAMAGED_DATABASE_RESULT_CODES.has(primary)) return 'damaged';
  if (primary === FULL_RESULT_CODE) return 'full';
  if (VAT_DEFECT_RESULT_CODES.has(primary)) return 'defect';
  return CONTENDED_RESULT_CODES.has(primary) || MACHINE_RESULT_CODES.has(primary) ? 'moment' : 'suspect';
}
