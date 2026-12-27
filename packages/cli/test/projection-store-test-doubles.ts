/**
 * Shared doubles for the `projection-store` suites — the unit file
 * (`test/utils/projection-store.test.ts`) and the real-git integration file
 * (`test/integration/projection-store-git.integration.test.ts`).
 *
 * Each suite registers the backend mock itself (`vi.mock` is per file), with a
 * factory that imports THIS module and returns `backend.moduleExports()`. The
 * factory and the test's own static import resolve to one module instance, so
 * the state a test inspects is the state the mocked backend wrote.
 *
 * Deliberately free of any import of `src/utils/projection-store.js` or
 * `@vibe-agent-toolkit/projection-sqlite`: the mock factory loads this module,
 * and a module that loaded the subject from inside the subject's own mock
 * factory would be a cycle.
 */

import { emptyBlobRows } from '@vibe-agent-toolkit/resources';
import { detachGitEnv } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, vi } from 'vitest';

/** A read-only window onto one fake store's lifetime. */
interface FakeStoreHandle {
  /**
   * How many times `close()` reached the store.
   *
   * Counted rather than merely flagged: the real backend promises close is
   * idempotent, which means a double-close in the subject would leave no trace
   * anywhere else.
   */
  readonly closeCount: () => number;
  /** Whether the connection is still usable — what "the store outlived the frame that built the source" actually means. */
  readonly isOpen: () => boolean;
}

interface StoreRecord {
  closeCount: number;
  closed: boolean;
}

const stores: StoreRecord[] = [];

/**
 * What each next store call (a read or a write, never `close()`) rejects with,
 * consumed in order; empty means answer normally. Scripts a store another
 * process holds mid-run.
 */
const callFailures: unknown[] = [];

/**
 * What each next `close()` rejects with after closing, consumed in order; empty
 * means close cleanly. Scripts a checkpoint the real backend could not finish.
 */
const closeFailures: unknown[] = [];

/**
 * 🪤 A closed fake REJECTS every later call rather than quietly succeeding.
 * That mirrors the real contract ("a store that has been closed rejects further
 * calls rather than silently reopening — a reopen would hide a lifetime bug in
 * the caller"), and without it the "still usable later" test could not fail: a
 * permissive fake answers a closed store's reads happily and the lifetime bug
 * it exists to catch would sail through green.
 */
function makeStore(): unknown {
  const record: StoreRecord = { closeCount: 0, closed: false };
  stores.push(record);
  const refuseIfClosed = (): void => {
    if (record.closed) throw new Error('store is closed');
  };
  // Run inside a promise executor so a refusal arrives as a REJECTION, as it
  // would from the real async backend, rather than as a synchronous throw.
  const guarded = <T>(value: T) => (): Promise<T> =>
    new Promise((resolve) => {
      refuseIfClosed();
      const failure = callFailures.shift();
      if (failure !== undefined) throw failure;
      resolve(value);
    });
  return {
    writeBlobFacts: guarded(undefined),
    // Holds nothing: a warm miss asks the blob tier for reusable facts and gets none.
    readBlobFacts: guarded({ rows: emptyBlobRows(), present: new Set() }),
    writeExtent: guarded(undefined),
    readExtent: guarded(undefined),
    writeRowSets: guarded(undefined),
    // Holds nothing, as the blob tier: every row set is absent.
    readRowSets: guarded({ rows: {}, present: new Set() }),
    // Holds nothing, as the other tiers: every subject is a miss.
    readReduces: guarded(new Map()),
    // A re-stamp that lands, as the port's contract returns.
    writeReduces: guarded(true),
    readReducedRows: guarded(new Map()),
    close: () => {
      record.closeCount += 1;
      record.closed = true;
      const failure = closeFailures.shift();
      return failure === undefined ? Promise.resolve() : Promise.reject(failure as Error);
    },
  };
}

// `options` records the ARGUMENT, not just the count: the subject must open the
// backend's DEFAULT directory (which `VAT_CACHE_DIR` decides), so a build that
// started passing a directory of its own is visible here.
const openCalls = { count: 0, options: [] as unknown[] };

/**
 * The fake backend's `DEFAULT_BLOB_TIER_BUDGET_BYTES`: a value no real default
 * has, so an open that carries it took its budget from the backend's export.
 */
export const FAKE_BLOB_TIER_BUDGET_BYTES = 4242;

/**
 * The fake backend's `DEFAULT_ROW_SET_TIER_BUDGET_BYTES`: a value no real default has, and not the
 * blob tier's, so an open that carries it took the row-set budget from the backend's export.
 */
export const FAKE_ROW_SET_TIER_BUDGET_BYTES = 2424;

/** The fake backend's `DEFAULT_REDUCE_TIER_BUDGET_BYTES`: a value no real default has. */
export const FAKE_REDUCE_TIER_BUDGET_BYTES = 4224;

/** The fake's stand-in for the backend's `StoreUnopenableError`. */
export class FakeUnopenableError extends Error {
  constructor(readonly databasePath: string) {
    super(`The projection store at ${databasePath} could not be opened: file is not a database`);
  }
}

/** The fake's stand-in for a store the backend says cannot answer now: another process's lock, a read-only file. */
export class FakeUnavailableNowError extends Error {
  constructor() {
    super('database is locked');
  }
}

