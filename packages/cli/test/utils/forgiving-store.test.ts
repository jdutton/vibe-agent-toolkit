/**
 * The store a run is handed (`forgivingStore`): its first failure ends its use for the run, said
 * once, and every call after it answers without reaching the real one: as an empty store, or, for the
 * run's row sets, that the store is lost. An error
 * that is not the store's is thrown on, and in a test process that planted no fault so is one that
 * is: that is what keeps a broken statement of VAT's own from shipping as a cache that never works.
 */

import { ALL_BLOB_REQUEST, ALL_EXTENT_REQUEST, isStoredRowsEvicted, StoreQuestionUnavailableError, type FactStore } from '@vibe-agent-toolkit/resources';
import { TEST_STORE_FAULT_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgivingStore, isStoreLost, StoreLoss, type StoreFile } from '../../src/utils/forgiving-store.js';
import { resetUnscopedNoticeLedger } from '../../src/utils/operator-notices.js';
import { captureStderr } from '../projection-store-test-doubles.js';

/** An error of the store's, and one of VAT's. */
const FAILED = new Error('database is locked');
const DEFECT = new TypeError('x is not a function');

const FILE: StoreFile = { path: '/cache/projection.db', lockPath: '/cache/projection.db.lock', faultOf: (error) => (error === FAILED ? 'moment' : undefined) };

/** Every port call an empty store can answer, and its answer. */
const CALLS: ReadonlyArray<readonly [name: Exclude<keyof FactStore, 'close' | 'attachedTo' | 'readReducedRows' | 'writeRowSets' | 'readRowSets' | 'readMapRowSets'>, call: (store: FactStore) => Promise<unknown>, empty: unknown]> = [
  ['writeBlobFacts', (store) => store.writeBlobFacts({} as never), undefined],
  ['readBlobFacts', (store) => store.readBlobFacts([], { ...ALL_BLOB_REQUEST, tables: ['blobs'] }), { rows: { blobs: [] }, present: new Set() }],
  ['writeExtent', (store) => store.writeExtent({} as never, {} as never), undefined],
  ['readExtent', (store) => store.readExtent({} as never, ALL_EXTENT_REQUEST), undefined],
  ['readReduces', (store) => store.readReduces([], 1), new Map()],
  ['writeReduces', (store) => store.writeReduces([], []), false],
];

/** The calls a lost store has no answer for: the run's row sets, and the copy of its rows. */
const UNANSWERED: ReadonlyArray<readonly [name: keyof FactStore, call: (store: FactStore) => unknown]> = [
  ['writeRowSets', (store) => store.writeRowSets({} as never)],
  ['readRowSets', (store) => store.readRowSets([], { tables: ['dataFiles'] })],
  ['readMapRowSets', (store) => store.readMapRowSets([])],
  ['attachedTo', (store) => store.attachedTo({} as never, 'store', () => undefined)],
];

/** A store whose every call throws `error`, counting the calls that reached it. */
function failing(error: unknown): { readonly store: FactStore; readonly reached: string[] } {
  const reached: string[] = [];
  const fail = (name: string) => () => {
    reached.push(name);
    if (name === 'attachedTo') throw error;
    return Promise.reject(error as Error);
  };
  const names = [...CALLS.map(([name]) => name), ...UNANSWERED.map(([name]) => name), 'readReducedRows', 'close'];
  return { store: Object.fromEntries(names.map((name) => [name, fail(name)])) as unknown as FactStore, reached };
}

let stderr: ReturnType<typeof captureStderr>;
beforeEach(() => {
  vi.stubEnv(TEST_STORE_FAULT_ENV, '0');
  resetUnscopedNoticeLedger();
  stderr = captureStderr();
});
afterEach(() => {
  stderr.restore();
  vi.unstubAllEnvs();
});

/** What `work` threw or rejected with. */
async function thrownBy(work: () => unknown): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

