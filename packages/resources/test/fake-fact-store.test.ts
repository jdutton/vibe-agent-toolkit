/**
 * The store double keeps the blob, row-set and reduce writer contracts, the ones the SQLite store keeps:
 * a suite driving the driver through {@link FakeFactStore} then proves the rule the shipped writer
 * implements, not a rule of the double's own.
 */

import { describe, expect, it } from 'vitest';

import { rowSetIdText, type RowSetId } from '../src/projection/row-set-id.js';
import { ROW_SET_TABLES } from '../src/projection/row-set-table-registry.js';
import {
  BLOB_WRITER_CONTRACT,
  EXTENT_WRITER_CONTRACT,
  REDUCE_WRITER_CONTRACT,
  ROW_SET_WRITER_CONTRACT,
  contractRowSetId,
  type BlobWriterContractFactory,
  type ExtentWriterContractFactory,
  type ReduceWriterContractFactory,
  type RowSetWriterContractFactory,
} from '../src/testing.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';

/** The double orders by place in its ledger, never by time. */
const noStampsToAge = (): Promise<void> => Promise.resolve();

const openFake: BlobWriterContractFactory = ({ blobTierBudgetBytes }) => {
  const store = new FakeFactStore({ ...WIDE_STORE_BUDGETS, blobTierBudgetBytes });
  return Promise.resolve({
    store,
    evict: (contentKey) => {
      store.forgetBlobFacts(contentKey);
      return Promise.resolve();
    },
    ageStamps: noStampsToAge,
    ledgerBytes: () => Promise.resolve(store.ledgerBytes()),
    storedBytes: () => Promise.resolve(store.storedBytes()),
  });
};

const openFakeForRowSets: RowSetWriterContractFactory = ({ rowSetTierBudgetBytes }) => {
  const store = new FakeFactStore({ ...WIDE_STORE_BUDGETS, rowSetTierBudgetBytes });
  return Promise.resolve({
    store,
    evict: (id) => {
      store.forgetRowSet(id);
      return Promise.resolve();
    },
    ageStamps: noStampsToAge,
    ledgerBytes: () => Promise.resolve(store.rowSetLedgerBytes()),
    storedBytes: () => Promise.resolve(store.rowSetStoredBytes()),
  });
};

const openFakeForReduces: ReduceWriterContractFactory = ({ reduceTierBudgetBytes }) => {
  const store = new FakeFactStore({ ...WIDE_STORE_BUDGETS, reduceTierBudgetBytes });
  return Promise.resolve({
    store,
    evict: (key) => {
      store.forgetReduce(key);
      return Promise.resolve();
    },
    ledgerBytes: () => Promise.resolve(store.reduceLedgerBytes()),
    storedBytes: () => Promise.resolve(store.reduceStoredBytes()),
  });
};

describe('the store double keeps the blob writer contract', () => {
  for (const contractCase of BLOB_WRITER_CONTRACT) {
    it(contractCase.name, async () => {
      await expect(contractCase.run(openFake), contractCase.mutant).resolves.toBeUndefined();
    });
  }

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a budget of %s, as the real store does', (budget) => {
    expect(() => new FakeFactStore({ ...WIDE_STORE_BUDGETS, blobTierBudgetBytes: budget })).toThrow(RangeError);
    expect(() => new FakeFactStore({ ...WIDE_STORE_BUDGETS, rowSetTierBudgetBytes: budget })).toThrow(RangeError);
    expect(() => new FakeFactStore({ ...WIDE_STORE_BUDGETS, reduceTierBudgetBytes: budget })).toThrow(RangeError);
  });
});

const openFakeForExtents: ExtentWriterContractFactory = () => {
  const store = new FakeFactStore(WIDE_STORE_BUDGETS);
  return Promise.resolve({
    store,
    loseRealization: (key) => {
      store.loseRealization(key);
      return Promise.resolve();
    },
  });
};

describe('the store double keeps the extent writer contract', () => {
  for (const contractCase of EXTENT_WRITER_CONTRACT) {
    it(contractCase.name, async () => {
      await expect(contractCase.run(openFakeForExtents), contractCase.mutant).resolves.toBeUndefined();
    });
  }
});

describe('the store double keeps the row-set writer contract', () => {
  for (const contractCase of ROW_SET_WRITER_CONTRACT) {
    it(contractCase.name, async () => {
      await expect(contractCase.run(openFakeForRowSets), contractCase.mutant).resolves.toBeUndefined();
    });
  }
});

it('the store double refuses to copy a row set it does not hold', () => {
  expect(() => new FakeFactStore(WIDE_STORE_BUDGETS).copyRowSets([contractRowSetId('never-filed')], 'dataFiles')).toThrow(/holds no row set/u);
});

it('the store double evicts a row set with no rows once key rows alone pass the budget', async () => {
  const store = new FakeFactStore({ ...WIDE_STORE_BUDGETS, rowSetTierBudgetBytes: 1 }, [{ instance: 'found-nothing', tables: [ROW_SET_TABLES.dataConditions] }]);
  const [older, newer] = ['older', 'newer'].map((seed) => ({ ...contractRowSetId(seed), instance: 'found-nothing' })) as [RowSetId, RowSetId];
  for (const id of [older, newer]) await store.writeRowSets({ sets: [{ id, keepsText: true, rows: { dataConditions: [] } }], coveredAtRead: [], restampsCovered: true });
  expect([...(await store.readRowSets([older, newer], { tables: [] })).keys()]).toEqual([rowSetIdText(newer)]);
});

describe('the store double keeps the reduce writer contract', () => {
  for (const contractCase of REDUCE_WRITER_CONTRACT) {
    it(contractCase.name, async () => {
      await expect(contractCase.run(openFakeForReduces), contractCase.mutant).resolves.toBeUndefined();
    });
  }
});
