/**
 * What the backend offers a caller that outlives its store: a warm open that no writer can hold up,
 * a stored row that does not decode told apart from a defect, and a damaged file discarded only by a
 * run that holds it alone. Every other connection here is in this process, so nothing waits: SQLite
 * keeps two connections of one process apart as it keeps two processes.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { ALL_EXTENT_REQUEST, type ExtentKey, type FactStore } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  closeLostStore,
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  isStoreUnopenableError,
  openSqliteFactStore,
  replaceDamagedStore,
  type SqliteStoreOptions,
  storeFaultOf,
} from '../../src/index.js';
import { sampleExtentRows } from '../fixtures.js';

const suite = setupSyncTempDirSuite('store-lost');
beforeAll(suite.beforeAll);
afterAll(suite.afterAll);
beforeEach(suite.beforeEach);

const KEY: ExtentKey = { rootId: 'root-1', treeHash: 'tree-aaa' };

/** What a lock costs each test: nothing, since no connection here waits for one. */
function options(): SqliteStoreOptions {
  return {
    directory: suite.getTempDir(),
    busyTimeoutMs: 0,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  };
}

function databaseFile(): string {
  return safePath.join(suite.getTempDir(), 'projection.db');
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

const others: DatabaseSync[] = [];
afterEach(() => {
  for (const other of others.splice(0)) other.close();
});

/** Another run's connection to the store, reading it. */
function otherConnection(): DatabaseSync {
  const other = new DatabaseSync(databaseFile());
  others.push(other);
  other.prepare('SELECT count(*) FROM sqlite_schema').get();
  return other;
}

/** Overwrite all but the store's first page with zeros. */
function zeroAfterFirstPage(): void {
  const bytes = readFileSync(databaseFile());
  bytes.fill(0, 4096, bytes.length);
  writeFileSync(databaseFile(), bytes);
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

describe('a warm open', () => {
  it('takes no write lock: it opens and reads while another connection holds it', async () => {
    await primed();
    otherConnection().exec('BEGIN IMMEDIATE');

    const store = openSqliteFactStore(options());
    try {
      expect(await resourcesHeld(store)).toBe(1);
    } finally {
      await store.close();
    }
  });
});

describe('a stored row that does not decode', () => {
  it('fails its read as the store\'s damage, naming the parse error', async () => {
    await primed();
    const writer = otherConnection();
    const [table] = writer.prepare("SELECT name FROM pragma_table_list WHERE name = 'zone_provenance'").all() as { name: string }[];
    expect(Number(writer.prepare(`UPDATE ${String(table?.name)} SET parameterSet = 'not json'`).run().changes)).toBeGreaterThan(0);

    const store = openSqliteFactStore(options());
    const failure = await thrownBy(() => store.readExtent(KEY, ALL_EXTENT_REQUEST));
    expect(storeFaultOf(failure)).toBe('damaged');
    expect(String(failure)).toContain('not valid JSON');
    await store.close();
  });
});

describe('replacing a store that would not open', () => {
  it('starts an empty one in place of a damaged file', async () => {
    writeFileSync(databaseFile(), Buffer.alloc(4096, 0x5a));
    writeFileSync(`${databaseFile()}-wal`, 'stale');
    writeFileSync(`${databaseFile()}-shm`, 'stale');
    expect(isStoreUnopenableError(await thrownBy(() => openSqliteFactStore(options())))).toBe(true);

    const { store, discarded } = replaceDamagedStore(options());
    expect(discarded).toBe(true);
    expect(await resourcesHeld(store)).toBe(0);
    await store.close();
  });

  it('uses the store another run has already put there, deleting nothing', async () => {
    writeFileSync(databaseFile(), Buffer.alloc(4096, 0x5a));
    await thrownBy(() => openSqliteFactStore(options()));
    // Between this run's failed open and its discard, another run replaced the file and filled it.
    await replaceDamagedStore(options()).store.close();
    await primed();

    const { store, discarded } = replaceDamagedStore(options());
    expect(discarded).toBe(false);
    expect(await resourcesHeld(store)).toBe(1);
    await store.close();
  });

  it('waits its turn: a run between its open and its first read keeps every other run from deleting', async () => {
    writeFileSync(databaseFile(), Buffer.alloc(4096, 0x5a));
    const opening = new DatabaseSync(`${databaseFile()}.lock`);
    others.push(opening);
    opening.exec('BEGIN');
    opening.prepare('SELECT count(*) FROM sqlite_schema').get();

    expect(storeFaultOf(await thrownBy(() => replaceDamagedStore(options())))).toBe('moment');
    expect(readFileSync(databaseFile())).toHaveLength(4096);
  });
});

describe('closing a store the run lost', () => {
  /** A SQLite refusal as `node:sqlite` raises one. */
  const sqliteError = (errcode: number): Error => Object.assign(new Error(`sqlite ${String(errcode)}`), { code: 'ERR_SQLITE_ERROR', errcode });

  it('discards a file its read found damaged, and the next run starts an empty one', async () => {
    await primed();
    const store = openSqliteFactStore(options());
    zeroAfterFirstPage();
    const failure = await thrownBy(() => store.readExtent(KEY, ALL_EXTENT_REQUEST));
    expect(storeFaultOf(failure)).toBe('damaged');

    expect(await closeLostStore(store, failure)).toBe(true);
    expect([databaseFile(), `${databaseFile()}-wal`, `${databaseFile()}-shm`].filter((file) => existsSync(file))).toEqual([]);
    const next = openSqliteFactStore(options());
    expect(await resourcesHeld(next)).toBe(0);
    await next.close();
  });

  it('leaves the file while another run has it open', async () => {
    await primed();
    const store = openSqliteFactStore(options());
    otherConnection();

    expect(await closeLostStore(store, sqliteError(11))).toBe(false);
    expect(existsSync(databaseFile())).toBe(true);
  });

  it('leaves the file while another run is between its open and its first read', async () => {
    await primed();
    const store = openSqliteFactStore(options());
    const opening = new DatabaseSync(`${databaseFile()}.lock`);
    others.push(opening);
    opening.exec('BEGIN');
    opening.prepare('SELECT count(*) FROM sqlite_schema').get();

    expect(await closeLostStore(store, sqliteError(11))).toBe(false);
    expect(existsSync(databaseFile())).toBe(true);
  });

  it.each([5, 8, 10, 13, 14])('leaves the file after a failure of the moment (code %i)', async (errcode) => {
    await primed();
    const store = openSqliteFactStore(options());

    expect(await closeLostStore(store, sqliteError(errcode))).toBe(false);
    expect(existsSync(databaseFile())).toBe(true);
  });

  it('after a failure either a defect or damage raises, asks SQLite whether the file is sound', async () => {
    await primed();
    expect(await closeLostStore(openSqliteFactStore(options()), sqliteError(1555)), 'a sound file is kept').toBe(false);

    const store = openSqliteFactStore(options());
    zeroAfterFirstPage();
    expect(await closeLostStore(store, sqliteError(1555)), 'a damaged one is discarded').toBe(true);
  });

  it('never touches a file put at the path since it opened its own', async () => {
    await primed();
    const store = openSqliteFactStore(options());
    // What a person clearing the cache by hand leaves a running command with.
    const aside = `${databaseFile()}.moved`;
    renameSync(databaseFile(), aside);
    for (const companion of ['-wal', '-shm']) if (existsSync(`${databaseFile()}${companion}`)) renameSync(`${databaseFile()}${companion}`, `${aside}${companion}`);
    await primed();

    expect(await closeLostStore(store, sqliteError(11))).toBe(false);
    const fresh = openSqliteFactStore(options());
    expect(await resourcesHeld(fresh)).toBe(1);
    await fresh.close();
  });
});
