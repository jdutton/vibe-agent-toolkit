/**
 * The row-set writer's contract, written once and run against every {@link FactStore}: the SQLite
 * store and the test double alike, the row-set tier's twin of the blob writer contract.
 *
 * Framework-free, like the blob contract: each case is a plain async function that throws an
 * `AssertionError` on failure, and each suite registers them with its own runner
 * (`for (const c of ROW_SET_WRITER_CONTRACT) it(c.name, () => c.run(open))`).
 *
 * The rule under test (`FactStore.writeRowSets`): (1) every row set the write files replaces what
 * the store holds under its id, whole; (2) with `restampsCovered`, every covered id still in the ledger is
 * re-stamped, and one gone from it is left absent; (3) the tier is evicted past its budget, never an id the write names.
 * At every step, and in every read, a row set is matched by its whole identity.
 *
 * Every case names the mutant it was proved red with: a writer that breaks the one rule the case pins.
 */

import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict';

import { compareCodeUnits, forEachInOrder, readWorkCounters } from '@vibe-agent-toolkit/utils';

import { emptyRowSetRows, rowSetTableNames } from '../projection/derived-table-registry.js';
import { MAP_INSTANCE, type MapFailureRow } from '../projection/map-row-sets.js';
import { BUILT_IN_DIGESTS, rowSetIdOf, rowSetIdText, type RowSetId, type RowSetIdOf, type RowSetInstanceId } from '../projection/row-set-id.js';
import type { RowSetRows, RowSetTableName } from '../projection/row-set-table-registry.js';
import type { FactStore, RowSetGroup, RowSetRead, RowSetRequest, RowSetWrite, WholeRowSet } from '../projection/store.js';
import type { DataVariant } from '../schemas/projection-data.js';
import type { TsVariant } from '../schemas/projection-ts.js';

import { testContentKey } from './test-content-key.js';
import { assertEmptied, assertRowsMatchLedger, budgetLeaving, EMPTIED_CASE, evictOneOfTwo, MIXED_SEEDS, mintThree, PRESENCE_CASE, type StampAging } from './writer-contract-shared.js';

/** One store under the contract, and what the port does not offer. */
export interface RowSetWriterContractSubject extends StampAging {
  readonly store: FactStore;
  /**
   * Evict one row set as the store's own eviction does: its rows in every table of its instance
   * and its ledger row, together.
   *
   * @param id - The row set to evict
   */
  evict(id: RowSetId): Promise<void>;
  /**
   * The row-set ledger as the store holds it: each tracked row set (by `rowSetIdText`) and the
   * bytes it records.
   */
  ledgerBytes(): Promise<Readonly<Record<string, number>>>;
  /**
   * `storedRowBytes` summed over each row set's STORED rows and its own ledger row, measured from
   * what is stored and not from what the ledger records, by `rowSetIdText`: what the ledger must equal.
   */
  storedBytes(): Promise<Readonly<Record<string, number>>>;
}

/**
 * Open a fresh, empty store (a new one on every call, sharing nothing with an earlier one) whose
 * row-set tier is kept within `rowSetTierBudgetBytes`.
 */
export type RowSetWriterContractFactory = (options: { readonly rowSetTierBudgetBytes: number }) => Promise<RowSetWriterContractSubject>;

/** One case of the contract. */
export interface RowSetWriterContractCase {
  /** The rule, as a test name. */
  readonly name: string;
  /** The writer change that turns this case red. */
  readonly mutant: string;
  /** Run the case against a fresh store; throws on failure. */
  run(open: RowSetWriterContractFactory): Promise<void>;
}

/** Every row-set table, of every instance: what a whole read of a row set asks for. */
const ALL_TABLES: RowSetRequest<RowSetTableName> = { tables: rowSetTableNames() };

/**
 * A row set the contract writes: a `none` content key (a data file's bytes have no parser kind),
 * read as `variant`.
 *
 * @param seed - Distinguishes one contract row set's bytes from another's
 * @param variant - How the bytes were read
 * @returns The id
 */
export function contractRowSetId(seed: string, variant: DataVariant = 'json'): RowSetIdOf<'data'> {
  return rowSetIdOf(testContentKey('none', seed), 'data', variant);
}

/**
 * A `ts` row set the contract writes, beside the `data` ones: a `none` content key read as `variant`.
 *
 * @param seed - Distinguishes one contract row set's bytes from another's
 * @param variant - How the bytes were read
 * @returns The id
 */
