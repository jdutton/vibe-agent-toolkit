/**
 * The entry contract over every entry the stage serves: the production list, and one entry supplied
 * by its caller, with tables and digests of its own, that shares the `data` instance's parse. Then
 * each defect a case names, planted: a contract that passes a broken entry proves nothing.
 */

import { describe, expect, it } from 'vitest';

import { ROW_SET_ID_FIELDS, rowSetIdText, type RowSetId } from '../src/projection/row-set-id.js';
import { ROW_SET_INSTANCES, type RowSetInstanceDescriptor } from '../src/projection/row-set-instances.js';
import type { RowSetRead, RowSetRequest, RowSetWrite } from '../src/projection/store.js';

import { FakeFactStore, WIDE_STORE_BUDGETS, type SuppliedInstance } from './fake-fact-store.js';
import { OUTLINE } from './helpers/outline-entry.js';
import { ROW_SET_ENTRY_CONTRACT, type EntryStore, type EntrySubject } from './helpers/row-set-entry-contract.js';
import { entrySubjectOf } from './helpers/row-set-entry-subject.js';

/** Every instance the stage can be handed here: the production list, and the supplied entry. */
const ENTRIES: readonly RowSetInstanceDescriptor[] = [...ROW_SET_INSTANCES, OUTLINE];

/** A double as the contract takes a store. */
function entryStoreOf(store: FakeFactStore): EntryStore {
  return { store, ledgerBytes: () => store.rowSetLedgerBytes(), storedBytes: () => store.rowSetStoredBytes() };
}

/** One entry over the store double. */
function subjectOf(entry: RowSetInstanceDescriptor): EntrySubject {
  return entrySubjectOf(entry, ENTRIES, {
    open: (rowSetTierBudgetBytes, others) => entryStoreOf(new FakeFactStore({ ...WIDE_STORE_BUDGETS, rowSetTierBudgetBytes }, [OUTLINE, ...others])),
    answer: (key, source) => Promise.resolve('rows' in source ? source.rows : (source.stored.store as FakeFactStore).copyRowSets(source.stored.ids, key)),
  });
}

describe.each(ENTRIES.map((entry) => [entry.instance, entry] as const))('the %s entry', (_instance, entry) => {
  for (const contractCase of ROW_SET_ENTRY_CONTRACT) {
    it(contractCase.name, async () => {
      await expect(contractCase.run(subjectOf(entry)), contractCase.mutant).resolves.toBeUndefined();
    });
  }
});

/** A store that matches a row set by every field of its identity but one, on the port's reads or on a copy. */
class ForgetfulStore extends FakeFactStore {
  readonly #held: RowSetId[] = [];

  constructor(private readonly on: 'read' | 'copy', private readonly ignored: (typeof ROW_SET_ID_FIELDS)[number], supplied: readonly SuppliedInstance[]) {
    super(WIDE_STORE_BUDGETS, supplied);
  }

  /** Every held row set it takes for the one asked for, the first filed first. */
  #takenFor(id: RowSetId): readonly RowSetId[] {
    return this.#held.filter((held) => ROW_SET_ID_FIELDS.every((field) => field === this.ignored || held[field] === id[field]));
  }

  override writeRowSets(write: RowSetWrite): Promise<number> {
    this.#held.push(...write.sets.map(({ id }) => id));
    return super.writeRowSets(write);
  }

  override async readRowSets<Table extends string>(ids: readonly RowSetId[], request: RowSetRequest<Table>): Promise<RowSetRead<Table>> {
    if (this.on !== 'read') return super.readRowSets(ids, request);
    const matched = ids.map((id) => [id, this.#takenFor(id)[0] ?? id] as const);
    const read = await super.readRowSets(matched.map(([, held]) => held), request);
    return new Map(matched.flatMap(([id, held]) => {
      const rows = read.get(rowSetIdText(held));
      return rows === undefined ? [] : [[rowSetIdText(id), rows] as const];
    }));
  }

  override copyRowSets(ids: readonly RowSetId[], table: string): readonly object[] {
    return super.copyRowSets(this.on === 'copy' ? ids.flatMap((id) => this.#takenFor(id)) : ids, table);
  }
}

/** The defects each case of the contract names, planted in an otherwise sound entry, and the failure each gives. */
const PLANTED: readonly { readonly case: string; readonly planted: (sound: EntrySubject) => EntrySubject; readonly failure: string }[] = [
  ...ROW_SET_ID_FIELDS.flatMap((field) => ([
    ['read', `a row set of another ${field} was served`],
    ['copy', `a copy answered a row set of another ${field}`],
  ] as const).map(([on, failure]) => ({
    case: `is never served a row set that differs in ${field} alone`,
    planted: (sound: EntrySubject): EntrySubject => ({ ...sound, open: (_budget, others) => entryStoreOf(new ForgetfulStore(on, field, [OUTLINE, ...others])) }),
    failure,
  }))),
  {
    case: 'is served from the store by a second run, which reads, extracts and writes nothing of it',
    planted: (sound) => ({
      ...sound,
      stage: (files, store) => sound.stage(files, store === undefined ? undefined : sound.open(WIDE_STORE_BUDGETS.rowSetTierBudgetBytes, []).store),
    }),
    failure: 'a held row set was extracted again',
  },
  {
    case: 'is evicted, rows and ledger row together, once a later run\'s row sets fill the tier',
    planted: (sound) => ({ ...sound, open: (_budget, others) => sound.open(WIDE_STORE_BUDGETS.rowSetTierBudgetBytes, others) }),
    failure: 'the tier kept a row set past its budget',
  },
  {
    case: 'has one state for each file routed to it, a file with no rows included',
    planted: (sound) => ({
      ...sound,
      stage: async (files, store) => {
        const run = await sound.stage(files, store);
        return { ...run, routes: run.routes.filter(({ state }) => state === 'facts') };
      },
    }),
    failure: 'a routed file has other than its one state',
  },
  {
    case: 'gets one finding for each file with no rows, at its path, and answers from the rest',
    planted: (sound) => ({
      ...sound,
      stage: async (files, store) => {
        const run = await sound.stage(files, store);
        return { ...run, result: { ...run.result, defects: run.result.defects.slice(1) } };
      },
    }),
    failure: 'a file with no rows has other than its one finding',
  },
];

describe('the entry contract fails an entry with the defect a case names', () => {
  it('plants at least one for every case', () => {
    expect([...new Set(PLANTED.map((defect) => defect.case))]).toStrictEqual(ROW_SET_ENTRY_CONTRACT.map(({ name }) => name));
  });

  describe.each(ENTRIES.map((entry) => [entry.instance, entry] as const))('in the %s entry', (_instance, entry) => {
    it.each(PLANTED)('$case: $failure', async ({ case: name, planted, failure }) => {
      const contractCase = ROW_SET_ENTRY_CONTRACT.find((candidate) => candidate.name === name);
      await expect(contractCase?.run(planted(subjectOf(entry)))).rejects.toThrow(failure);
    });
  });
});
