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
import fs, { chmodSync, closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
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
import { settleMarkedStore } from '../../src/store-file.js';
import { sampleExtentRows } from '../fixtures.js';

const suite = setupSyncTempDirSuite('store-lost');
beforeAll(suite.beforeAll);
afterAll(suite.afterAll);
beforeEach(suite.beforeEach);

const KEY: ExtentKey = { rootId: 'root-1', treeHash: 'tree-aaa' };

/** Why each open of the running test deleted a store. */
const discards: string[] = [];

/** What each open of the running test found held against a store it kept. */
const cleared: string[] = [];

/** What a lock costs each test: nothing, since no connection here waits for one. */
function options(): SqliteStoreOptions {
  return {
    directory: suite.getTempDir(),
    busyTimeoutMs: 0,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
    onTierPastBudget: () => undefined,
    onDiscard: (reason) => {
      discards.push(reason);
    },
    onSound: (reason) => {
      cleared.push(reason);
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

/** How the store under test failed. */
function faultOf(error: unknown): ReturnType<typeof storeFaultOf> {
  return storeFaultOf(error, databaseFile());
}

/** Connections and stores a test leaves open, closed after it, newest first. */
const others: Array<{ close: () => unknown }> = [];
afterEach(async () => {
  for (const other of others.splice(0).reverse()) await other.close();
  discards.length = 0;
  cleared.length = 0;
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

/** Run `work`, noting what is on disk at the moment each lock is let go. */
async function atEachLockClose(work: () => unknown): Promise<Array<{ readonly database: boolean; readonly marker: boolean }>> {
  const seen: Array<{ database: boolean; marker: boolean }> = [];
  await spyingOnClose((file) => {
    if (file === 'projection.db.lock') seen.push({ database: existsSync(databaseFile()), marker: existsSync(marker()) });
  }, work);
  return seen;
}

/** Run `work`, telling `closing` the name of each database file just before its connection closes. */
async function spyingOnClose(closing: (file: string | undefined) => void, work: () => unknown): Promise<void> {
  const close = Reflect.get(DatabaseSync.prototype, 'close') as () => void;
  const spy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
    closing(toForwardSlash(this.location() ?? '').split('/').at(-1));
    close.call(this);
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
}

/** Mark the store after `errcode`, as a run that lost it does, and close it. */
async function lostTo(errcode: number): Promise<void> {
  const store = openSqliteFactStore(options());
  markLostStore(store, sqliteError(errcode));
  await store.close();
}

/** A store holding one extent whose last run was killed: its `-wal` and `-shm` are still there. */
async function killed(): Promise<void> {
  const store = openSqliteFactStore(options());
  await store.writeExtent(KEY, sampleExtentRows(KEY.rootId));
  const files = [databaseFile(), `${databaseFile()}-wal`, `${databaseFile()}-shm`].map((file) => ({ file, bytes: readFileSync(file) }));
  await store.close();
  for (const { file, bytes } of files) writeFileSync(file, bytes);
}

/** The next open fails as `fault`, deletes nothing, and leaves the marker for the open after it. */
async function expectKeptAfter(fault: string): Promise<void> {
  expect(faultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe(fault);
  expect(existsSync(marker())).toBe(true);
  expect(discards).toEqual([]);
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
    expect(faultOf(failure)).toBe('damaged');
    expect(String(failure)).toContain('not valid JSON');
  });
});

describe('the lock that says who has the store open', () => {
  it('keeps an open from even making the file while another run has it alone', async () => {
    new DatabaseSync(lockFile()).close();
    otherConnection(lockFile()).exec('BEGIN EXCLUSIVE');

    const refusal = await thrownBy(() => openSqliteFactStore(options()));
    expect(faultOf(refusal)).toBe('moment');
    expect(existsSync(databaseFile())).toBe(false);
  });

  it('is held from the open until the store has closed', async () => {
    const store = openSqliteFactStore(options());
    const other = otherConnection(lockFile());
    expect(faultOf(await thrownBy(() => other.exec('BEGIN EXCLUSIVE')))).toBe('moment');

    const closed: unknown[] = [];
    await spyingOnClose((file) => closed.push(file), () => store.close());
    expect(closed).toEqual(['projection.db', 'projection.db.lock']);
    other.exec('BEGIN EXCLUSIVE');
  });

  it('is at fault itself when it is no lock file, and the store is left alone', async () => {
    await primed();
    writeFileSync(lockFile(), Buffer.alloc(4096, 0x5a));

    expect(faultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('lock');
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
    const refusal = await thrownBy(() => openSqliteFactStore(options()));
    expect(faultOf(refusal)).toBe('lock');
    expect(String(refusal)).toMatch(/readonly.*marked.*no run can check or replace it/u);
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

    const refusal = await thrownBy(() => openSqliteFactStore(options()));
    expect(faultOf(refusal)).toBe('damaged');
    expect(String(refusal)).toContain('a run marked it after "file is not a database", and it is still in use');
    expect(statSync(databaseFile()).size).toBe(size);
    expect(discards).toEqual([]);

    await holder.close().catch(() => undefined);
    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toHaveLength(1);
  });
});

describe('the order of a replacement', () => {
  it('marks the store before the shared lock is let go, and deletes it before the exclusive one is', async () => {
    writeFileSync(databaseFile(), Buffer.alloc(4096, 0x5a));

    const [shared, alone, ...rest] = await atEachLockClose(() => openHeld());
    expect(shared).toEqual({ database: true, marker: true });
    expect(alone).toEqual({ database: false, marker: false });
    expect(rest, 'the store that is open keeps its lock').toEqual([]);
  });

  it('marks a store whose close is what met the damage, before its lock is let go', async () => {
    const store = openSqliteFactStore(options());
    const prepare = Reflect.get(DatabaseSync.prototype, 'prepare') as DatabaseSync['prepare'];
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.includes('wal_checkpoint')) throw sqliteError(11);
      return prepare.call(this, sql);
    });
    let failure: unknown;
    const seen = await atEachLockClose(async () => {
      failure = await thrownBy(() => store.close());
    });
    spy.mockRestore();

    expect(faultOf(failure)).toBe('damaged');
    expect(seen).toEqual([{ database: true, marker: true }]);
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
    expect(faultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('damaged');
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
    [1544, false],
    [10, false],
    [13, false],
    [14, false],
    [21, false],
    [25, false],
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

describe('a store marked after a failure that may be VAT\'s own', () => {
  it('is kept when it is sound, and the open says what the run failed with', async () => {
    await primed();
    await lostTo(1555);

    expect(await resourcesAtNextOpen()).toBe(1);
    expect(cleared).toEqual(['sqlite 1555']);
    expect(discards).toEqual([]);
    expect(existsSync(marker())).toBe(false);
  });

  /** An index whose entry differs from its row: `quick_check` calls it sound. */
  const damagedIndex = (): void => {
    const database = new DatabaseSync(databaseFile());
    database.exec('CREATE TABLE extra (n TEXT); INSERT INTO extra VALUES (\'indexed value\'); CREATE INDEX extra_n ON extra (n)');
    database.close();
    // The table's page comes first, the index's after it.
    const at = readFileSync(databaseFile()).lastIndexOf('indexed value');
    overwriteFrom(at, 0x5a, at + 1);
  };

  /** A file format one newer than SQLite writes: it reads, and refuses every write. */
  const newerFormat = (): void => {
    overwriteFrom(18, 3, 19);
  };

  it.each([
    ['an index does not match its table', damagedIndex],
    ['it refuses a write', newerFormat],
  ])('is replaced when %s', async (_case, damage) => {
    await primed();
    await lostTo(1555);
    damage();

    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toEqual(['sqlite 1555']);
    expect(cleared).toEqual([]);
  });

  it.each([
    [[1, 11]],
    [[11, 1]],
  ])('is replaced unchecked once any run found it damaged (%j)', async (errcodes) => {
    await primed();
    const store = openSqliteFactStore(options());
    for (const errcode of errcodes) markLostStore(store, sqliteError(errcode));
    await store.close();

    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toEqual(['sqlite 11']);
  });

  it('is marked damaged before it is deleted, so a run killed in between is not asked to check what is left', async () => {
    await primed();
    await lostTo(1);
    newerFormat();
    const marked: string[] = [];
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === `${databaseFile()}-wal`) marked.push(readFileSync(marker(), 'utf-8'));
      unlink(file);
    });
    try {
      expect(await resourcesAtNextOpen()).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(marked).toEqual(['damaged\nsqlite 1']);
  });
});

describe('a store that SQLite calls read-only', () => {
  it('is marked when the file system lets it be written, and replaced', async () => {
    await primed();
    overwriteFrom(18, 3, 19);
    const store = openSqliteFactStore(options());
    const failure = await thrownBy(() => store.writeExtent({ ...KEY, treeHash: 'tree-bbb' }, sampleExtentRows(KEY.rootId)));
    expect(faultOf(failure)).toBe('suspect');
    markLostStore(store, failure);
    await store.close();

    expect(await resourcesAtNextOpen()).toBe(0);
    expect(discards).toEqual([expect.stringContaining('readonly')]);
  });

  it.skipIf(CANNOT_DENY_READS)('is not marked when the file system does not', async () => {
    const store = openHeld();
    chmodSync(databaseFile(), 0o444);
    markLostStore(store, sqliteError(8));
    expect(faultOf(sqliteError(8))).toBe('readOnly');
    expect(existsSync(marker())).toBe(false);
  });

  describe.skipIf(CANNOT_DENY_READS).each(['-wal', '-shm'])('because its %s cannot be written', (companion) => {
    beforeEach(async () => {
      await killed();
      chmodSync(`${databaseFile()}${companion}`, 0o444);
    });

    it('is not marked by the run that meets it', async () => {
      const store = openSqliteFactStore(options());
      const failure = await thrownBy(() => store.writeExtent({ ...KEY, treeHash: 'tree-bbb' }, sampleExtentRows(KEY.rootId)));
      markLostStore(store, failure);

      expect(faultOf(failure)).toBe('readOnly');
      expect(faultOf(await thrownBy(() => store.close())), 'the checkpoint meets it too').toBe('readOnly');
      expect(existsSync(marker())).toBe(false);
    });

    it('is kept with its marker by an open that checks it, and served once it can be written', async () => {
      writeFileSync(marker(), 'suspect\nsqlite 1555');

      expect(faultOf(await thrownBy(() => openSqliteFactStore(options())))).toBe('readOnly');
      expect(existsSync(marker())).toBe(true);
      expect(discards).toEqual([]);

      chmodSync(`${databaseFile()}${companion}`, 0o644);
      expect(await resourcesAtNextOpen()).toBe(1);
      expect(cleared).toEqual(['sqlite 1555']);
    });
  });
});

describe('a check of a suspect store that the machine cuts short', () => {
  it('keeps the store and its marker when another connection holds the write lock', async () => {
    await primed();
    await lostTo(1555);
    // An older release's connection, which takes no lock file.
    const other = otherConnection();
    other.exec('BEGIN IMMEDIATE');
    await expectKeptAfter('moment');
    other.exec('ROLLBACK');

    expect(await resourcesAtNextOpen()).toBe(1);
  });

  it('keeps the store and its marker when the disk is full', async () => {
    await primed();
    await lostTo(1555);
    const exec = Reflect.get(DatabaseSync.prototype, 'exec') as DatabaseSync['exec'];
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      // One page more than it has is one too many, as on a full disk: SQLite itself raises the error.
      if (sql.includes('trial_write')) exec.call(this, 'PRAGMA max_page_count = 1');
      exec.call(this, sql);
    });
    try {
      await expectKeptAfter('full');
    } finally {
      spy.mockRestore();
    }

    expect(await resourcesAtNextOpen()).toBe(1);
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

    expect(faultOf(await thrownBy(() => openSqliteFactStore(options())))).toBeDefined();
    expect(existsSync(marker())).toBe(true);
  });

  it('is not deleted by a run that had to wait for another to replace it', async () => {
    await primed();

    expect(settleMarkedStore(databaseFile(), 0, () => false)).toBeUndefined();
    expect(await resourcesAtNextOpen()).toBe(1);
  });

  it('is replaced exactly once by runs that meet it together, and a sound store is left', async () => {
    await primed();
    writeFileSync(marker(), '');
    const gate = otherConnection(lockFile());
    gate.exec('BEGIN EXCLUSIVE');
    const runs = [1, 2].map(() => raceToReplace(suite.getTempDir()));
    await Promise.all(runs.map((run) => run.ready));
    gate.exec('ROLLBACK');

    const outcomes = await Promise.all(runs.map((run) => run.outcome));
    // The other run takes the new store, or goes without one: never a second deletion.
    expect(outcomes.reduce((total, { discards: count }) => total + count, 0)).toBe(1);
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
