/**
 * A path SQLite cannot open is not called damaged (`store-lost.integration.test.ts` holds what is);
 * a store that closes leaves one complete database file behind, since a cache directory CI saves
 * (`VAT_CACHE_DIR`) must not depend on a `-wal` file that a partial save could leave out; and whether
 * a store is in use.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { ALL_EXTENT_REQUEST, type ExtentKey, type FactStore } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  isStoreInUse,
  openSqliteFactStore,
  storeFaultOf,
} from '../../src/index.js';
import { sampleExtentRows } from '../fixtures.js';

const KEY: ExtentKey = { rootId: 'root-1', treeHash: 'tree-aaa' };

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-projection-damage-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** The store's database file under the test directory. */
function databaseFile(dir: string = directory): string {
  return safePath.join(dir, 'projection.db');
}

/** Open the store in `dir`. */
function openStore(dir: string = directory): FactStore {
  return openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, directory: dir, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
}

/** Write a real store holding one extent, and close it. */
async function writeRealStore(dir: string = directory): Promise<void> {
  const store = openStore(dir);
  await store.writeExtent(KEY, sampleExtentRows(KEY.rootId));
  await store.close();
}

it('never calls a store it could not open at all (SQLITE_CANTOPEN) damaged: that is the machine, not the file', () => {
  // A directory where the database file should be: deleting files will not fix it.
  mkdirSyncReal(databaseFile());
  let error: unknown;
  try {
    openStore();
  } catch (thrown) {
    error = thrown;
  }
  expect(storeFaultOf(error, databaseFile())).toBe('moment');
  expect(new Set(readdirSync(directory))).toEqual(new Set(['projection.db', 'projection.db.lock']));
});

describe('close leaves one complete database file', () => {
  it('checkpoints the WAL into projection.db even while another connection is open', async () => {
    // Without a checkpoint, a second open connection keeps SQLite from folding
    // the WAL back on close, and the committed rows live only in `-wal`.
    const bystander = new DatabaseSync(databaseFile(directory), { open: false });
    const store = openStore();
    bystander.open();
    // A finished read: the connection now has the WAL index mapped, holding no
    // transaction — an idle second `vat` process, not a reader mid-snapshot.
    bystander.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get();
    try {
      await store.writeExtent(KEY, sampleExtentRows(KEY.rootId));
      await store.close();

      const copy = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-projection-copy-'));
      try {
        // Only the database file: what a save that missed `-wal` would carry.
        writeFileSync(databaseFile(copy), readFileSync(databaseFile()));
        const reopened = openStore(copy);
        try {
          expect((await reopened.readExtent(KEY, ALL_EXTENT_REQUEST))?.resources).toHaveLength(1);
        } finally {
          await reopened.close();
        }
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    } finally {
      bystander.close();
    }
  });

  it('closes without failing while a reader holds a snapshot, and the store stays consistent', async () => {
    await writeRealStore();
    const store = openStore();
    await store.writeExtent({ ...KEY, treeHash: 'tree-bbb' }, sampleExtentRows(KEY.rootId));

    const reader = new DatabaseSync(databaseFile());
    try {
      reader.exec('BEGIN');
      // A read inside the transaction pins the reader to its snapshot, so a
      // TRUNCATE checkpoint cannot complete while it is held.
      reader.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get();
      await expect(store.close()).resolves.toBeUndefined();
      reader.exec('COMMIT');
    } finally {
      reader.close();
    }

    const check = new DatabaseSync(databaseFile());
    try {
      expect(check.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      check.close();
    }
    const reopened = openStore();
    try {
      expect((await reopened.readExtent({ ...KEY, treeHash: 'tree-bbb' }, ALL_EXTENT_REQUEST))?.resources).toHaveLength(1);
    } finally {
      await reopened.close();
    }
  });
});

describe('whether another connection has a store open', () => {
  it('says so while an open store holds it, and not once it is closed', async () => {
    const store = openStore();
    await store.writeExtent(KEY, sampleExtentRows(KEY.rootId));
    expect(isStoreInUse(directory)).toBe(true);
    await store.close();
    expect(isStoreInUse(directory)).toBe(false);
  });

  it('is not in use when absent, and asking never creates a file', () => {
    expect(isStoreInUse(directory)).toBe(false);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('asks only the lock: a run holding it has the store in use, whatever state the file is in', () => {
    writeFileSync(databaseFile(), Buffer.alloc(4096, 0x5a));
    const run = new DatabaseSync(`${databaseFile()}.lock`);
    try {
      run.exec('BEGIN');
      run.prepare('SELECT count(*) FROM sqlite_schema').get();
      expect(isStoreInUse(directory)).toBe(true);
    } finally {
      run.close();
    }
    expect(isStoreInUse(directory)).toBe(false);
  });

  // A release that kept no lock file.
  it('asks the database itself when no lock file is beside it: in use unless clearly free', () => {
    const run = new DatabaseSync(databaseFile());
    try {
      run.exec('PRAGMA journal_mode = WAL; CREATE TABLE kept (n)');
      expect(isStoreInUse(directory)).toBe(true);
    } finally {
      run.close();
    }
    expect(isStoreInUse(directory)).toBe(false);
    writeFileSync(databaseFile(), Buffer.alloc(4096, 0x5a));
    expect(isStoreInUse(directory), 'a file SQLite cannot read says nothing of who holds it').toBe(true);
    expect(readdirSync(directory)).toEqual(['projection.db']);
  });

  it('counts as in use when its lock file says nothing', async () => {
    await writeRealStore();
    writeFileSync(`${databaseFile()}.lock`, Buffer.alloc(4096, 0x5a));
    expect(isStoreInUse(directory)).toBe(true);
  });
});
