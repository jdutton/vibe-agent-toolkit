/**
 * What the row-set stage and its store owe every entry they serve, written once and run over each:
 * an entry is matched by its whole identity, served again without an extraction, evicted within the
 * tier's budget, given one state for each file routed to it, and reported once for each file with no
 * rows. A case knows nothing of the entry but its descriptor and its files, nor of the store but the
 * port and what {@link EntryStore} says of it, so it runs over the SQLite store and the double alike.
 *
 * Framework-free, as the writer contracts are: a case throws an `AssertionError` on failure. Each
 * names the defect that turns it red, and `row-set-entry-contract.test.ts` plants every one.
 */

import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';

import { forEachInOrder } from '@vibe-agent-toolkit/utils';

import { rowSetDefectIssues, type DataStageResult, type RowSetSource, type runDataStageWithReads } from '../../src/projection/data-stage.js';
import { ROW_SET_ID_FIELDS, rowSetIdText, type RowSetId } from '../../src/projection/row-set-id.js';
import type { RowSetInstanceDescriptor } from '../../src/projection/row-set-instances.js';
import type { FactStore, RowSetWrite, WholeRowSet } from '../../src/projection/store.js';
import { testKeyed } from '../../src/testing/test-content-key.js';
import type { SuppliedInstance } from '../fake-fact-store.js';

import { countersMovedBy, type Realized } from './data-stage-fixture.js';

/** One stage over one entry: its answer and every routed file's state. */
export interface EntryRun {
  readonly result: Extract<DataStageResult, { outcome: 'staged' }>;
  /** The entry's routes, in route order. */
  readonly routes: NonNullable<ReturnType<Awaited<ReturnType<typeof runDataStageWithReads>>['routes']['get']>>;
}

/** One store under the contract, and what the port does not offer. */
export interface EntryStore {
  readonly store: FactStore;
  /** Each row set the ledger tracks, by `rowSetIdText`, and the bytes it records. */
  ledgerBytes(): Readonly<Record<string, number>>;
  /** Each row set with stored rows, and the bytes those measure, read from the rows and not the ledger. */
  storedBytes(): Readonly<Record<string, number>>;
}

/** One entry under the contract. */
export interface EntrySubject {
  readonly entry: RowSetInstanceDescriptor;
  /** Two files of different bytes with rows in more than its head table, and one its parser refuses. */
  readonly files: { readonly good: Realized; readonly other: Realized; readonly broken: Realized };
  /** Stage every table of the entry over some files, store off unless one is given. */
  stage(files: readonly Realized[], store: FactStore | undefined): Promise<EntryRun>;
  /** A fresh store holding the entry's row sets, and those of any other instance given. */
  open(rowSetTierBudgetBytes: number, others: readonly SuppliedInstance[]): EntryStore;
  /**
   * What a statement over one table of the entry answers from its source, as the run's database fills
   * it: the rows in hand, or a COPY out of the store, which never passes through the port's reads.
   *
   * @param key - The table
   * @param source - Where its rows are
   */
  answer(key: string, source: RowSetSource): Promise<readonly object[]>;
}

/** One case of the contract. */
export interface EntryContractCase {
  /** The rule, as a test name. */
  readonly name: string;
  /** The defect that turns this case red. */
  readonly mutant: string;
  run(subject: EntrySubject): Promise<void>;
}

/** A budget no case crosses unless it means to. */
const WIDE = 1_000_000_000;

/** The identity's fields, each the one a twin row set differs in. */
type IdField = (typeof ROW_SET_ID_FIELDS)[number];

/** A stage over some files, and the row-set counters it moved. */
async function countedStage(subject: EntrySubject, files: readonly Realized[], store: FactStore): Promise<{ readonly run: EntryRun; readonly served: number | undefined; readonly extracted: number | undefined }> {
  const runs: EntryRun[] = [];
  const moved = await countersMovedBy(async () => { runs.push(await subject.stage(files, store)); });
  const [run] = runs;
  ok(run !== undefined, 'the stage answered nothing');
  return { run, served: moved['rowSet.storeServed'], extracted: moved['rowSet.extracted'] };
}

/** Every row-set write a store takes from now on, in order. */
function recordedWrites(store: FactStore): readonly RowSetWrite[] {
  const writes: RowSetWrite[] = [];
  const write = store.writeRowSets.bind(store);
  store.writeRowSets = (call: RowSetWrite) => {
    writes.push(call);
    return write(call);
  };
  return writes;
}

