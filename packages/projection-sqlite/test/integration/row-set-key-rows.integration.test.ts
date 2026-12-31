/**
 * What the row-set ledger costs, read from the store file: an instance's digests are held once, not
 * once a file; a key row is in the budget, so row sets with no rows are evicted too; an instance
 * leaves the store with its last row set; and the ledger is sorted only when it is over the budget.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';

import { type RowSetId, rowSetIdText, type WholeRowSet, storedRowSetSpecs } from '@vibe-agent-toolkit/resources';
import { budgetLeaving, contractRowSet, contractRowSetId, contractTsRowSet, contractTsRowSetId, uncoveredRowSetWrite } from '@vibe-agent-toolkit/resources/testing';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, evictRowSetForTest, openSqliteFactStore } from '../../src/store.js';
import { bytesByMember, rowSetLedgerBytes, storedRowSetRows } from '../fixtures.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-row-set-key-rows-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** The parts a custom instance fills, each a text found nowhere else in the store. */
const CUSTOM = {
  parametersDigest: 'parameters-of-one', codeDigest: 'code-of-one', tablesDigest: 'tables-of-one',
  runtimeDigest: 'runtime-of-one', mapsBelowDigest: 'maps-below-one',
};

/** Row sets of `count` files under one instance's parts. */
function filesOf(count: number, parts: Partial<RowSetId> = {}): WholeRowSet[] {
  return Array.from({ length: count }, (_, index) => {
    const id = contractRowSetId(`file-${String(index)}`);
    return { ...contractRowSet(id), id: { ...id, ...parts } };
  });
}

/** Run `use` on a store under this case's directory, and close it. */
async function onStore(rowSetTierBudgetBytes: number, use: (store: ReturnType<typeof openSqliteFactStore>) => unknown): Promise<void> {
  const store = openSqliteFactStore({ directory, rowSetTierBudgetBytes, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  try {
    await use(store);
  } finally {
    await store.close();
  }
}

/** Run `use` on a second connection to the store file. */
function onFile<T>(use: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(safePath.join(directory, 'projection.db'));
  try {
    return use(database);
  } finally {
    database.close();
  }
}

/** How many rows of the whole store file hold a text in any column. */
function rowsHolding(text: string): number {
  return onFile((database) => {
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => String(name));
    return tables.flatMap((name) => database.prepare(`SELECT * FROM "${name}"`).all()).filter((row) => Object.values(row).some((value) => String(value).includes(text))).length;
  });
}

/** The one column a query over the store file answers. */
function column(sql: string): unknown[] {
  return onFile((database) => database.prepare(sql).all().flatMap((row) => Object.values(row)));
}

const FILES = 5;

describe('the row-set ledger', () => {
  it.each(Object.entries(CUSTOM))('holds an instance\'s %s once, however many files it read', async (_part, digest) => {
    await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, (store) => store.writeRowSets(uncoveredRowSetWrite(...filesOf(FILES, CUSTOM))));
    expect(Object.keys(rowSetLedgerBytes(directory))).toHaveLength(FILES);
    expect(rowsHolding(digest)).toBe(1);
  });

  it('forgets an instance with its last row set, and not before', async () => {
    const [first, second] = filesOf(2, CUSTOM) as [WholeRowSet, WholeRowSet];
    await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, async (store) => {
      await store.writeRowSets(uncoveredRowSetWrite(first, second, ...filesOf(1)));
      evictRowSetForTest(store, first.id);
      expect(rowsHolding(CUSTOM.codeDigest)).toBe(1);
      evictRowSetForTest(store, second.id);
      expect(rowsHolding(CUSTOM.codeDigest)).toBe(0);
    });
    expect(Object.keys(rowSetLedgerBytes(directory))).toHaveLength(1);
  });

  it('forgets every instance one eviction leaves with no row set', async () => {
    const versions = ['c1', 'c2', 'c3'].flatMap((codeDigest) => filesOf(1, { codeDigest }));
    await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, (store) => store.writeRowSets(uncoveredRowSetWrite(...versions)));
    await onStore(1, (store) => store.writeRowSets(uncoveredRowSetWrite(...filesOf(1, { codeDigest: 'c4' }))));
    expect(column('SELECT "codeDigest" FROM "row_set_instances"')).toStrictEqual(['c4']);
  });

  it('evicts a row set whose instance row is gone, with its rows in every table', async () => {
    await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, (store) => store.writeRowSets(uncoveredRowSetWrite(...filesOf(1), contractTsRowSet(contractTsRowSetId('damaged')))));
    onFile((database) => { database.exec('DELETE FROM "row_set_instances"'); });
    await onStore(1, (store) => store.writeRowSets(uncoveredRowSetWrite(contractRowSet(contractRowSetId('last')))));
    expect(column('SELECT COUNT(*) FROM "row_set_keys"')).toStrictEqual([1]);
    const owners = new Set(storedRowSetSpecs().flatMap(({ name }) => column(`SELECT "rowSetId" FROM "${name}"`)));
    expect([...owners]).toStrictEqual(column('SELECT "rowSetId" FROM "row_set_keys"'));
  });

  it.each([['within', DEFAULT_ROW_SET_TIER_BUDGET_BYTES, 0], ['over', 1, 1]] as const)('is sorted for the eviction only when it is over the budget: %s', async (_which, budget, sorts) => {
    const asked = vi.spyOn(StatementSync.prototype, 'all');
    try {
      await onStore(budget, async (store) => {
        await store.writeRowSets(uncoveredRowSetWrite(...filesOf(1)));
        expect(asked.mock.contexts.filter((statement) => (statement as StatementSync).sourceSQL.includes(' OVER ('))).toHaveLength(sorts);
      });
    } finally {
      asked.mockRestore();
    }
  });

  it.each([['at', 0, FILES], ['one byte over', 1, FILES - 1]] as const)('keeps every row set it can %s the budget', async (_which, over, kept) => {
    const files = filesOf(FILES);
    await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, (store) => store.writeRowSets(uncoveredRowSetWrite(...files.slice(1))));
    // The files' row sets are all one size, so the last one written adds the mean of the others.
    const [size] = column('SELECT AVG("bytes") FROM "row_set_keys"') as [number];
    await onStore(FILES * size - over, (store) => store.writeRowSets(uncoveredRowSetWrite(...files.slice(0, 1))));
    expect(Object.keys(rowSetLedgerBytes(directory))).toHaveLength(kept);
  });

  it('is evicted past the budget by its key rows alone', async () => {
    await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, (store) => store.writeRowSets(uncoveredRowSetWrite(...filesOf(FILES, CUSTOM))));
    // Leave of each row set what one with no rows has: its key row, and the bytes recorded for it.
    const [ofRows] = Object.values(bytesByMember(directory, (database) => storedRowSetSpecs().flatMap((spec) => storedRowSetRows(database, spec))));
    onFile((database) => {
      for (const { name } of storedRowSetSpecs()) database.exec(`DELETE FROM "${name}"`);
      database.prepare('UPDATE "row_set_keys" SET "bytes" = "bytes" - ?').run(ofRows ?? 0);
    });
    const [ofKeyRow = 0] = Object.values(rowSetLedgerBytes(directory));

    // An eviction leaves room for the row set the write holds, and for two key rows.
    const last = contractRowSet(contractRowSetId('last'));
    await onStore(budgetLeaving((ofRows ?? 0) + 3 * ofKeyRow), (store) => store.writeRowSets(uncoveredRowSetWrite(last)));
    const left = Object.keys(rowSetLedgerBytes(directory));
    expect(left).toContain(rowSetIdText(last.id));
    expect(left).toHaveLength(3);
  });
});
