/**
 * What a failed store call or open says about the store: the one reading of SQLite's result codes,
 * and the errors this package raises for a store file it cannot use.
 */

import type { StoreFault } from '@vibe-agent-toolkit/resources';
import { VatError, fsFaultOf, isVatError } from '@vibe-agent-toolkit/utils';

/** The code of {@link storeMarkedDamagedError}. */
const PROJECTION_STORE_MARKED_DAMAGED_CODE = 'PROJECTION_STORE_MARKED_DAMAGED';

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

/**
 * The machine out of memory (7), failing to read or write (10), or out of disk (13), or a race with
 * another connection that outlasted SQLite's own retries (15 `SQLITE_PROTOCOL`, 17 `SQLITE_SCHEMA`):
 * not the file.
 */
const MACHINE_RESULT_CODES: ReadonlySet<number> = new Set([7, 10, 13, 15, 17]);

/**
 * The error of a store a run has marked damaged and another still has open.
 *
 * @returns The error to throw
 */
export function storeMarkedDamagedError(): VatError {
  return new VatError(PROJECTION_STORE_MARKED_DAMAGED_CODE, 'a run found it damaged, and another run still has it open');
}

/** The lock file beside the store cannot be used, which says nothing against the store itself. */
class StoreLockError extends VatError {
  /** @param cause - SQLite's error, over the lock file */
  constructor(cause: unknown) {
    super(PROJECTION_STORE_LOCK_CODE, cause instanceof Error ? cause.message : String(cause), { cause });
  }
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
  if (primary === undefined || CONTENDED_RESULT_CODES.has(primary) || MACHINE_RESULT_CODES.has(primary)) return error;
  return new StoreLockError(error);
}

/** A stored row whose bytes no longer read as the row that was written: a damaged file. */
export class StoredRowUndecodableError extends VatError {
  /** @param cause - What decoding it threw */
  constructor(cause: unknown) {
    super(PROJECTION_STORE_ROW_UNDECODABLE_CODE, `a stored row does not decode: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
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
 * @returns How the store failed, or nothing when the error is not the store's (a defect in VAT)
 */
export function storeFaultOf(error: unknown): StoreFault | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof StoreLockError) return 'lock';
    if (isVatError(current, PROJECTION_STORE_NOT_WAL_CODE)) return 'moment';
    if (isVatError(current, PROJECTION_STORE_MARKED_DAMAGED_CODE)) return 'damaged';
    // Node refuses to read a stored integer no JavaScript number holds, and VAT stores none.
    if (current instanceof StoredRowUndecodableError || (current as { code?: unknown }).code === 'ERR_OUT_OF_RANGE') return 'damaged';
    const primary = sqlitePrimaryResultCode(current);
    if (primary !== undefined) return faultOfResultCode(primary);
  }
  // The directory could not be made, or a damaged file not deleted.
  return fsFaultOf(error) === undefined ? undefined : 'moment';
}

function faultOfResultCode(primary: number): StoreFault {
  if (DAMAGED_DATABASE_RESULT_CODES.has(primary)) return 'damaged';
  const moment = [CONTENDED_RESULT_CODES, NOT_WRITABLE_HERE_RESULT_CODES, MACHINE_RESULT_CODES].some((codes) => codes.has(primary));
  return moment ? 'moment' : 'suspect';
}
