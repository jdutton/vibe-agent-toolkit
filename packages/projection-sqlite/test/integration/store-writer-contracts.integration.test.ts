/**
 * The SQLite store under the shared writer contracts, blob, extent and row set: each case opens stores of its own, in
 * real files, and evicts, ages and measures them through the file. The same cases run over the store double in
 * `resources`. Integration tier: a case opens up to five stores, and does nothing but write and read their files.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import type { FactStore } from '@vibe-agent-toolkit/resources';
import {
  BLOB_WRITER_CONTRACT,
  EXTENT_WRITER_CONTRACT,
  ROW_SET_WRITER_CONTRACT,
  contractRowSetId,
  type BlobWriterContractFactory,
  type ExtentWriterContractFactory,
  type RowSetWriterContractFactory,
} from '@vibe-agent-toolkit/resources/testing';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  evictBlobForTest,
  evictRowSetForTest,
  openSqliteFactStore,
} from '../../src/store.js';
import { ageStampsOf, blobLedgerBytes, blobStoredBytes, contentKey, emptyStoreDirectories, itKeepsContract, rowSetLedgerBytes, rowSetStoredBytes } from '../fixtures.js';

const emptyStoreDirectory = emptyStoreDirectories();
let root: string;

beforeAll(() => {
  root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-store-contracts-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * The SQLite store under the shared writer contract: a fresh store in a new
 * directory, evicted through {@link evictBlobForTest}, its
 * ledger and stored rows read from the file.
 */
const openForContract: BlobWriterContractFactory = ({ blobTierBudgetBytes }) => {
  // A fresh directory per open: a case opens a probe store before its own.
  const at = emptyStoreDirectory(safePath.join(root, 'contract-'));
  const opened = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, directory: at, blobTierBudgetBytes, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
  return Promise.resolve({
    store: opened,
    evict: (key) => {
      evictBlobForTest(opened, key);
      return Promise.resolve();
    },
    ageStamps: () => {
      ageStampsOf(at, 'blob_keys');
      return Promise.resolve();
    },
    ledgerBytes: () => Promise.resolve(blobLedgerBytes(at)),
    storedBytes: () => Promise.resolve(blobStoredBytes(at)),
  });
};

describe('the blob writer contract', () => {
  itKeepsContract(BLOB_WRITER_CONTRACT, openForContract);

  it('refuses to evict from a store that is not a SQLite fact store', () => {
    expect(() => evictBlobForTest({} as FactStore, contentKey('foreign'))).toThrow(TypeError);
  });
});

/**
 * The SQLite store under the shared row-set writer contract: a fresh store in a new directory,
 * evicted through {@link evictRowSetForTest}, its ledger and stored rows read
 * from the file.
 */
const openForRowSetContract: RowSetWriterContractFactory = ({ rowSetTierBudgetBytes }) => {
  const at = emptyStoreDirectory(safePath.join(root, 'row-set-contract-'));
  const opened = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, directory: at, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes });
  return Promise.resolve({
    store: opened,
    evict: (id) => {
      evictRowSetForTest(opened, id);
      return Promise.resolve();
    },
    ageStamps: () => {
      ageStampsOf(at, 'row_set_keys');
      return Promise.resolve();
    },
    ledgerBytes: () => Promise.resolve(rowSetLedgerBytes(at)),
    storedBytes: () => Promise.resolve(rowSetStoredBytes(at)),
  });
};

/** The SQLite store under the shared extent contract: a row is lost from the file, by another connection. */
const openForExtentContract: ExtentWriterContractFactory = () => {
  const at = emptyStoreDirectory(safePath.join(root, 'extent-contract-'));
  const opened = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, directory: at, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
  return Promise.resolve({
    store: opened,
    loseRealization: ({ rootId, treeHash }) => {
      const database = new DatabaseSync(safePath.join(at, 'projection.db'));
      try {
        const lost = database.prepare(
          'DELETE FROM "resource_realizations" WHERE ("groupId", "groupOrdinal") IN (SELECT r."groupId", r."groupOrdinal" FROM "resource_realizations" AS r'
          + ' JOIN "extent_tree_groups" AS l ON l."groupId" = r."groupId" WHERE l."storeRootId" = ? AND l."storeTreeHash" = ? LIMIT 1)',
        ).run(rootId, treeHash);
        expect(lost.changes).toBe(1);
      } finally {
        database.close();
      }
      return Promise.resolve();
    },
  });
};

describe('the extent writer contract', () => {
  itKeepsContract(EXTENT_WRITER_CONTRACT, openForExtentContract);
});

describe('the row-set writer contract', () => {
  itKeepsContract(ROW_SET_WRITER_CONTRACT, openForRowSetContract);

  it('refuses to evict from a store that is not a SQLite fact store', () => {
    expect(() => evictRowSetForTest({} as FactStore, contractRowSetId('foreign'))).toThrow(TypeError);
  });
});