/** The fake's stand-in for a read that found the store's file damaged. */
export class FakeDamagedError extends Error {
  constructor() {
    super('database disk image is malformed');
  }
}

/**
 * What each next open throws instead of opening, consumed in order; empty
 * means open normally. Lets a test script "the file is damaged" and "the
 * replacement failed too" without a real database.
 */
const openFailures: unknown[] = [];

/**
 * What each next replacement of a damaged file does, consumed in order: whether it deleted the file
 * (`true` when empty, `false` when another run already had), or the error it throws.
 */
const replacements: unknown[] = [];

/** What the subject closed each lost store with. */
const lostWith: unknown[] = [];

/** The fake backend's database file, under its default store directory. */
export const FAKE_DATABASE_PATH = '/fake-cache/projection.db';

/** The mock backend, and the state the tests inspect it through. */
export const backend = {
  stores,
  openCalls,
  openFailures,
  closeFailures,
  callFailures,
  replacements,
  lostWith,
  /** The module namespace a `vi.mock('@vibe-agent-toolkit/projection-sqlite', …)` factory returns. */
  moduleExports: (): Record<string, unknown> => ({
    DEFAULT_BLOB_TIER_BUDGET_BYTES: FAKE_BLOB_TIER_BUDGET_BYTES,
    DEFAULT_ROW_SET_TIER_BUDGET_BYTES: FAKE_ROW_SET_TIER_BUDGET_BYTES,
    DEFAULT_REDUCE_TIER_BUDGET_BYTES: FAKE_REDUCE_TIER_BUDGET_BYTES,
    openSqliteFactStore: (...args: unknown[]) => {
      openCalls.count += 1;
      openCalls.options.push(args[0]);
      const failure = openFailures.shift();
      if (failure !== undefined) throw failure;
      return makeStore();
    },
    isStoreUnopenableError: (error: unknown) => error instanceof FakeUnopenableError,
    isStoreUnavailableNow: (error: unknown) => error instanceof FakeUnavailableNowError,
    storeFaultOf: (error: unknown) => {
      if (error instanceof FakeUnavailableNowError) return 'moment';
      return error instanceof FakeDamagedError || error instanceof FakeUnopenableError ? 'damaged' : undefined;
    },
    defaultStoreDirectory: () => '/fake-cache',
    storeDatabasePath: (directory: string) => `${directory}/projection.db`,
    replaceDamagedStore: () => {
      const outcome = replacements.shift() ?? true;
      if (typeof outcome !== 'boolean') throw outcome;
      return { store: makeStore(), discarded: outcome };
    },
    closeLostStore: async (store: { close: () => Promise<void> }, failure: unknown) => {
      lostWith.push(failure);
      await store.close();
      return false;
    },
  }),
};

/**
 * The most recently opened fake store, as a lifetime handle.
 *
 * Throws rather than returning `undefined` when nothing was opened: a test that
 * expected a store and got none must fail on that fact, not slide into
 * comparing `undefined` against `undefined` and pass.
 */
export function lastStore(): FakeStoreHandle {
  const record = stores.at(-1);
  if (record === undefined) throw new Error('no store was opened');
  return {
    closeCount: () => record.closeCount,
    isOpen: () => !record.closed,
  };
}

/** Capture everything written to stderr for one call. */
export function captureStderr(): { readonly written: string[]; restore: () => void } {
  const written: string[] = [];
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  return { written, restore: () => spy.mockRestore() };
}

/**
 * Register the per-test isolation both suites need: a detached git env, the
 * fake backend reset, the process's "once" notice ledger reset, and every
 * named env variable restored exactly.
 *
 * @param options.envNames - The process-global variables a test may set
 * @param options.resetUnscopedNoticeLedger - The subject's ledger reset, passed in so this module never imports the subject
 */
export function isolateProjectionStoreTests(options: {
  readonly envNames: readonly string[];
  readonly resetUnscopedNoticeLedger: () => void;
}): void {
  let restoreGitEnv: () => void = () => undefined;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    // 🪤 A git child inherits `GIT_DIR` / `GIT_INDEX_FILE` from whatever spawned
    // this run — a hook, an outer `vat validate` — and would then snapshot the
    // OUTER repository while the fixture sat untouched.
    restoreGitEnv = detachGitEnv();
    for (const name of options.envNames) saved.set(name, process.env[name]);
    stores.length = 0;
    openCalls.count = 0;
    openCalls.options.length = 0;
    openFailures.length = 0;
    closeFailures.length = 0;
    callFailures.length = 0;
    replacements.length = 0;
    lostWith.length = 0;
    // The process's own "once" ledger: a notice printed outside every scope by an earlier test
    // would otherwise silence the same notice in every later scope of this worker.
    options.resetUnscopedNoticeLedger();
  });

  afterEach(() => {
    // Restored rather than deleted: these variables are process-global, and a
    // test that leaks one turns every later test in the same worker into a
    // different test. "Passes in isolation, fails in the suite" is the
    // signature. The sharpest: a leaked `VAT_CACHE=0` silently disables the
    // parse cache, and a leaked `VAT_CACHE_DIR` pointing at a
    // deleted temp directory makes every later store open somewhere no
    // assertion looks.
    for (const name of options.envNames) {
      delete process.env[name];
      const value = saved.get(name);
      if (value !== undefined) process.env[name] = value;
    }
    restoreGitEnv();
    vi.restoreAllMocks();
  });
}