/** Every row set a stage over `files` files, as it was written. */
async function filed(subject: EntrySubject, files: readonly Realized[]): Promise<readonly WholeRowSet[]> {
  const { store } = subject.open(WIDE, []);
  const writes = recordedWrites(store);
  await subject.stage(files, store);
  return writes.flatMap(({ sets }) => sets);
}

/** The one row set a stage over one file files, its head row not its only row: a twin of the head alone differs. */
async function filedAlone(subject: EntrySubject, file: Realized): Promise<WholeRowSet> {
  const [set, ...more] = await filed(subject, [file]);
  ok(set !== undefined && more.length === 0, 'one file filed other than one row set');
  ok(subject.entry.tables.some(({ key, head }) => !head && (set.rows[key] ?? []).length > 0), 'the fixture has rows in the head table alone');
  return set;
}

/** Every table of the entry as statements answer it, each from its source. */
async function answersFrom({ entry, answer }: EntrySubject, sourceOf: (key: string) => RowSetSource | undefined): Promise<Readonly<Record<string, readonly object[]>>> {
  const tables: Record<string, readonly object[]> = {};
  await forEachInOrder(entry.tables, async ({ key }) => {
    const source = sourceOf(key);
    ok(source !== undefined, `the run named no source of ${key}`);
    tables[key] = await answer(key, source);
  });
  return tables;
}

/** Every table of the entry as statements over a run answer it. */
function answeredBy(subject: EntrySubject, { result }: EntryRun): Promise<Readonly<Record<string, readonly object[]>>> {
  return answersFrom(subject, (key) => result.sources.get(key));
}

/** Every table of the entry as statements answer it when a row set's rows, and no other, are in hand. */
function answersOf(subject: EntrySubject, { rows }: WholeRowSet): Promise<Readonly<Record<string, readonly object[]>>> {
  return answersFrom(subject, (key) => ({ rows: rows[key] as readonly Readonly<Record<string, unknown>>[] }));
}

/** A twin's value of one field: any other than the row set's own. */
function twinValue(id: RowSetId, field: IdField): string {
  return field === 'contentKey' ? testKeyed('the bytes of a twin', 'none').key : `${id[field]}-twin`;
}

/** A row set that differs from `set` in one field of its identity, and holds its head row alone. */
function twinOf({ entry }: EntrySubject, { id, rows, keepsText }: WholeRowSet, field: IdField): WholeRowSet {
  const twin = { ...id, [field]: twinValue(id, field) } as RowSetId;
  const pair = { blob: twin.contentKey, variant: twin.variant };
  return { id: twin, keepsText, rows: Object.fromEntries(entry.tables.map(({ key, head }) => [key, head ? (rows[key] ?? []).map((row) => ({ ...row, ...pair })) : []])) };
}

/** The case for one field of the identity. */
function identityCase(field: IdField): EntryContractCase {
  return {
    name: `is never served a row set that differs in ${field} alone`,
    mutant: `match a row set in the store by an identity without ${field}, on a read or on a copy`,
    run: async (subject) => {
      const { entry, files: { good } } = subject;
      const own = await filedAlone(subject, good);
      const twin = twinOf(subject, own, field);
      const { store } = subject.open(WIDE, field === 'instance' ? [{ instance: twin.id.instance, tables: entry.tables }] : []);
      await store.writeRowSets({ sets: [twin], coveredAtRead: [], restampsCovered: true });

      const { run, served, extracted } = await countedStage(subject, [good], store);
      deepStrictEqual([served, extracted], [0, 1], `a row set of another ${field} was served`);
      deepStrictEqual(await answeredBy(subject, run), await answersOf(subject, own), `a copy answered a row set of another ${field}`);
      const held = await store.readRowSets([twin.id], { tables: entry.tables.map(({ key }) => key) });
      deepStrictEqual(held.get(rowSetIdText(twin.id)), twin.rows, `filing a row set replaced one of another ${field}`);
    },
  };
}

/** Every state a routed file can take, each by a file that takes it. */
function filesOfEveryState({ files: { good, broken } }: EntrySubject): readonly { readonly file: Realized; readonly state: string }[] {
  const named = (name: string): string => `${name}/${good.path}`;
  return [
    { file: good, state: 'facts' },
    { file: { ...good, path: named('again') }, state: 'facts' },
    { file: broken, state: 'defective' },
    { file: { path: named('unreadable'), state: 'unreadable', faultClass: 'refused' }, state: 'defective' },
    { file: { path: named('gone'), recorded: testKeyed('gone since', 'none').key }, state: 'refused' },
  ];
}

