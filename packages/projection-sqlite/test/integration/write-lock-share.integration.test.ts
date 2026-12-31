/**
 * How much one write transaction of the store does, counted: another run waits for the write lock a few seconds and
 * then does without the store, so nothing that grows with the store may be done in one transaction.
 *
 * Reds, each seen: the eviction in the write's own transaction, what it reads of the whole ledger included (the first
 * two cases); all the row sets or all the re-stamps of a write in one (the last case); a victim deleted whatever its
 * stamp (the case of another run).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';

import { type RowSetId, rowSetIdText, type WholeRowSet } from '@vibe-agent-toolkit/resources';
import { contractRowSet, contractRowSetId, uncoveredRowSetWrite } from '@vibe-agent-toolkit/resources/testing';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_ROW_SET_TIER_BUDGET_BYTES } from '../../src/store.js';
import { onRowSetStore, onStoreFile, rowSetLedgerBytes, rowSetStoredBytes } from '../fixtures.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-write-lock-share-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const onStore = (budgetBytes: number, use: Parameters<typeof onRowSetStore>[2]): Promise<void> => onRowSetStore(directory, budgetBytes, use);
const onFile = <T>(use: (database: DatabaseSync) => T): T => onStoreFile(directory, use);

/** One statement as it ran: its SQL and what it was given. */
interface Ran {
  readonly sql: string;
  readonly given: readonly unknown[];
}

/** What ran inside each write transaction from now on, one list a transaction. */
function writeTransactions(): Ran[][] {
  const transactions: Ran[][] = [];
  let open: Ran[] | undefined;
  const exec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function watched(this: DatabaseSync, sql: string) {
    if (sql === 'BEGIN IMMEDIATE') {
      open = [];
      transactions.push(open);
    }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') open = undefined;
    exec.call(this, sql);
  });
  for (const method of ['all', 'get', 'run'] as const) {
    const original = StatementSync.prototype[method] as (this: StatementSync, ...given: unknown[]) => never;
    vi.spyOn(StatementSync.prototype, method).mockImplementation(function watched(this: StatementSync, ...given: unknown[]) {
      open?.push({ sql: this.sourceSQL, given });
      return original.apply(this, given);
    } as never);
  }
  return transactions;
}

const FORGETS_ROW_SET = 'DELETE FROM "row_set_keys"';
const forgottenIn = (transaction: readonly Ran[]): number => transaction.filter(({ sql }) => sql.startsWith(FORGETS_ROW_SET)).length;

const OLD = 10;
const oldSets = (): WholeRowSet[] => Array.from({ length: OLD }, (_, at) => contractRowSet(contractRowSetId(`old-${String(at)}`)));
const last = contractRowSet(contractRowSetId('last'));

/** Fill the store with {@link OLD} row sets the ledger gives 2 MB each, so an eviction's transaction ends with the third. */
async function fillWithLarge(): Promise<void> {
  await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, async (store) => { await store.writeRowSets(uncoveredRowSetWrite(...oldSets())); });
  onFile((database) => { database.exec('UPDATE "row_set_keys" SET "bytes" = 2000000'); });
}