export function contractTsRowSetId(seed: string, variant: TsVariant = 'ts'): RowSetIdOf<'ts'> {
  return rowSetIdOf(testContentKey('none', seed), 'ts', variant);
}

/** One built-in instance's whole row set, its tables typed. */
interface ContractRowSet<Instance extends RowSetInstanceId, Tables extends RowSetTableName> extends WholeRowSet {
  readonly id: RowSetIdOf<Instance>;
  readonly rows: Pick<RowSetRows, Tables>;
}

/**
 * One row set: a head row, one document and one string node, no condition. `documents` is the head
 * value a case alters to tell a rewrite from a kept row; `extra` grows the node's value, so row sets
 * of one shape differ in size by exactly the difference of their `extra`.
 *
 * @param id - The row set
 * @param extra - Extra characters in the node's value
 * @param documents - The head row's `documents`
 * @returns The row set, every table of its instance
 */
export function contractRowSet(id: RowSetIdOf<'data'>, extra = 0, documents = 1): ContractRowSet<'data', 'dataFiles' | 'dataDocuments' | 'dataNodes' | 'dataConditions'> {
  const blob = id.contentKey;
  const { variant } = id;
  return {
    id,
    keepsText: true,
    rows: {
      dataFiles: [{ blob, variant, documents, bom: false, nodeCount: 1, maxDepth: 0 }],
      dataDocuments: [{ blob, variant, doc: 0, rootType: 'string', nodeCount: 1, maxDepth: 0 }],
      dataNodes: [{
        blob, variant, doc: 0, ordinal: 0, parent: null, pointer: '', key: null, idx: null, depth: 1,
        type: 'string', value: `v${'x'.repeat(extra)}`, lexeme: null, childCount: 0, tag: null, aliasOf: null, shadowed: false, line: 1, column: 1,
      }],
      dataConditions: [],
    },
  };
}

/**
 * One `ts` row set: a head row, one import and the one name it binds, and one re-export of it.
 *
 * @param id - The row set
 * @returns The row set, every table of its instance
 */
export function contractTsRowSet(id: RowSetIdOf<'ts'>): ContractRowSet<'ts', 'tsFiles' | 'tsImports' | 'tsImportNames' | 'tsExports'> {
  const blob = id.contentKey;
  const { variant } = id;
  const at = { line: 1, column: 1 } as const;
  return {
    id,
    keepsText: true,
    rows: {
      tsFiles: [{ blob, variant, moduleSyntax: true, hasJsx: false, globalAugmentation: false }],
      tsImports: [{
        blob, variant, ordinal: 0, kind: 'import', specifier: './a.js', specifierForm: 'string', argumentCount: null,
        typeOnly: false, hasClause: true, hasDefault: false, hasNamespace: false, namedBindings: 1, typeOnlyNamed: 0,
        resolutionMode: null, attributeType: null, scope: 'module', ...at, nodeLine: 1, nodeColumn: 1,
      }],
      tsImportNames: [{ blob, variant, import: 0, seq: 0, imported: 'a', local: 'a', typeOnly: false, ...at }],
      tsExports: [{ blob, variant, seq: 0, name: 'a', kind: 'local', local: 'a', imported: null, import: null, typeOnly: false, space: null, ...at }],
    },
  };
}

/** What one map's code is, as its row sets tell it from another's. */
function contractMap(codeDigest: string): RowSetGroup['instance'] {
  return { ...BUILT_IN_DIGESTS, instance: MAP_INSTANCE, codeDigest };
}

/**
 * One map's row set of one file: a row, or the failure it came to.
 *
 * @param seed - Distinguishes one file's bytes from another's
 * @param codeDigest - The map
 * @param failure - The failure's message, when it is one
 * @returns The row set, both tables of the maps
 */
function contractMapRowSet(seed: string, codeDigest = 'one', failure?: string): WholeRowSet & { readonly rows: { readonly mapFailures: readonly MapFailureRow[] } } {
  const at = { blob: testContentKey('none', seed), variant: 'raw' };
  return {
    id: { ...contractMap(codeDigest), contentKey: at.blob, variant: at.variant },
    keepsText: false,
    rows: {
      mapFailures: failure === undefined ? [] : [{ ...at, code: 'MAP_FAILED', message: failure, thrown: null, withheld: false }],
      mapRows: failure === undefined ? [{ ...at, table: 0, seq: 0, row: '[1]' }] : [],
    },
  };
}

/**
 * A write whose read covered nothing.
 *
 * @param sets - The row sets to file
 * @returns The write
 */