/** Run a case over {@link filesOfEveryState} with the store on and off: each arm decides a file's state its own way. */
async function onBothArms(subject: EntrySubject, judge: (run: EntryRun, expected: ReturnType<typeof filesOfEveryState>, arm: string) => Promise<void> | void): Promise<void> {
  const expected = filesOfEveryState(subject);
  await forEachInOrder([['store off', undefined], ['store on', subject.open(WIDE, []).store]] as const, async ([arm, store]) => {
    await judge(await subject.stage(expected.map(({ file }) => file), store), expected, arm);
  });
}

/** The contract. */
export const ROW_SET_ENTRY_CONTRACT: readonly EntryContractCase[] = [
  ...ROW_SET_ID_FIELDS.map((field) => identityCase(field)),
  {
    name: 'is served from the store by a second run, which reads, extracts and writes nothing of it',
    mutant: 'answer the coverage read from an empty store',
    run: async (subject: EntrySubject): Promise<void> => {
      const files = [subject.files.good, subject.files.other];
      const { store } = subject.open(WIDE, []);
      const first = await subject.stage(files, store);
      const writes = recordedWrites(store);

      const { run: second, served, extracted } = await countedStage(subject, files, store);
      deepStrictEqual([served, extracted], [files.length, 0], 'a held row set was extracted again');
      deepStrictEqual(writes, [], 'a run served whole wrote row sets');
      deepStrictEqual(second.routes, first.routes, 'a served run gave other states');
      deepStrictEqual(await answeredBy(subject, second), await answeredBy(subject, first), 'a served run gave other rows');
    },
  },
  {
    name: 'is evicted, rows and ledger row together, once a later run\'s row sets fill the tier',
    mutant: 'never evict the entry\'s row sets',
    run: async (subject: EntrySubject): Promise<void> => {
      const { good, other } = subject.files;
      const [first, second] = [await filedAlone(subject, good), await filedAlone(subject, other)];
      const { store, ledgerBytes, storedBytes } = subject.open(1, []);
      const held = (set: WholeRowSet): void => {
        deepStrictEqual(Object.keys(ledgerBytes()), [rowSetIdText(set.id)], 'the tier kept a row set past its budget');
        deepStrictEqual(storedBytes(), ledgerBytes(), 'an eviction left rows, or a ledger row without them');
      };
      await subject.stage([good], store);
      held(first);
      await subject.stage([other], store);
      held(second);

      const { run: again, extracted } = await countedStage(subject, [good], store);
      strictEqual(extracted, 1, 'an evicted row set was served');
      deepStrictEqual(await answeredBy(subject, again), await answersOf(subject, first), 'an evicted row set came back other than whole');
    },
  },
  {
    name: 'has one state for each file routed to it, a file with no rows included',
    mutant: 'leave a file with no rows out of the entry\'s routes',
    run: (subject) => onBothArms(subject, ({ routes }, expected, arm) => {
      deepStrictEqual(routes.map(({ path, state }) => [path, state]), expected.map(({ file, state }) => [file.path, state]), `${arm}: a routed file has other than its one state`);
      deepStrictEqual(routes.filter(({ state, code }) => (state === 'facts') !== (code === null)), [], `${arm}: a state without its code`);
    }),
  },
  {
    name: 'gets one finding for each file with no rows, at its path, and answers from the rest',
    mutant: 'drop the finding of a file with no rows',
    run: (subject) => onBothArms(subject, async (run, expected, arm) => {
      const { noRows, routesRelation } = subject.entry;
      const findings = rowSetDefectIssues(run.result.defects);
      const failing = expected.filter(({ state }) => state !== 'facts');
      deepStrictEqual(findings.map(({ location, code }) => [location, code]), failing.map(({ file }) => [file.path, noRows.code]), `${arm}: a file with no rows has other than its one finding`);
      deepStrictEqual(findings.filter(({ message }) => !message.includes(noRows.answering) || !message.includes(routesRelation)), [], `${arm}: a finding names another entry's relations`);
      // Two paths on one row set's bytes are one row set, and no failed file adds a row.
      deepStrictEqual(await answeredBy(subject, run), await answersOf(subject, await filedAlone(subject, subject.files.good)), `${arm}: the failed files changed the rows of the rest`);
    }),
  },
];