describe('one write transaction', () => {
  it('evicts a few megabytes of row sets, however many go', async () => {
    await fillWithLarge();
    await onStore(1, async (store) => {
      const transactions = writeTransactions();
      expect(await store.writeRowSets(uncoveredRowSetWrite(last))).toBe(OLD);
      expect(transactions.map(forgottenIn)).toStrictEqual([0, 3, 3, 3, 1]);
    });
    expect(Object.keys(rowSetLedgerBytes(directory))).toStrictEqual([rowSetIdText(last.id)]);
    expect(rowSetStoredBytes(directory)).toStrictEqual(rowSetLedgerBytes(directory));
  });

  it('never sums or sorts a ledger', async () => {
    await fillWithLarge();
    await onStore(1, async (store) => {
      const transactions = writeTransactions();
      await store.writeRowSets(uncoveredRowSetWrite(last));
      expect(transactions.flat().map(({ sql }) => sql).filter((sql) => sql.includes('SUM('))).toStrictEqual([]);
    });
  });

  it('leaves a sound store when the run dies between two of an eviction, and the next write goes on', async () => {
    await fillWithLarge();
    await onStore(1, async (store) => {
      const transactions = writeTransactions();
      const exec = vi.mocked(DatabaseSync.prototype.exec).getMockImplementation() as (this: DatabaseSync, sql: string) => void;
      vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function dying(this: DatabaseSync, sql: string) {
        if (sql === 'BEGIN IMMEDIATE' && transactions.length === 2) throw new Error('died');
        exec.call(this, sql);
      });
      await expect(store.writeRowSets(uncoveredRowSetWrite(last))).rejects.toThrow('died');
      vi.restoreAllMocks();
      const left = Object.keys(rowSetLedgerBytes(directory));
      expect(left).toHaveLength(1 + OLD - 3);
      expect(left).toContain(rowSetIdText(last.id));
      expect(new Set(Object.keys(rowSetStoredBytes(directory)))).toStrictEqual(new Set(left));
      expect(await store.writeRowSets(uncoveredRowSetWrite(last))).toBe(OLD - 3);
    });
  });

  it('keeps a member another run used after the eviction chose it', async () => {
    await fillWithLarge();
    await onStore(1, async (store) => {
      const all = StatementSync.prototype.all as (this: StatementSync, ...given: unknown[]) => never;
      vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function chosen(this: StatementSync, ...given: unknown[]) {
        const rows = all.apply(this, given);
        if (this.sourceSQL.includes(' OVER (')) onFile((database) => { database.exec('UPDATE "row_set_keys" SET "writtenAt" = \'9999\' WHERE "rowSetId" = 4'); });
        return rows;
      } as never);
      expect(await store.writeRowSets(uncoveredRowSetWrite(last))).toBe(OLD - 1);
    });
    expect(Object.keys(rowSetLedgerBytes(directory))).toHaveLength(2);
  });

  it('files and re-stamps a bounded number of row sets, however many the run names', async () => {
    const [sets, restamps] = [10_000, 50_000];
    const idOf = (name: string): RowSetId => ({ contentKey: contractRowSetId(name).contentKey, variant: 'raw', instance: 'map', parametersDigest: 'p', codeDigest: 'c', tablesDigest: 't', runtimeDigest: 'r', mapsBelowDigest: '' });
    const foundNothing = Array.from({ length: sets + 1 }, (_, at): WholeRowSet => ({ id: idOf(`filed ${String(at)}`), keepsText: false, rows: { mapFailures: [], mapRows: [] } }));
    // None of these is in the ledger: what is counted is what each transaction asks it to stamp.
    const covered = Array.from({ length: restamps + 1 }, (_, at) => idOf(`covered ${String(at)}`));
    await onStore(DEFAULT_ROW_SET_TIER_BUDGET_BYTES, async (store) => {
      const transactions = writeTransactions();
      await store.writeRowSets({ sets: foundNothing, coveredAtRead: covered, restampsCovered: true });
      const filed = transactions.map((ran) => ran.filter(({ sql }) => sql.startsWith('INSERT INTO "row_set_keys"')).length);
      const stamped = transactions.map((ran) => ran.filter(({ sql }) => sql.startsWith('UPDATE "row_set_keys"'))
        .reduce((total, { given: [bound] }) => total + (JSON.parse((bound as { members: string }).members) as unknown[]).length, 0));
      expect({ filed, stamped }).toStrictEqual({ filed: [sets, 1, 0, 0], stamped: [0, 0, restamps, 1] });
    });
    expect(Object.keys(rowSetLedgerBytes(directory))).toHaveLength(sets + 1);
  });
});
