/**
 * What the backend offers a caller that outlives its store: a warm open that no writer can hold up,
 * a stored row that does not decode told apart from a defect, and a damaged store replaced only by
 * an open that has it to itself. Every other run but the racing ones is a connection in this
 * process, so nothing waits: SQLite keeps two connections of one process apart as it does two
 * processes.
 *
 * No file here is removed, renamed or replaced while a connection holds it: Windows refuses that.
 */

import { spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { ALL_EXTENT_REQUEST, type ExtentKey, type FactStore } from '@vibe-agent-toolkit/resources';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  markLostStore,
  openSqliteFactStore,
  type SqliteStoreOptions,
  storeFaultOf,
} from '../../src/index.js';
import { deleteMarkedStore } from '../../src/store-file.js';
import { sampleExtentRows } from '../fixtures.js';

const suite = setupSyncTempDirSuite('store-lost');
beforeAll(suite.beforeAll);
afterAll(suite.afterAll);
beforeEach(suite.beforeEach);

const KEY: ExtentKey = { rootId: 'root-1', treeHash: 'tree-aaa' };

/** Why each open of the running test deleted a store. */
const discards: string[] = [];

/** What a lock costs each test: nothing, since no connection here waits for one. */
function options(): SqliteStoreOptions {
  return {
    directory: suite.getTempDir(),
    busyTimeoutMs: 0,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
    onDiscard: (reason) => {
      discards.push(reason);
    },
  };
}

function databaseFile(): string {
  return safePath.join(suite.getTempDir(), 'projection.db');
}

function lockFile(): string {
  return `${databaseFile()}.lock`;
}

function marker(): string {
  return `${databaseFile()}.damaged`;
}

/** Connections and stores a test leaves open, closed after it, newest first. */
const others: Array<{ close: () => unknown }> = [];
afterEach(async () => {
  for (const other of others.splice(0).reverse()) await other.close();
  discards.length = 0;
});

/** Open a store that stays open until the test ends. */
function openHeld(): FactStore {
  const store = openSqliteFactStore(options());
  others.push(store);
  return store;
}

/** A closed store holding one extent. */
async function primed(): Promise<void> {
  const store = openSqliteFactStore(options());
  await store.writeExtent(KEY, sampleExtentRows(KEY.rootId));
  await store.close();
}

/** How many resources the store holds for {@link KEY}: 0 for a store that never saw it. */
async function resourcesHeld(store: FactStore): Promise<number> {
  return (await store.readExtent(KEY, ALL_EXTENT_REQUEST))?.resources.length ?? 0;
}

/** Open the store, count what it holds, and close it. */
async function resourcesAtNextOpen(): Promise<number> {
  const store = openSqliteFactStore(options());
  try {
    return await resourcesHeld(store);
  } finally {
    await store.close();
  }
}

/** Another connection, to the store or its lock, that has read it. */
function otherConnection(file = databaseFile()): DatabaseSync {
  const other = new DatabaseSync(file);
  others.push(other);
  other.prepare('SELECT count(*) FROM sqlite_schema').get();
  return other;
}

/** Overwrite the store's bytes from `start` on, in place: its file is open in some tests. */
function overwriteFrom(start: number, byte: number, end = statSync(databaseFile()).size): void {
  const handle = openSync(databaseFile(), 'r+');
  try {
    writeSync(handle, Buffer.alloc(end - start, byte), 0, end - start, start);
  } finally {
    closeSync(handle);
  }
}

/** What `work` threw. */
async function thrownBy(work: () => unknown): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

/** A SQLite refusal as `node:sqlite` raises one. */
function sqliteError(errcode: number): Error {
  return Object.assign(new Error(`sqlite ${String(errcode)}`), { code: 'ERR_SQLITE_ERROR', errcode });
}

describe('a warm open', () => {
  it('takes no write lock: it opens and reads while another connection holds it', async () => {
    await primed();
    otherConnection().exec('BEGIN IMMEDIATE');

    expect(await resourcesAtNextOpen()).toBe(1);
  });
});

describe('a stored row that does not decode', () => {
  it('fails its read as the store\'s damage, naming the parse error', async () => {
    await primed();
    expect(Number(otherConnection().prepare("UPDATE zone_provenance SET parameterSet = 'not json'").run().changes)).toBeGreaterThan(0);

    const failure = await thrownBy(() => openHeld().readExtent(KEY, ALL_EXTENT_REQUEST));
    expect(storeFaultOf(failure)).toBe('damaged');
    expect(String(failure)).toContain('not valid JSON');
  });
});