describe('a store that fails', () => {
  it.each(CALLS)('%s answers as an empty store, then every call does and none reaches it', async (name, call, empty) => {
    const { store, reached } = failing(FAILED);
    const loss = new StoreLoss();
    const forgiving = forgivingStore(store, loss, FILE);

    expect(await call(forgiving)).toEqual(empty);
    for (const [, later, nothing] of CALLS) expect(await later(forgiving)).toEqual(nothing);
    expect(reached).toEqual([name]);
    expect(loss.failure).toEqual({ error: FAILED });
    expect(stderr.written).toEqual([
      'The projection store at /cache/projection.db failed (database is locked), so the rest of this run does without it:'
      + ' the answer is the same, only slower.\n',
    ]);
  });

  it.each([
    ['damaged', 'The file is damaged: the next run that can have it to itself deletes it and starts an empty one.'],
    ['suspect', 'The file may be damaged: the next run that can have it to itself checks it, and if it is, deletes it and starts an empty one.'],
    ['readOnly', 'Make the file, any -wal and -shm beside it, and their directory writable, or point VAT_CACHE_DIR at a directory that is.'],
    ['full', 'Free some space, or point VAT_CACHE_DIR at a directory that has some.'],
    ['defect', 'This is a defect in VAT, not in the file: please report it.'],
    ['lock', 'Make the lock file and its directory writable, or delete the lock file while no vat command is running.'],
  ] as const)('tells the backend of the failure, and the operator what happens to the file (%s)', async (fault, told) => {
    const lost: unknown[] = [];
    const file: StoreFile = { ...FILE, faultOf: () => fault, lost: (error) => lost.push(error) };

    await forgivingStore(failing(FAILED).store, new StoreLoss(), file).readExtent({} as never, ALL_EXTENT_REQUEST);
    expect(lost).toEqual([FAILED]);
    expect(stderr.written).toEqual([expect.stringMatching(/, so the rest of this run does without it: the answer is the same, only slower\. /u)]);
    expect(stderr.written[0]?.endsWith(` ${told}\n`), stderr.written[0]).toBe(true);
  });

  it.each(UNANSWERED)('%s has no empty answer: it says the store is lost, whether by it or before it, and the lane asks again', async (name, call) => {
    const { store, reached } = failing(FAILED);
    const forgiving = forgivingStore(store, new StoreLoss(), FILE);

    expect(isStoreLost(await thrownBy(() => call(forgiving))), 'lost by the call itself').toBe(true);
    for (const [, later] of UNANSWERED) expect(isStoreLost(await thrownBy(() => later(forgiving))), 'lost before the call').toBe(true);
    expect(reached).toEqual([name]);
    expect(stderr.written).toHaveLength(1);
  });

  it('has no empty answer for a stored answer\'s rows the run counts on: they are gone', async () => {
    const forgiving = forgivingStore(failing(FAILED).store, new StoreLoss(), FILE);

    expect(isStoredRowsEvicted(await thrownBy(() => forgiving.readReducedRows(['k'], 'ts_import_targets')))).toBe(true);
  });
});

describe('an error that does not end the store\'s use', () => {
  it.each([
    ['a defect in VAT', DEFECT],
    ['an optional question that found the store busy', new StoreQuestionUnavailableError(FAILED)],
  ])('is thrown on by every call, with no notice: %s', async (_case, error) => {
    const { store } = failing(error);
    const loss = new StoreLoss();
    const forgiving = forgivingStore(store, loss, FILE);

    for (const [, call] of CALLS) expect(await thrownBy(() => call(forgiving))).toBe(error);
    expect(await thrownBy(() => forgiving.readReducedRows([], 'r'))).toBe(error);
    for (const [, call] of UNANSWERED) expect(await thrownBy(() => call(forgiving))).toBe(error);
    expect(loss.failure).toBeUndefined();
    expect(stderr.written).toEqual([]);
  });
});

describe('a store failure in a test that planted none', () => {
  it('is thrown on, so a statement of VAT\'s own that no longer runs fails the suite', async () => {
    vi.stubEnv(TEST_STORE_FAULT_ENV, undefined);
    const loss = new StoreLoss();

    expect(await thrownBy(() => forgivingStore(failing(FAILED).store, loss, FILE).readExtent({} as never, ALL_EXTENT_REQUEST))).toBe(FAILED);
    expect(loss.failure).toBeUndefined();
  });
});
