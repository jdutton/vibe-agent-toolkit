/**
 * The row-set entry contract over the SQLite store, for every entry the store holds tables of: the
 * stage reads and writes the store itself, and a table is answered from a run database the copy
 * filled. The same cases run over the store double in `resources`, with a defect planted for each.
 */

import { mkdtempSync, rmSync } from 'node:fs';

import { storedRelationSpecs, type FactStore } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ROW_SET_INSTANCES } from '../../../resources/src/projection/row-set-instances.js';
import { ROW_SET_ENTRY_CONTRACT, type EntrySubject } from '../../../resources/test/helpers/row-set-entry-contract.js';
import { entrySubjectOf } from '../../../resources/test/helpers/row-set-entry-subject.js';
import { hydrateRunDatabase, type RelationSource } from '../../src/run-database.js';
import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, openSqliteFactStore } from '../../src/store.js';
import { rowSetLedgerBytes, rowSetStoredBytes } from '../fixtures.js';

let directory: string;
let opened: FactStore[];

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-row-set-entry-'));
  opened = [];
});

afterEach(async () => {
  await Promise.all(opened.map((store) => store.close()));
  rmSync(directory, { recursive: true, force: true });
});

/** A fresh SQLite store, and a statement over a run database one table is hydrated in. */
const OVER_SQLITE: Pick<EntrySubject, 'open' | 'answer'> = {
  open: (rowSetTierBudgetBytes) => {
    const at = mkdtempSync(safePath.join(directory, 'store-'));
    const store = openSqliteFactStore({ directory: at, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes });
    opened.push(store);
    return { store, ledgerBytes: () => rowSetLedgerBytes(at), storedBytes: () => rowSetStoredBytes(at) };
  },
  answer: async (key, source) => {
    const table = storedRelationSpecs().find((spec) => spec.kind === 'rowSet' && spec.key === key);
    if (table === undefined) throw new Error(`the store holds no "${key}" table`);
    const database = hydrateRunDatabase({ rootId: 'root-1', relations: new Map([[table.name, source as RelationSource]]) });
    try {
      return database.query(`SELECT * FROM "${table.name}"`);
    } finally {
      await database.close();
    }
  },
};

/** The one case the store cannot stage: its twin is of an instance whose tables it does not hold. The writer contract has it. */
const NOT_HELD = 'is never served a row set that differs in instance alone';

describe.each(ROW_SET_INSTANCES.map((entry) => [entry.instance, entry] as const))('the %s entry over SQLite', (_instance, entry) => {
  it.each(ROW_SET_ENTRY_CONTRACT.filter(({ name }) => name !== NOT_HELD))('$name', async ({ run, mutant }) => {
    await expect(run(entrySubjectOf(entry, ROW_SET_INSTANCES, OVER_SQLITE)), mutant).resolves.toBeUndefined();
  });

  it('leaves out one case of the contract and no more', () => {
    expect(ROW_SET_ENTRY_CONTRACT.filter(({ name }) => name === NOT_HELD)).toHaveLength(1);
  });
});
