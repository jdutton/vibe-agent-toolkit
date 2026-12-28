/**
 * The entry contract over every entry the stage serves: the production list, and one entry supplied
 * by its caller, with tables and digests of its own, that shares the `data` instance's parse. Then
 * each defect a case names, planted: a contract that passes a broken entry proves nothing.
 */

import { describe, expect, it } from 'vitest';

import { DATA_CONSUMERS } from '../src/projection/data-extractor.js';
import { runDataStageWithReads } from '../src/projection/data-stage.js';
import { dataRoutingFor } from '../src/projection/router.js';
import { ROW_SET_ID_FIELDS, rowSetIdText, type RowSetId } from '../src/projection/row-set-id.js';
import { ROW_SET_INSTANCES, type RowSetDemand, type RowSetInstanceDescriptor } from '../src/projection/row-set-instances.js';
import type { RowSetRead, RowSetRequest, RowSetWrite } from '../src/projection/store.js';
import { TS_CONSUMERS } from '../src/projection/ts-extractor.js';

import { FakeFactStore, WIDE_STORE_BUDGETS, type SuppliedInstance } from './fake-fact-store.js';
import { EVERYTHING, extractorOf, staged, stageInput } from './helpers/data-stage-fixture.js';
import { OUTLINE, outlineOf } from './helpers/outline-entry.js';
import { ROW_SET_ENTRY_CONTRACT, type EntrySubject } from './helpers/row-set-entry-contract.js';

const JSON_FILES = {
  good: { path: 'good.json', text: '{"a":1,"b":{"c":[true]}}' },
  other: { path: 'other.json', text: '{"d":"other"}' },
  broken: { path: 'broken.json', text: '{"a":' },
};

/** Each entry's files: one the list names without files fails the suite, never skips it. */
const FILES: Readonly<Record<string, EntrySubject['files']>> = {
  data: JSON_FILES,
  outline: JSON_FILES,
  ts: {
    good: { path: 'good.ts', text: 'import a from \'./a.js\';\nexport const b = a;\n' },
    other: { path: 'other.ts', text: 'import { c } from \'./c.js\';\nexport { c };\n' },
    broken: { path: 'broken.ts', text: 'const = ;\n' },
  },
};

/** Every JSON file routed, the names above included. */
const ROUTING = dataRoutingFor({ resources: { extractors: { data: { include: ['**/*.json'] } } } });

/** Every instance the stage can be handed here: the production list, and the supplied entry. */
const ENTRIES: readonly RowSetInstanceDescriptor[] = [...ROW_SET_INSTANCES, OUTLINE];

/** A demand for every table of one entry, and for no other relation. */
function demandOf(entry: RowSetInstanceDescriptor): RowSetDemand {
  return { ...EVERYTHING, tables: entry.tables.map(({ key }) => key), dataRoutes: false, dataValues: false };
}

/** The in-thread extractor with the supplied entry's consumer beside the production ones. */
const EXTRACTOR = extractorOf(undefined, { data: { ...DATA_CONSUMERS, outline: outlineOf }, ts: TS_CONSUMERS });

/** One entry as the contract takes it. */
function subjectOf(entry: RowSetInstanceDescriptor): EntrySubject {
  const files = FILES[entry.instance];
  if (files === undefined) throw new Error(`the "${entry.instance}" entry has no files under the contract`);
  return {
    entry,
    files,
    stage: async (realized, store) => {
      const input = stageInput(realized, { demand: demandOf(entry), routing: ROUTING, extractor: EXTRACTOR, ...(store === undefined ? {} : { store }) });
      const { result, routes } = await runDataStageWithReads(input, ENTRIES);
      return { result: staged(result), routes: routes.get(entry.instance) ?? [] };
    },
    open: (rowSetTierBudgetBytes, others) => new FakeFactStore({ ...WIDE_STORE_BUDGETS, rowSetTierBudgetBytes }, [OUTLINE, ...others]),
  };
}

describe.each(ENTRIES.map((entry) => [entry.instance, entry] as const))('the %s entry', (_instance, entry) => {
  for (const contractCase of ROW_SET_ENTRY_CONTRACT) {
    it(contractCase.name, async () => {
      await expect(contractCase.run(subjectOf(entry)), contractCase.mutant).resolves.toBeUndefined();
    });
  }
});

/** A store that matches a row set by every field of its identity but one. */
class ForgetfulStore extends FakeFactStore {
  readonly #held: RowSetId[] = [];

  constructor(private readonly ignored: (typeof ROW_SET_ID_FIELDS)[number], supplied: readonly SuppliedInstance[]) {
    super(WIDE_STORE_BUDGETS, supplied);
  }

  override writeRowSets(write: RowSetWrite): Promise<void> {
    this.#held.push(...write.sets.map(({ id }) => id));
    return super.writeRowSets(write);
  }

  override async readRowSets<Table extends string>(ids: readonly RowSetId[], request: RowSetRequest<Table>): Promise<RowSetRead<Table>> {
    const matched = ids.map((id) => [id, this.#held.find((held) => ROW_SET_ID_FIELDS.every((field) => field === this.ignored || held[field] === id[field])) ?? id] as const);
    const read = await super.readRowSets(matched.map(([, held]) => held), request);
    return new Map(matched.flatMap(([id, held]) => {
      const rows = read.get(rowSetIdText(held));
      return rows === undefined ? [] : [[rowSetIdText(id), rows] as const];
    }));
  }
}

/** The defect each case of the contract names, planted in an otherwise sound entry, and the failure it gives. */
const PLANTED: readonly { readonly case: string; readonly planted: (sound: EntrySubject) => EntrySubject; readonly failure: string }[] = [
  ...ROW_SET_ID_FIELDS.map((field) => ({
    case: `is never served a row set that differs in ${field} alone`,
    planted: (sound: EntrySubject): EntrySubject => ({ ...sound, open: (_budget, others) => new ForgetfulStore(field, [OUTLINE, ...others]) }),
    failure: `a row set of another ${field} was served`,
  })),
  {
    case: 'is served from the store by a second run, which reads, extracts and writes nothing of it',
    planted: (sound) => ({
      ...sound,
      stage: (files, store) => sound.stage(files, store === undefined ? undefined : sound.open(WIDE_STORE_BUDGETS.rowSetTierBudgetBytes, [])),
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
  it('plants one for every case', () => {
    expect(PLANTED.map((defect) => defect.case)).toStrictEqual(ROW_SET_ENTRY_CONTRACT.map(({ name }) => name));
  });

  describe.each(ENTRIES.map((entry) => [entry.instance, entry] as const))('in the %s entry', (_instance, entry) => {
    it.each(PLANTED)('$case', async ({ case: name, planted, failure }) => {
      const contractCase = ROW_SET_ENTRY_CONTRACT.find((candidate) => candidate.name === name);
      await expect(contractCase?.run(planted(subjectOf(entry)))).rejects.toThrow(failure);
    });
  });
});