export function uncoveredRowSetWrite(...sets: readonly WholeRowSet[]): RowSetWrite {
  return { sets, coveredAtRead: [], restampsCovered: true };
}

/**
 * Every row the store holds for some row sets, every table of every instance.
 *
 * @param store - The store
 * @param ids - The row sets
 * @returns What the store answers
 */
function heldRows(store: FactStore, ids: readonly RowSetId[]): Promise<RowSetRead<RowSetTableName>> {
  return store.readRowSets(ids, ALL_TABLES);
}

/**
 * What {@link heldRows} answers of a store holding exactly some row sets among those asked for.
 *
 * @param sets - The row sets held
 * @returns Each by its identity, the other instances' tables empty
 */
function answered(...sets: readonly WholeRowSet[]): ReadonlyMap<string, object> {
  return new Map(sets.map(({ id, rows }) => [rowSetIdText(id), { ...emptyRowSetRows(), ...rows }]));
}

/**
 * Open a store, run `body`, and close the store however `body` ends.
 *
 * @param open - The factory
 * @param rowSetTierBudgetBytes - The budget
 * @param body - The case
 * @returns What `body` returns
 */
async function withStore<T>(
  open: RowSetWriterContractFactory,
  rowSetTierBudgetBytes: number,
  body: (subject: RowSetWriterContractSubject) => Promise<T>,
): Promise<T> {
  const subject = await open({ rowSetTierBudgetBytes });
  try {
    return await body(subject);
  } finally {
    await subject.store.close();
  }
}

/** A budget no case crosses unless it means to. */
const WIDE_BUDGET = 1_000_000_000;

/**
 * What one {@link contractRowSet} measures in the store under test: written alone to a fresh
 * store with a wide budget, read off its ledger.
 *
 * @param open - The factory
 * @param extra - The size parameter
 * @returns The row set's recorded bytes
 */
function measuredSize(open: RowSetWriterContractFactory, extra: number): Promise<number> {
  return withStore(open, WIDE_BUDGET, async ({ store, ledgerBytes }) => {
    const id = contractRowSetId('probe');
    await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(id, extra)));
    const bytes = (await ledgerBytes())[rowSetIdText(id)];
    ok(bytes !== undefined && bytes > 0, `the probe row set recorded ${String(bytes)} bytes`);
    return bytes;
  });
}

/**
 * The row sets a ledger tracks, as text, sorted.
 *
 * @param ledger - The ledger
 * @returns Its ids in code-unit order
 */
function tracked(ledger: Readonly<Record<string, number>>): readonly string[] {
  return Object.keys(ledger).sort(compareCodeUnits);
}

/**
 * Some ids as sorted text, to compare with {@link tracked}.
 *
 * @param ids - The ids
 * @returns Their text in code-unit order
 */
function idTexts(ids: readonly RowSetId[]): readonly string[] {
  return ids.map((id) => rowSetIdText(id)).sort(compareCodeUnits);
}

/** @returns This thread's `store.rows.decoded.repeated` so far */
function repeatedDecodes(): number {
  return readWorkCounters()['store.rows.decoded.repeated'];
}

/** The row set every twin is a twin of. */
const TWINNED = contractRowSet(contractRowSetId('twin'));

/**
 * For each part of an identity, a whole row set whose id differs from {@link TWINNED}'s in that part
 * alone. The other instance's keeps the variant, which no store checks: the two instances share none.
 */
const TWINS: Readonly<Record<keyof RowSetId, WholeRowSet>> = {
  contentKey: contractRowSet(contractRowSetId('twin-of-other-bytes'), 9, 2),
  instance: contractTsRowSet({ ...contractTsRowSetId('twin'), variant: TWINNED.id.variant as string as TsVariant }),
  variant: contractRowSet(contractRowSetId('twin', 'jsonc'), 9, 2),
  parametersDigest: { ...contractRowSet(TWINNED.id, 9, 2), id: { ...TWINNED.id, parametersDigest: 'another' } },
  codeDigest: { ...contractRowSet(TWINNED.id, 9, 2), id: { ...TWINNED.id, codeDigest: 'another' } },
  tablesDigest: { ...contractRowSet(TWINNED.id, 9, 2), id: { ...TWINNED.id, tablesDigest: 'another' } },
  runtimeDigest: { ...contractRowSet(TWINNED.id, 9, 2), id: { ...TWINNED.id, runtimeDigest: 'another' } },
  mapsBelowDigest: { ...contractRowSet(TWINNED.id, 9, 2), id: { ...TWINNED.id, mapsBelowDigest: 'another' } },
};

