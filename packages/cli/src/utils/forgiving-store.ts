/**
 * Trouble with the projection store slows a run down; it never fails the run or changes its answer.
 *
 * The store is a cache, so the first failure of the store itself (a lock it waited out, a damaged
 * file, a full disk) ends its use for the run ({@link StoreLoss}): the operator is told once, and
 * from then on every read answers "not held" and every write does nothing. The run's row sets are the
 * exception: they are too many to do without a file, so a call for them says the store is lost and
 * the query lane keeps them in a private one (`private-store.ts`). Whether an error is the store's is
 * the backend's to say; any other error is a defect in VAT, and surfaces.
 *
 * Only calls to the store come through here. A caller's own SQL runs on the run database, so an
 * error in it is reported as it always was.
 */

import { PROJECTION_STORE_READ_FAILED_CODE, StoredRowsEvictedError, StoreQuestionUnavailableError, type FactStore, type StoreFault } from '@vibe-agent-toolkit/resources';
import { VatError, isVatError } from '@vibe-agent-toolkit/utils';
import { readEnv, TEST_STORE_FAULT_ENV, TEST_USER_STATE_UNDER, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';

import { noticeToOperator } from './operator-notices.js';

/** The code of {@link storeLostError}. */
const PROJECTION_STORE_LOST_CODE = 'PROJECTION_STORE_LOST';

const ELSEWHERE = `point ${VAT_CACHE_DIR_ENV} at a directory`;

/** What becomes of the store after each kind of failure, and what the operator can do about it. */
const WHAT_NEXT: Readonly<Record<StoreFault, string>> = {
  moment: '',
  readOnly: ` Make the file, any -wal and -shm beside it, and their directory writable, or ${ELSEWHERE} that is.`,
  full: ` Free some space, or ${ELSEWHERE} that has some.`,
  defect: ' This is a defect in VAT, not in the file: please report it.',
  damaged: ' The file is damaged: the next run that can have it to itself deletes it and starts an empty one.',
  suspect: ' The file may be damaged: the next run that can have it to itself checks it, and if it is, deletes it and starts an empty one.',
  lock: ' Make the lock file and its directory writable, or delete the lock file while no vat command is running.',
};

/** The notice of a store lost to `reason`. */
function storeLostNotice(store: StoreFile, fault: StoreFault, reason: string): string {
  const failed = fault === 'lock' ? `cannot be used: its lock file ${store.lockPath} failed` : 'failed';
  return `The projection store at ${store.path} ${failed} (${reason}), so the rest of this run does without it: the answer is the same, only slower.${WHAT_NEXT[fault]}`;
}

/**
 * The notice of a store whose close failed.
 *
 * @param reason - The close's own error
 * @param fault - How the store failed, or nothing when the error is not the store's
 * @param workFailed - Whether the run had already failed
 * @returns The notice
 */
export function storeCloseNotice(reason: string, fault: StoreFault | undefined, workFailed: boolean): string {
  const next = fault === undefined ? '' : WHAT_NEXT[fault];
  const outcome = workFailed ? "Reporting the run's own failure instead." : "The run's result stands.";
  return `The projection store did not close cleanly (${reason}). ${outcome}${next}`;
}

/** The store a run lost, or has not lost: one for every connection the run opens. */
export class StoreLoss {
  #failure: { readonly error: unknown } | undefined;

  /** What ended the store's use for this run, or `undefined` while it is in use. */
  get failure(): { readonly error: unknown } | undefined {
    return this.#failure;
  }

  /**
   * Whether `error` is the store failing. The first that is ends the store's use for the run and
   * tells the operator.
   *
   * @param error - What an open or a store call threw
   * @param store - The store's file, and the backend's reading of its errors
   * @returns False for an error the caller must throw on
   */
  endsWith(error: unknown, store: StoreFile): boolean {
    // An optional question that found the store busy goes unanswered, and the store stays in use.
    if (error instanceof StoreQuestionUnavailableError) return false;
    const fault = store.faultOf(error);
    if (fault === undefined || unplantedInTest()) return false;
    store.lost?.(error);
    if (this.#failure !== undefined) return true;
    this.#failure = { error };
    noticeToOperator('storeLost', storeLostNotice(store, fault, error instanceof Error ? error.message : String(error)), store.path);
    return true;
  }
}

/** A store's file, and what the backend makes of an error it raised. */
export interface StoreFile {
  readonly path: string;
  /** The file that says which runs have the store open. */
  readonly lockPath: string;
  readonly faultOf: (error: unknown) => StoreFault | undefined;
  /** Leaves word beside the file of a failure that speaks against it; for a store that is open. */
  readonly lost?: (error: unknown) => void;
}

/**
 * How long a test that plants a store fault has the run wait on a lock, or `undefined` outside one.
 *
 * @returns Milliseconds, from {@link TEST_STORE_FAULT_ENV}
 */
export function plantedFaultPatienceMs(): number | undefined {
  const planted = readEnv(TEST_STORE_FAULT_ENV)?.trim() ?? '';
  return inTestProcess() && planted !== '' ? Number(planted) : undefined;
}

/**
 * In a test that planted no fault, a store failure is VAT's own: a statement of ours that no longer
 * runs would otherwise ship as a cache that never works, with every answer still right.
 */
function unplantedInTest(): boolean {
  return inTestProcess() && plantedFaultPatienceMs() === undefined;
}

function inTestProcess(): boolean {
  return (readEnv(TEST_USER_STATE_UNDER)?.trim() ?? '') !== '';
}

/**
 * The error of a call for the run's own rows on a store the run lost: the query lane asks again,
 * keeping them in a private file.
 *
 * @returns The error to throw
 */
function storeLostError(): VatError {
  return new VatError(PROJECTION_STORE_LOST_CODE, "The projection store failed while it held this run's rows.");
}

/**
 * @param error - Anything thrown
 * @returns Whether it is {@link storeLostError}, or a run's reader's refusal of a tier for it
 */
export function isStoreLost(error: unknown): boolean {
  return isVatError(behindTierRead(error), PROJECTION_STORE_LOST_CODE);
}

/**
 * What a store said, from an error of the run's reader over it: the reader codes any failed read of
 * a tier in its own error, whose remedy (clear the cache) is for the machine's store.
 *
 * @param error - Anything thrown
 * @returns The store's own error, or `error` when it is not the reader's
 */
export function behindTierRead(error: unknown): unknown {
  return isVatError(error, PROJECTION_STORE_READ_FAILED_CODE) ? (error as Error).cause : error;
}

/** The store each {@link forgivingStore} stands in front of, for {@link storeBehindForTest}. */
const behind = new WeakMap<FactStore, FactStore>();

/**
 * The backend's own store, which its eviction seams take. For the query lane's test seams only: a
 * call on it is not forgiven.
 *
 * @param store - The store a run holds
 * @returns The store {@link forgivingStore} was given
 */
export function storeBehindForTest(store: FactStore): FactStore {
  return behind.get(store) ?? store;
}

/**
 * `store`, answering as an empty store from its first failure on.
 *
 * The calls with no empty answer throw what the query lane asks again on: the run's row sets, the
 * rows of a stored answer it has admitted, and a copy of rows it has counted on.
 *
 * @param store - An open store
 * @param loss - The run's loss, shared by its connections
 * @param file - The store's file, and the backend's reading of its errors
 * @returns The store the run uses
 */
export function forgivingStore(store: FactStore, loss: StoreLoss, file: StoreFile): FactStore {
  const held = (): FactStore => (loss.failure === undefined ? store : EMPTY_STORE);
  /** A failed call's answer: `missed`, unless the failure is not the store's. */
  const elseMissed = <T>(missed: () => T) => (error: unknown): T => {
    if (!loss.endsWith(error, file)) throw error;
    return missed();
  };
  const elseLost = elseMissed<never>(() => {
    throw storeLostError();
  });
  const forgiving: FactStore = {
    writeBlobFacts: (write) => held().writeBlobFacts(write).catch(elseMissed(nothing)),
    readBlobFacts: (contentKeys, request) => held().readBlobFacts(contentKeys, request).catch(elseMissed(() => noneHeld(request))),
    writeExtent: (key, rows) => held().writeExtent(key, rows).catch(elseMissed(nothing)),
    readExtent: (key, request) => held().readExtent(key, request).catch(elseMissed(nothing)),
    writeRowSets: (write) => held().writeRowSets(write).catch(elseLost),
    readRowSets: (ids, request) => held().readRowSets(ids, request).catch(elseLost),
    readMapRowSets: (groups) => held().readMapRowSets(groups).catch(elseLost),
    readReduces: (subjects, limit) => held().readReduces(subjects, limit).catch(elseMissed(() => new Map())),
    writeReduces: (writes, answers) => held().writeReduces(writes, answers).catch(elseMissed(() => false)),
    readReducedRows: (keys, relation) => held().readReducedRows(keys, relation).catch(elseMissed(() => {
      throw reducedRowsGone(keys, relation);
    })),
    close: () => store.close(),
    attachedTo: (target, schema, work) => {
      try {
        return held().attachedTo(target, schema, work);
      } catch (error) {
        throw loss.endsWith(error, file) ? storeLostError() : error;
      }
    },
  };
  behind.set(forgiving, store);
  return forgiving;
}

/** What a run that lost its store reads and writes: no row, and nowhere to file one, its row sets included. */
const EMPTY_STORE: FactStore = {
  writeBlobFacts: () => Promise.resolve(),
  readBlobFacts: (_contentKeys, request) => Promise.resolve(noneHeld(request)),
  writeExtent: () => Promise.resolve(),
  readExtent: () => Promise.resolve(undefined),
  writeRowSets: () => Promise.reject(storeLostError()),
  readRowSets: () => Promise.reject(storeLostError()),
  readMapRowSets: () => Promise.reject(storeLostError()),
  readReduces: () => Promise.resolve(new Map()),
  writeReduces: () => Promise.resolve(false),
  readReducedRows: (keys, relation) => Promise.reject(reducedRowsGone(keys, relation)),
  close: () => Promise.resolve(),
  attachedTo: () => {
    throw storeLostError();
  },
};

function nothing(): undefined {
  return undefined;
}

/** A read that found no key: each table asked for, holding no row. */
function noneHeld<Rows>(request: { readonly tables: readonly string[] }): { rows: Rows; present: Set<never> } {
  return { rows: Object.fromEntries(request.tables.map((table) => [table, []])) as Rows, present: new Set() };
}

function reducedRowsGone(keys: Parameters<FactStore['readReducedRows']>[0], relation: Parameters<FactStore['readReducedRows']>[1]): StoredRowsEvictedError {
  return new StoredRowsEvictedError({ tier: 'reduce', relation, keys });
}