describe('the lock that says who has the store open', () => {
  it('keeps an open from even making the file while another run has it alone', async () => {
    new DatabaseSync(lockFile()).close();
    otherConnection(lockFile()).exec('BEGIN EXCLUSIVE');

    const refusal = await thrownBy(() => openSqliteFactStore(options()));
    expect(storeFaultOf(refusal)).toBe('moment');
    expect(existsSync(databaseFile())).toBe(false);
  });

  it('is held from the open until the store has closed', async () => {
    const store = openSqliteFactStore(options());
    const other = otherConnection(lockFile());
    expect(storeFaultOf(await thrownBy(() => other.exec('BEGIN EXCLUSIVE')))).toBe('moment');

    const closed: unknown[] = [];
    const close = Reflect.get(DatabaseSync.prototype, 'close') as () => void;
    const spy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      closed.push(toForwardSlash(this.location() ?? '').split('/').at(-1));
      close.call(this);
    });
    try {
      await store.close();
    } finally {
      spy.mockRestore();
    }
    expect(closed).toEqual(['projection.db', 'projection.db.lock']);
    other.exec('BEGIN EXCLUSIVE');
  });

  it('is at fault itself when it is no lock file, and the store is left alone', async () => {
    await primed();
    writeFileSync(lockFile(), Buffer.alloc(4096, 0x5a));

    expect(storeFaultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('lock');
    expect(existsSync(marker())).toBe(false);
    rmSync(lockFile());
    expect(await resourcesAtNextOpen()).toBe(1);
  });

  // Root writes to a read-only file, and so does Windows' administrator.
  it.skipIf(CANNOT_DENY_READS)('opens a store read-only, but never counts as held alone', async () => {
    await primed();
    chmodSync(lockFile(), 0o444);
    expect(await resourcesAtNextOpen()).toBe(1);

    writeFileSync(marker(), '');
    const holder = otherConnection(lockFile());
    holder.exec('BEGIN');
    holder.prepare('SELECT count(*) FROM sqlite_schema').get();
    expect(storeFaultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('lock');
    expect(existsSync(databaseFile())).toBe(true);
  });
});