/** Each row set's id, in order. */
function idsOf(sets: readonly WholeRowSet[]): readonly RowSetId[] {
  return sets.map(({ id }) => id);
}

/** The bytes a ledger records, over every row set. */
function totalOf(bytes: Readonly<Record<string, number>>): number {
  return Object.values(bytes).reduce((total, own) => total + own, 0);
}

/**
 * Two row sets whose ids differ in one part alone are two: read, filed and evicted apart, each held
 * by a write that names it and by no write that names the other. The last two steps cover each of the
 * two in turn: a store that confuses them stamps both alike, and then its tie-break keeps the right one
 * in one of the two turns.
 *
 * @param field - The one part of the identity that differs
 * @returns The case
 */
function twinCase(field: keyof RowSetId): RowSetWriterContractCase {
  const twin = TWINS[field];
  const both = [TWINNED, twin] as const;
  const ids = idsOf(both);
  /** What a store holds after it filed both and `then` ran, for each of the two in turn. */
  const eachHeld = (open: RowSetWriterContractFactory, budget: number, then: (subject: RowSetWriterContractSubject, held: WholeRowSet) => Promise<readonly WholeRowSet[]>): Promise<void> =>
    forEachInOrder(both, (held) => withStore(open, budget, async (subject) => {
      await subject.store.writeRowSets(uncoveredRowSetWrite(...both));
      const left = await then(subject, held);
      deepStrictEqual(tracked(await subject.ledgerBytes()), idTexts(idsOf(left)), `holding one row set held, or let go, the one of another ${field}`);
      await assertRowsMatchLedger(subject, 'a twin was evicted past the budget');
    }));
  return {
    name: `two row sets that differ in ${field} alone never answer for each other`,
    mutant: `match a row set by an identity without ${field}, in any one of the read, the write, the re-stamp and the two evictions`,
    run: async (open) => {
      const bytesOfBoth = await withStore(open, WIDE_BUDGET, async (subject) => {
        const { store, evict, ledgerBytes } = subject;
        await store.writeRowSets(uncoveredRowSetWrite(TWINNED));
        deepStrictEqual(await heldRows(store, [twin.id]), answered(), `a read of a row set answered one of another ${field}`);

        await store.writeRowSets({ sets: [], coveredAtRead: [twin.id], restampsCovered: true });
        deepStrictEqual(tracked(await ledgerBytes()), idTexts([TWINNED.id]), 'a covered twin the store never held was recorded');

        await store.writeRowSets(uncoveredRowSetWrite(twin));
        deepStrictEqual(await heldRows(store, ids), answered(...both), `a write replaced a row set of another ${field}`);
        await assertRowsMatchLedger(subject, 'a twin was filed');
        const bytes = totalOf(await ledgerBytes());

        await evict(twin.id);
        deepStrictEqual(await heldRows(store, ids), answered(TWINNED), `an eviction took a row set of another ${field}`);
        await assertRowsMatchLedger(subject, 'a twin was evicted');
        return bytes;
      });

      // One byte: only being held keeps a row set.
      await eachHeld(open, 1, async ({ store }, held) => {
        await store.writeRowSets({ sets: [], coveredAtRead: [held.id], restampsCovered: true });
        return [held];
      });

      // Room for the two. One of them is re-stamped, so a third no larger than either takes the other's place.
      const third = contractRowSet(contractRowSetId('third'));
      await eachHeld(open, budgetLeaving(bytesOfBoth), async ({ store, ageStamps }, held) => {
        await ageStamps();
        await store.writeRowSets({ sets: [], coveredAtRead: [held.id], restampsCovered: true });
        await ageStamps();
        await store.writeRowSets(uncoveredRowSetWrite(third));
        return [held, third];
      });
    },
  };
}

/** Row sets no store may file, each beside what is wrong with it. */
function malformedRowSets(): readonly (readonly [fault: string, set: WholeRowSet])[] {
  const { id, rows, keepsText } = contractRowSet(contractRowSetId('malformed'));
  const partial = Object.fromEntries(Object.entries(rows).filter(([table]) => table !== 'dataConditions'));
  const other = contractRowSet(contractRowSetId('malformed-other')).rows;
  const jsonc = contractRowSet(contractRowSetId('malformed', 'jsonc')).rows;
  return [
    ['a table of its instance missing', { id, keepsText, rows: partial }],
    ['a table of another instance', { id, keepsText, rows: { ...rows, tsFiles: [] } }],
    ['no head row', { id, keepsText, rows: { ...rows, dataFiles: [] } }],
    ['two head rows', { id, keepsText, rows: { ...rows, dataFiles: [...rows.dataFiles, ...rows.dataFiles] } }],
    ['a row of other bytes', { id, keepsText, rows: { ...rows, dataNodes: other.dataNodes } }],
    ['a row of another variant', { id, keepsText, rows: { ...rows, dataNodes: jsonc.dataNodes } }],
    ['an instance with no tables', { id: { ...id, instance: 'unknown' }, keepsText, rows }],
  ];
}

/** The writer cases, in the order the port's steps run, then the ledger's and the reader's. */
export const ROW_SET_WRITER_CONTRACT: readonly RowSetWriterContractCase[] = [
  ...(Object.keys(TWINS) as (keyof RowSetId)[]).map((field) => twinCase(field)),
  {
    name: 'a row set that is not whole, or holds another\'s row, is refused and nothing of the write is stored',
    mutant: 'file a row set without checking its tables against its instance and its rows against its id',
    run: (open) => withStore(open, WIDE_BUDGET, async (subject) => {
      const beside = contractRowSet(contractRowSetId('beside'));
      await forEachInOrder(malformedRowSets(), async ([fault, set]) => {
        await rejects(async () => { await subject.store.writeRowSets(uncoveredRowSetWrite(beside, set)); }, TypeError, `a row set with ${fault} was filed`);
        deepStrictEqual(tracked(await subject.ledgerBytes()), [], `a refused write (${fault}) recorded a row set`);
        await assertRowsMatchLedger(subject, `a refused write (${fault})`);
      });
    }),
  },
  {
    name: 'a covered row set still in the ledger keeps its rows',
    mutant: 'clear every row set the write names before filing',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store }) => {
      const covered = contractRowSet(contractRowSetId('covered'));
      await store.writeRowSets(uncoveredRowSetWrite(covered));

      await store.writeRowSets({ sets: [], coveredAtRead: [covered.id], restampsCovered: true });

      deepStrictEqual(await heldRows(store, [covered.id]), answered(covered), 'a covered row set in the ledger lost its rows');
    }),
  },
  {
    name: 'a covered row set evicted since the read is left absent',
    mutant: 'record a covered row set without the ledger lookup',
    run: (open) => withStore(open, WIDE_BUDGET, async (subject) => {
      const { store, evict, ledgerBytes } = subject;
      const id = contractRowSetId('evicted-covered');
      await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(id)));
      await evict(id);
      await assertRowsMatchLedger(subject, 'an eviction');

      await store.writeRowSets({ sets: [], coveredAtRead: [id], restampsCovered: true });

      deepStrictEqual(await heldRows(store, [id]), answered(), 'a covered row set evicted since the read was called present');
      deepStrictEqual(tracked(await ledgerBytes()), [], 'a covered row set evicted since the read was re-stamped');
      await assertRowsMatchLedger(subject, 'a write covering an evicted row set');
    }),
  },
  {
    name: 'a filed row set evicted earlier is written whole again (healing), covered at read or not',
    mutant: 'skip a filed row set the write also calls covered',
    run: (open) => withStore(open, WIDE_BUDGET, async (subject) => {
      const { store, evict } = subject;
      const healed = contractRowSet(contractRowSetId('healed'));
      await store.writeRowSets(uncoveredRowSetWrite(healed));
      await forEachInOrder([[], [healed.id]], async (coveredAtRead) => {
        await evict(healed.id);
        await assertRowsMatchLedger(subject, 'an eviction');

        await store.writeRowSets({ sets: [healed], coveredAtRead, restampsCovered: true });

        await assertRowsMatchLedger(subject, 'an evicted row set was written back');
        deepStrictEqual(await heldRows(store, [healed.id]), answered(healed), 'a filed row set was not written back whole');
      });
    }),
  },
  {
    name: 'every held row set is re-stamped before eviction',
    mutant: 'stamp only filed row sets and protect only them from the budget',
    // A budget of one byte: only the held row sets' exclusion keeps anything.
    run: (open) => withStore(open, 1, async ({ store, ledgerBytes }) => {
      const covered = ['c', 'd', 'e', 'f'].map((seed) => contractRowSet(contractRowSetId(`restamp-${seed}`)));
      const coveredIds = covered.map(({ id }) => id);
      const added = contractRowSet(contractRowSetId('restamp-added'));
      await store.writeRowSets(uncoveredRowSetWrite(...covered));

      await store.writeRowSets({ sets: [added], coveredAtRead: coveredIds, restampsCovered: true });

      const held = [...coveredIds, added.id];
      deepStrictEqual(tracked(await ledgerBytes()), idTexts(held), 'a write evicted row sets it held at a budget of one byte');
      deepStrictEqual(await heldRows(store, held), answered(...covered, added), 'a held row set lost its rows');
    }),
  },
  {
    name: 'a covered row set\'s re-stamp makes it newer than a row set written after it',
    mutant: 'stamp only filed row sets (protection of every held row set kept)',
    run: async (open: RowSetWriterContractFactory): Promise<void> => {
      // Room for two row sets. `older` is re-stamped by a write that covers it, so the next write
      // evicts `newer`, the one now least recently held. Each write is made older than the next: recency
      // is the stamp's, and which of two members sharing a stamp goes is the store's own choice.
      const budget = budgetLeaving(2 * (await measuredSize(open, 0)));
      const [older, newer, later] = mintThree((seed) => contractRowSetId(`recency-${seed}`), ['older', 'newer', 'later']);
      await withStore(open, budget, async (subject) => {
        const { store, ledgerBytes, ageStamps } = subject;
        await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(older)));
        await ageStamps();
        await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(newer)));
        await ageStamps();
        await store.writeRowSets({ sets: [], coveredAtRead: [older], restampsCovered: true });
        await ageStamps();
        await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(later)));
        deepStrictEqual(tracked(await ledgerBytes()), idTexts([older, later]), 'the re-stamped row set was evicted before the one written after it');
        await assertRowsMatchLedger(subject, 'a write evicted a row set');
      });
    },
  },
  {
    name: 'a write told not to re-stamp leaves its covered row sets as old as they were, and evicts none of them',
    mutant: 're-stamp whatever the write covers; or protect only the re-stamped',
    run: async (open: RowSetWriterContractFactory): Promise<void> => {
      const [older, newer, later] = mintThree((seed) => contractRowSetId(`unstamped-${seed}`), ['older', 'newer', 'later']);
      const last = contractRowSetId('unstamped-last');
      // Room for three row sets, so the last write evicts the one least recently stamped.
      await withStore(open, budgetLeaving(3 * (await measuredSize(open, 0))), async ({ store, ledgerBytes, ageStamps }) => {
        await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(older)));
        await ageStamps();
        await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(newer)));
        await ageStamps();
        await store.writeRowSets({ sets: [contractRowSet(later)], coveredAtRead: [older], restampsCovered: false });
        await ageStamps();
        await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(last)));
        deepStrictEqual(tracked(await ledgerBytes()), idTexts([newer, later, last]), 'a row set was re-stamped by a write told not to');
      });
      await withStore(open, 1, async ({ store, ledgerBytes }) => {
        await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(older)));
        await store.writeRowSets({ sets: [contractRowSet(later)], coveredAtRead: [older], restampsCovered: false });
        deepStrictEqual(tracked(await ledgerBytes()), idTexts([older, later]), 'a write evicted a row set it covers');
      });
    },
  },
  {
    name: 'every held row set stays even when the held row sets alone exceed the budget',
    mutant: 'cut by bytes alone, without excluding the held row sets (evict the write\'s own)',
    run: async (open: RowSetWriterContractFactory): Promise<void> => {
      // Two writes of five row sets, each larger than three row sets' bytes. Each keeps all five
      // of its own; the second takes every row set of the first.
      const extras = [100, 150, 200, 250, 300];
      const budget = 3 * (await measuredSize(open, 100));
      const first = extras.map((_, index) => contractRowSetId(`first-${index}`));
      const second = extras.map((_, index) => contractRowSetId(`second-${index}`));
      await withStore(open, budget, async (subject) => {
        const { store, ledgerBytes } = subject;
        strictEqual(await store.writeRowSets(uncoveredRowSetWrite(...first.map((id, index) => contractRowSet(id, extras[index])))), 0, 'a write that pushed nothing out said it did');
        deepStrictEqual(tracked(await ledgerBytes()), idTexts(first), 'a write evicted its own held row sets');
        strictEqual(await store.writeRowSets(uncoveredRowSetWrite(...second.map((id, index) => contractRowSet(id, extras[index])))), first.length, 'a write did not say how many row sets it pushed out');
        deepStrictEqual(tracked(await ledgerBytes()), idTexts(second), 'the second write kept another set than its own');
        deepStrictEqual(await heldRows(store, first), answered(), 'an evicted row set was still served');
        await assertRowsMatchLedger(subject, 'a write evicted every row set of the one before');
      });
    },
  },
  {
    name: 'the ledger equals the measure of the stored rows for every row set after mixed writes',
    mutant: 're-stamp a covered row set with the bytes of the rows the write carries for it (none)',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store, ledgerBytes, storedBytes }) => {
      const [a, b, c] = mintThree((seed) => contractRowSetId(seed), MIXED_SEEDS);
      await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(a, 20), contractRowSet(b, 30)));
      const before = (await ledgerBytes())[rowSetIdText(a)];
      // a covered and re-stamped beside c replaced; then b replaced at another size.
      await store.writeRowSets({ sets: [contractRowSet(c, 5)], coveredAtRead: [a], restampsCovered: true });
      await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(b, 90)));

      strictEqual((await ledgerBytes())[rowSetIdText(a)], before, 'a re-stamp changed the recorded bytes');
      deepStrictEqual(await ledgerBytes(), await storedBytes(), 'the ledger is not the measure of the stored rows');
      deepStrictEqual(tracked(await ledgerBytes()), idTexts([a, b, c]), 'a row set left the ledger');
    }),
  },
  {
    name: 'two variants of one content key are two row sets',
    mutant: 'clear a replaced row set by its content key alone',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store }) => {
      const json = contractRowSet(contractRowSetId('both', 'json'));
      const jsonc = contractRowSet(contractRowSetId('both', 'jsonc'));
      await store.writeRowSets(uncoveredRowSetWrite(json, jsonc));

      const replaced = contractRowSet(json.id, 7, 3);
      await store.writeRowSets(uncoveredRowSetWrite(replaced));

      deepStrictEqual(await heldRows(store, [json.id, jsonc.id]), answered(replaced, jsonc), 'replacing one variant changed the other');
    }),
  },
  {
    name: 'a write holding a data and a ts row set stores both, and a later write covering both keeps both whole',
    mutant: 'file and protect the row sets of the first instance only',
    // A budget of one byte: only being held keeps a row set, so a write that saw one instance's
    // ids alone would evict the other instance's row set.
    run: (open) => withStore(open, 1, async ({ store, ledgerBytes }) => {
      const both = [contractRowSet(contractRowSetId('both-instances')), contractTsRowSet(contractTsRowSetId('both-instances'))];
      const ids = idsOf(both);
      await store.writeRowSets(uncoveredRowSetWrite(...both));
      deepStrictEqual(await heldRows(store, ids), answered(...both), 'a write holding two instances\' row sets did not store both whole');

      await store.writeRowSets({ sets: [], coveredAtRead: ids, restampsCovered: true });

      deepStrictEqual(tracked(await ledgerBytes()), idTexts(ids), 'a write covering both instances evicted one');
      deepStrictEqual(await heldRows(store, ids), answered(...both), 'a covered row set of one instance lost rows');
    }),
  },
  {
    name: 'an evicted ts row set leaves no row in any ts table, and one beside it keeps every row',
    mutant: 'clear an evicted row set from the data instance\'s tables only',
    run: (open) => withStore(open, WIDE_BUDGET, async (subject) => {
      const { store, evict } = subject;
      const [kept, evicted] = [contractTsRowSetId('ts-kept'), contractTsRowSetId('ts-evicted')];
      await store.writeRowSets(uncoveredRowSetWrite(contractTsRowSet(kept), contractTsRowSet(evicted)));
      await evict(evicted);
      await assertRowsMatchLedger(subject, 'a ts row set was evicted');
      deepStrictEqual(await heldRows(store, [kept, evicted]), answered(contractTsRowSet(kept)), 'an eviction beside a ts row set changed its rows');
    }),
  },
  {
    name: 'an evicted map row set leaves no row in either table of the maps',
    mutant: 'leave the rows of an evicted map row set where they are',
    run: (open) => withStore(open, WIDE_BUDGET, async (subject) => {
      const [kept, evicted, failed] = [contractMapRowSet('map-kept'), contractMapRowSet('map-evicted'), contractMapRowSet('map-failed', 'one', 'stopped')];
      await subject.store.writeRowSets(uncoveredRowSetWrite(kept, evicted, failed));
      await subject.evict(evicted.id);
      await subject.evict(failed.id);
      await assertRowsMatchLedger(subject, 'two map row sets were evicted');
    }),
  },
  {
    name: 'a read of maps answers what the ledger lacks and what failed, group by group',
    mutant: 'match a map\'s row set by its content key alone',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store, evict }) => {
      const failed = contractMapRowSet('map-b', 'one', 'stopped');
      const gone = contractMapRowSet('map-c');
      await store.writeRowSets(uncoveredRowSetWrite(contractMapRowSet('map-a'), failed, gone, contractMapRowSet('map-b', 'two')));
      await evict(gone.id);
      const [a, b, c] = ['map-a', 'map-b', 'map-c'].map((seed) => testContentKey('none', seed));
      if (a === undefined || b === undefined || c === undefined) throw new Error('the premise: three keys');
      const groupOf = (codeDigest: string, variant = 'raw'): RowSetGroup => ({ instance: contractMap(codeDigest), variant, contentKeys: [c, a, b] });

      const before = readWorkCounters()['rowSet.rows.decoded'];
      const read = await store.readMapRowSets([groupOf('two'), groupOf('one'), groupOf('three'), groupOf('one', 'other')]);
      deepStrictEqual(read, [
        { missing: [c, a], failures: [] },
        { missing: [c], failures: failed.rows.mapFailures },
        { missing: [c, a, b], failures: [] },
        { missing: [c, a, b], failures: [] },
      ], 'a read of maps answered other row sets than the ledger holds');
      strictEqual(readWorkCounters()['rowSet.rows.decoded'] - before, 1, 'a read of maps decoded another row than the failure');
      deepStrictEqual(await store.readMapRowSets([]), [], 'a read of no map answered one');
    }),
  },
  {
    ...EMPTIED_CASE,
    run: (open) => withStore(open, WIDE_BUDGET, async (subject) => {
      const { store } = subject;
      const { id, keepsText, rows: filled } = contractTsRowSet(contractTsRowSetId('emptied'));
      const emptied = { ...filled, tsImports: [], tsImportNames: [], tsExports: [] };
      await assertEmptied(
        subject,
        [filled, emptied],
        (rows) => store.writeRowSets(uncoveredRowSetWrite({ id, keepsText, rows })),
        async () => (await store.readRowSets([id], { tables: ['tsFiles', 'tsImports', 'tsImportNames', 'tsExports'] })).get(rowSetIdText(id)) ?? {},
      );
    }),
  },
  {
    ...PRESENCE_CASE,
    run: (open) => withStore(open, WIDE_BUDGET, async (subject) => {
      const [kept, evicted, unwritten] = await evictOneOfTwo(subject, (seed) => contractRowSetId(seed), (...ids) =>
        subject.store.writeRowSets(uncoveredRowSetWrite(...ids.map((id) => contractRowSet(id)))));

      const read = await subject.store.readRowSets([kept, evicted, unwritten], { tables: ['dataFiles'] });
      deepStrictEqual(read, new Map([[rowSetIdText(kept), { dataFiles: contractRowSet(kept).rows.dataFiles }]]), 'a read answered another set than the one row set the ledger holds');

      // contractRowSet holds no condition: a request for conditions alone returns no row of it.
      const narrow = await subject.store.readRowSets([kept], { tables: ['dataConditions'] });
      deepStrictEqual(narrow, new Map([[rowSetIdText(kept), { dataConditions: [] }]]), 'a row set with no row in the requested tables was called absent');
    }),
  },
  {
    name: 'a read of a table no instance has is refused, never answered without it',
    mutant: 'leave a table the store does not know out of the answer',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store }) => {
      const id = contractRowSetId('unknown-table');
      await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(id)));
      await rejects(store.readRowSets([id], { tables: ['dataFiles', 'absentTable'] as const }), TypeError, 'a read of an unknown table was answered');
    }),
  },
  {
    name: 'a replaced row set\'s decoded rows are forgotten, so reading it again repeats nothing',
    mutant: 'keep the decode-ledger entry of a replaced row set',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store }) => {
      const id = contractRowSetId('decoded');
      await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(id)));
      await store.readRowSets([id], ALL_TABLES);
      const before = repeatedDecodes();
      await store.readRowSets([id], ALL_TABLES);
      ok(repeatedDecodes() > before, 'a second read of the same row set counted no repeated decode');

      await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(id)));
      const afterWrite = repeatedDecodes();
      await store.readRowSets([id], ALL_TABLES);

      strictEqual(repeatedDecodes(), afterWrite, 'a read after the row set was replaced counted its rows as repeated');
    }),
  },
];