describe('an open that finds the store damaged', () => {
  /** A table of ours without its columns. */
  const wrongTable = (): void => {
    const database = new DatabaseSync(databaseFile());
    database.exec('CREATE TABLE roots (unused TEXT)');
    database.close();
  };

  it.each<[string, () => void | Promise<void>, RegExp]>([
    ['is not a database', () => {
      writeFileSync(databaseFile(), Buffer.alloc(4096, 0x5a));
    }, /not a database/u],
    ['was cut short', async () => {
      await primed();
      const bytes = readFileSync(databaseFile());
      writeFileSync(databaseFile(), bytes.subarray(0, Math.floor(bytes.length / 2)));
    }, /malformed/u],
    ['has a table no statement of ours fits', wrongTable, /no column|no such column/u],
  ])('starts an empty one when the file %s, saying why', async (_case, plant, reason) => {
    await plant();
    writeFileSync(`${databaseFile()}-wal`, 'stale');
    writeFileSync(`${databaseFile()}-shm`, 'stale');

    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toEqual([expect.stringMatching(reason)]);
    expect(existsSync(marker())).toBe(false);
    await primed();
    expect(await resourcesAtNextOpen()).toBe(1);
    expect(discards).toHaveLength(1);
  });

  it('deletes nothing while another run has the store open, and the open after that run starts it again', async () => {
    await primed();
    const holder = openSqliteFactStore(options());
    // The header: a file SQLite calls no database before it asks who holds it.
    overwriteFrom(0, 0x5a, 100);
    const size = statSync(databaseFile()).size;

    expect(storeFaultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('damaged');
    expect(statSync(databaseFile()).size).toBe(size);
    expect(discards).toEqual([]);

    await holder.close().catch(() => undefined);
    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toHaveLength(1);
  });
});

describe('a store a run lost', () => {
  it('is left where it is while any run has it open, then started again by the next open', async () => {
    await primed();
    const holder = openSqliteFactStore(options());
    const lost = openSqliteFactStore(options());
    overwriteFrom(4096, 0);
    const failure = await thrownBy(() => lost.readExtent(KEY, ALL_EXTENT_REQUEST));

    markLostStore(lost, failure);
    expect(existsSync(marker())).toBe(true);
    await lost.close().catch(() => undefined);
    expect(storeFaultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('damaged');
    expect(existsSync(databaseFile())).toBe(true);

    await holder.close().catch(() => undefined);
    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toHaveLength(1);
    expect(existsSync(marker())).toBe(false);
  });

  it.each([
    [11, true],
    [26, true],
    [1555, true],
    [1, true],
    [5, false],
    [8, false],
    [10, false],
    [13, false],
    [14, false],
  ])('is marked only by a failure that speaks against its file (code %i: %s)', async (errcode, marked) => {
    markLostStore(openHeld(), sqliteError(errcode));
    expect(existsSync(marker())).toBe(marked);
  });

  it('is not marked once it has closed: the file there may be another run\'s by then', async () => {
    const store = openSqliteFactStore(options());
    await store.close();
    markLostStore(store, sqliteError(11));
    expect(existsSync(marker())).toBe(false);
  });

  it.skipIf(CANNOT_DENY_READS)('stays a miss when the marker cannot be written', async () => {
    const store = openHeld();
    chmodSync(suite.getTempDir(), 0o555);
    try {
      markLostStore(store, sqliteError(11));
    } finally {
      chmodSync(suite.getTempDir(), 0o755);
    }
    expect(existsSync(marker())).toBe(false);
  });
});

describe('a store marked damaged', () => {
  // A run killed after the marker, then between each two deletions.
  it.each([
    ['nothing else', []],
    ['its -wal', ['-wal']],
    ['its -wal and -shm', ['-wal', '-shm']],
    ['every file but the marker', ['-wal', '-shm', '']],
  ])('is started again when the run that marked it was killed having deleted %s', async (_case, deleted) => {
    await primed();
    writeFileSync(`${databaseFile()}-wal`, 'stale');
    writeFileSync(`${databaseFile()}-shm`, 'stale');
    writeFileSync(marker(), '');
    for (const companion of deleted) rmSync(`${databaseFile()}${companion}`);

    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toHaveLength(1);
    expect(existsSync(marker())).toBe(false);
  });

  it('stays marked when the file system refuses the deletion', async () => {
    mkdirSyncReal(databaseFile());
    writeFileSync(marker(), '');

    expect(storeFaultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('moment');
    expect(existsSync(marker())).toBe(true);
  });

  it('is not deleted by a run that had to wait for another to replace it', async () => {
    await primed();

    expect(deleteMarkedStore(databaseFile(), 0)).toBe(false);
    expect(await resourcesAtNextOpen()).toBe(1);
  });

  it('is replaced at most once by runs that meet it together, and a sound store is left', async () => {
    await primed();
    writeFileSync(marker(), '');
    const gate = otherConnection(lockFile());
    gate.exec('BEGIN EXCLUSIVE');
    const runs = [1, 2].map(() => raceToReplace(suite.getTempDir()));
    await Promise.all(runs.map((run) => run.ready));
    gate.exec('ROLLBACK');

    const outcomes = await Promise.all(runs.map((run) => run.outcome));
    // A run that could not have the store to itself goes without it: never a second deletion.
    expect(outcomes.reduce((total, { discards: count }) => total + count, 0)).toBeLessThanOrEqual(1);
    for (const { fault } of outcomes) expect([undefined, 'damaged', 'moment']).toContain(fault);
    await primed();
    expect(await resourcesAtNextOpen()).toBe(1);
  });
});

/** One run in its own process, opening the store in `directory`. */
function raceToReplace(directory: string): { readonly ready: Promise<void>; readonly outcome: Promise<{ discards: number; fault?: string }> } {
  const child = spawn(process.execPath, ['--no-warnings', resolveFromImportMeta(import.meta.url, 'store-replace-child.mjs'), directory], { stdio: ['ignore', 'pipe', 'inherit'] });
  let printed = '';
  const outcome = new Promise<{ discards: number; fault?: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(JSON.parse(printed.replace('ready\n', '')) as { discards: number; fault?: string });
      else reject(new Error(`the child exited ${String(code)}: ${printed}`));
    });
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      printed += chunk;
      if (printed.includes('ready\n')) resolve();
    });
    outcome.catch(reject);
  });
  return { ready, outcome };
}
