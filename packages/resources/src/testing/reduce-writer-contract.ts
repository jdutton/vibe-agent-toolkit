/**
 * The reduce tier's writer contract, written once and run against every {@link FactStore}: the
 * SQLite store and the test double alike, the reduce tier's twin of the row-set writer contract.
 *
 * Framework-free: each case is a plain async function that throws an `AssertionError` on failure,
 * and each suite registers them with its own runner.
 *
 * The rule under test (`FactStore.writeReduces`): a write files each answer's rows, document and
 * ledger row together; a key already in the ledger is the same answer, so it inserts nothing and is
 * re-stamped, unless the write replaces it; every held key is re-stamped and never evicted by the write; the tier is then evicted
 * past its budget, oldest subject first and whole.
 *
 * Every case names the mutant it was proved red with: a writer that breaks the one rule the case pins.
 */

import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict';

import { compareCodeUnits, forEachInOrder } from '@vibe-agent-toolkit/utils';

import { isStoredRowsEvicted } from '../projection/query-projection.js';
import { reduceSubjectText, type FactStore, type ReduceSubjectId, type ReduceWrite } from '../projection/store.js';
import type { RootlessRows } from '../schemas/stored-reduce.js';

import { budgetLeaving } from './writer-contract-shared.js';

/** One store under the contract, and what the port does not offer. */
export interface ReduceWriterContractSubject {
  readonly store: FactStore;
  /**
   * Evict one stored answer as the store's own eviction does: its rows in every table, its
   * document and its ledger row, together.
   *
   * @param key - The answer's key
   */
  evict(key: string): Promise<void>;
  /** The reduce ledger as the store holds it: each tracked key and the bytes it records. */
  ledgerBytes(): Promise<Readonly<Record<string, number>>>;
  /**
   * The bytes of each key's STORED rows, calls and document, measured from them and not from the
   * ledger: what the ledger must equal.
   */
  storedBytes(): Promise<Readonly<Record<string, number>>>;
}

/** Open a fresh, empty store whose reduce tier is kept within `reduceTierBudgetBytes`. */
export type ReduceWriterContractFactory = (options: { readonly reduceTierBudgetBytes: number }) => Promise<ReduceWriterContractSubject>;

/** One case of the contract. */
export interface ReduceWriterContractCase {
  /** The rule, as a test name. */
  readonly name: string;
  /** The writer change that turns this case red. */
  readonly mutant: string;
  /** Run the case against a fresh store; throws on failure. */
  run(open: ReduceWriterContractFactory): Promise<void>;
}

/** A budget no case crosses unless it means to. */
const WIDE_BUDGET = 1_000_000_000;

/** The relation every case reads. */
const FILES = 'ts_program_files';

/**
 * A subject the contract writes: a `tsResolve` subject of `config`, anchored at `anchor`.
 *
 * @param config - The config path
 * @param anchor - Its anchor
 * @returns The subject
 */
export function contractReduceSubject(config: string, anchor = 'anchor-a'): ReduceSubjectId {
  return { reduce: 'tsResolve', subject: config, anchor };
}

/**
 * Rows for one contract answer: two `ts_program_files` rows in an order the key order would reverse
 * (`z` before `a`), and one `ts_import_targets` row.
 *
 * @param config - The config path
 * @param tag - Distinguishes one answer's rows from another's
 * @returns The rows, without `root`
 */
export function contractReduceRows(config: string, tag: string): RootlessRows<'ts_program_files' | 'ts_import_targets'> {
  return {
    ts_program_files: [
      { config, path: `z-${tag}.ts`, distance: 0, reachedOnly: false },
      { config, path: `a-${tag}.ts`, distance: 0, reachedOnly: false },
    ],
    ts_import_targets: [{
      config, path: `z-${tag}.ts`, ordinal: 0, kind: 'import', specifier: `./ref-${tag}`, mode: null, targetKind: 'file', target: `ref-${tag}.ts`, package: null, pathsMatched: false, redirected: false,
    }],
  };
}

/**
 * One answer to file.
 *
 * @param key - The answer's key
 * @param subject - Its subject
 * @param tag - Distinguishes its rows and document
 * @returns The write
 */
export function contractReduceWrite(key: string, subject: ReduceSubjectId, tag = key): ReduceWrite {
  return {
    ...subject,
    key,
    calls: `calls-${tag}`,
    document: JSON.stringify({ path: subject.subject, tag }),
    rows: contractReduceRows(subject.subject, tag),
    replace: false,
  };
}

/** The config the cases mostly answer for. */
const CONFIG_A = 'packages/a/tsconfig.json';

/**
 * The nth equal-sized answer: every one of them measures the same bytes, so a budget of two of them
 * keeps exactly two.
 *
 * @param n - A single digit
 * @returns Its subject and its write
 */
function sizedAnswer(n: number): { readonly subject: ReduceSubjectId; readonly key: string; readonly write: ReduceWrite } {
  const subject = contractReduceSubject(`p${String(n)}/tsconfig.json`);
  const key = `k${String(n)}`;
  return { subject, key, write: contractReduceWrite(key, subject) };
}

/**
 * Open a store, run `body`, and close the store however `body` ends.
 *
 * @param open - The factory
 * @param reduceTierBudgetBytes - The budget
 * @param body - The case
 * @returns What `body` returns
 */
async function withStore<T>(
  open: ReduceWriterContractFactory,
  reduceTierBudgetBytes: number,
  body: (subject: ReduceWriterContractSubject) => Promise<T>,
): Promise<T> {
  const subject = await open({ reduceTierBudgetBytes });
  try {
    return await body(subject);
  } finally {
    await subject.store.close();
  }
}

/**
 * The keys a ledger tracks, sorted.
 *
 * @param ledger - The ledger
 * @returns Its keys in code-unit order
 */
function tracked(ledger: Readonly<Record<string, number>>): readonly string[] {
  return Object.keys(ledger).sort(compareCodeUnits);
}

/**
 * The candidate keys a lookup answers for one subject, in the order answered.
 *
 * @param store - The store
 * @param subject - The subject
 * @param limit - The candidate limit
 * @returns The keys, newest first
 */
async function candidateKeys(store: FactStore, subject: ReduceSubjectId, limit = 8): Promise<readonly string[]> {
  const answer = await store.readReduces([subject], limit);
  return (answer.get(reduceSubjectText(subject)) ?? []).map((candidate) => candidate.key);
}

/**
 * What one answer measures in the store under test: written alone to a fresh store with a wide
 * budget, read off its ledger.
 *
 * @param open - The factory
 * @returns The recorded bytes
 */
function measuredSize(open: ReduceWriterContractFactory): Promise<number> {
  return withStore(open, WIDE_BUDGET, async ({ store, ledgerBytes }) => {
    const probe = sizedAnswer(0);
    await store.writeReduces([probe.write], []);
    const bytes = (await ledgerBytes())[probe.key];
    ok(bytes !== undefined && bytes > 0, `the probe answer recorded ${String(bytes)} bytes`);
    return bytes;
  });
}

/** The writer cases: the write rule, the lookup, then eviction and the per-key reader. */
export const REDUCE_WRITER_CONTRACT: readonly ReduceWriterContractCase[] = [
  {
    name: 'a written answer reads back with its calls, its document and its rows in write order',
    mutant: 'read rows in key order, or return the rows of every relation',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store }) => {
      const subject = contractReduceSubject(CONFIG_A);
      const write = contractReduceWrite('key-a', subject);
      await store.writeReduces([write, contractReduceWrite('key-other', contractReduceSubject('packages/b/tsconfig.json'))], []);

      const candidates = (await store.readReduces([subject], 8)).get(reduceSubjectText(subject));
      deepStrictEqual(candidates, [{ key: 'key-a', calls: write.calls, document: write.document }]);
      const files = (await store.readReducedRows(['key-a'], FILES)).get('key-a');
      deepStrictEqual(files, { [FILES]: write.rows[FILES] }, 'rows did not come back in the order written, alone');
    }),
  },
  {
    name: 'a second write of a held key inserts nothing and re-stamps it',
    mutant: 'replace the rows of a key already in the ledger, or leave its stamp where it was',
    run: async (open: ReduceWriterContractFactory): Promise<void> => {
      const size = await measuredSize(open);
      await withStore(open, budgetLeaving(2 * size), async ({ store, ledgerBytes }) => {
        const [one, two, three] = [sizedAnswer(1), sizedAnswer(2), sizedAnswer(3)];
        await store.writeReduces([one.write], []);
        await store.writeReduces([two.write], []);
        const before = await ledgerBytes();

        // The same key under rows that differ: the key says it is the same answer, so none is inserted.
        await store.writeReduces([{ ...contractReduceWrite(one.key, one.subject, 'changed'), calls: 'calls-changed' }], []);

        deepStrictEqual(await ledgerBytes(), before, 'a second write of a held key changed what the ledger records');
        const rows = (await store.readReducedRows([one.key], FILES)).get(one.key);
        deepStrictEqual(rows, { [FILES]: one.write.rows[FILES] }, 'a second write of a held key replaced its rows');
        // Re-stamped: it is now the newest, so the next write evicts the other one.
        await store.writeReduces([three.write], []);
        deepStrictEqual(tracked(await ledgerBytes()), [one.key, three.key], 'the re-stamped key was not newer than the one written after it');
      });
    },
  },
  {
    name: 'a write that replaces a held key files its own rows and document in place of the held ones, measured anew',
    mutant: 'read replace as a re-stamp, or keep the held rows beside the new ones',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store, ledgerBytes, storedBytes }) => {
      const subject = contractReduceSubject(CONFIG_A);
      await store.writeReduces([contractReduceWrite('key-a', subject, 'held')], []);
      const replacement = { ...contractReduceWrite('key-a', subject, 'replacement-of-another-size'), replace: true };
      await store.writeReduces([replacement], []);

      const candidates = (await store.readReduces([subject], 8)).get(reduceSubjectText(subject));
      deepStrictEqual(candidates, [{ key: 'key-a', calls: replacement.calls, document: replacement.document }], 'the held answer was not replaced');
      const files = (await store.readReducedRows(['key-a'], FILES)).get('key-a');
      deepStrictEqual(files, { [FILES]: replacement.rows[FILES] }, 'the held rows were kept beside the replacement');
      deepStrictEqual(await ledgerBytes(), await storedBytes(), 'the ledger does not measure the replacement');
    }),
  },
  {
    name: 'a lookup returns the newest candidates of its own subject and anchor, newest first, to the limit',
    mutant: 'drop anchor from the lookup, or order by writtenAt alone',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store }) => {
      const subject = contractReduceSubject(CONFIG_A, 'same');
      const elsewhere = contractReduceSubject(CONFIG_A, 'other');
      const keys = Array.from({ length: 9 }, (_, index) => `n${String(index)}`);
      await forEachInOrder(keys, async (key) => {
        await store.writeReduces([contractReduceWrite(key, subject)], []);
      });
      await store.writeReduces([contractReduceWrite('foreign', elsewhere)], []);

      deepStrictEqual(await candidateKeys(store, subject), keys.slice(1).reverse(), 'not the newest eight of the subject, newest first');
      deepStrictEqual(await candidateKeys(store, subject, 3), ['n8', 'n7', 'n6'], 'the limit was not applied');
      deepStrictEqual(await candidateKeys(store, elsewhere), ['foreign'], 'another anchor\'s answer was returned, or its own was not');
    }),
  },
  {
    name: 'a lookup of a subject nothing was written for answers nothing, and an empty lookup reads nothing',
    mutant: 'answer an entry with an empty list for a missing subject',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store }) => {
      const absent = contractReduceSubject('absent/tsconfig.json');
      strictEqual((await store.readReduces([absent], 8)).has(reduceSubjectText(absent)), false);
      strictEqual((await store.readReduces([], 8)).size, 0);
    }),
  },
  {
    name: 'past the budget the oldest subject goes whole, and a key the write holds never goes',
    mutant: 'evict by rows without the ledger, or leave the held keys to the budget',
    run: async (open: ReduceWriterContractFactory): Promise<void> => {
      const size = await measuredSize(open);
      await withStore(open, budgetLeaving(2 * size), async ({ store, ledgerBytes }) => {
        const [oldest, middle, newest] = [sizedAnswer(1), sizedAnswer(2), sizedAnswer(3)];
        await forEachInOrder([oldest, middle, newest], async (answer) => {
          await store.writeReduces([answer.write], []);
        });

        deepStrictEqual(tracked(await ledgerBytes()), [middle.key, newest.key], 'the oldest subject was not the one evicted');
        deepStrictEqual(await candidateKeys(store, oldest.subject), [], 'an evicted subject was still a candidate');
        await rejects(() => store.readReducedRows([oldest.key], FILES), isStoredRowsEvicted, 'an evicted subject still had rows');
        deepStrictEqual((await store.readReducedRows([middle.key], FILES)).get(middle.key), { [FILES]: middle.write.rows[FILES] });
      });
      // Held keys alone pass the budget (one byte): none is evicted.
      await withStore(open, 1, async ({ store, ledgerBytes }) => {
        const [one, two] = [sizedAnswer(1), sizedAnswer(2)];
        await store.writeReduces([one.write, two.write], [one.key, two.key]);
        deepStrictEqual(tracked(await ledgerBytes()), [one.key, two.key], 'a held key was evicted');
      });
    },
  },
  {
    name: 'an eviction goes down to nine tenths of the budget, so the next write evicts nothing',
    mutant: 'evict down to the budget itself, so a full tier evicts on every write',
    run: async (open: ReduceWriterContractFactory): Promise<void> => {
      const size = await measuredSize(open);
      await withStore(open, 3 * size, async ({ store, ledgerBytes }) => {
        const keysAfter: number[] = [];
        await forEachInOrder([1, 2, 3, 4, 5, 6].map((seed) => sizedAnswer(seed)), async (answer) => {
          await store.writeReduces([answer.write], []);
          keysAfter.push(tracked(await ledgerBytes()).length);
        });
        // Three fit exactly and stay; the fourth leaves two, not three, and the fifth fits beside them.
        deepStrictEqual(keysAfter, [1, 2, 3, 2, 3, 2], 'the tier did not evict to nine tenths of its budget');
      });
    },
  },
  {
    name: 'a key a write holds without carrying is re-stamped, so it outlives an older one',
    mutant: 'stamp only the keys a write carries',
    run: async (open: ReduceWriterContractFactory): Promise<void> => {
      const size = await measuredSize(open);
      await withStore(open, budgetLeaving(2 * size), async ({ store, ledgerBytes }) => {
        const [older, newer, later] = [sizedAnswer(1), sizedAnswer(2), sizedAnswer(3)];
        await store.writeReduces([older.write], []);
        await store.writeReduces([newer.write], []);

        await store.writeReduces([later.write], [older.key]);

        deepStrictEqual(tracked(await ledgerBytes()), [older.key, later.key], 'a held key was not made newer than the one written after it');
      });
    },
  },
  {
    name: 'a missing key is an eviction of the reduce tier, naming the keys',
    mutant: 'answer an empty row list for a key the ledger does not hold',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store, evict }) => {
      const subject = contractReduceSubject(CONFIG_A);
      await store.writeReduces([contractReduceWrite('k-kept', subject), contractReduceWrite('k-gone', subject)], []);
      await evict('k-gone');

      await rejects(
        () => store.readReducedRows(['k-kept', 'k-gone', 'k-never'], FILES),
        (error: unknown) => isStoredRowsEvicted(error)
          && error.eviction.tier === 'reduce'
          && error.eviction.relation === FILES
          && [...error.eviction.keys].sort(compareCodeUnits).join(',') === 'k-gone,k-never',
      );
    }),
  },
  {
    name: 'the ledger records the bytes of the rows, calls and document it stored',
    mutant: 'record the bytes of the rows alone, or of the first relation',
    run: (open) => withStore(open, WIDE_BUDGET, async ({ store, ledgerBytes, storedBytes }) => {
      await store.writeReduces([
        contractReduceWrite('k-a', contractReduceSubject('a/tsconfig.json')),
        contractReduceWrite('k-b', contractReduceSubject('b/tsconfig.json')),
      ], []);
      const recorded = await ledgerBytes();
      deepStrictEqual(recorded, await storedBytes());
      ok((recorded['k-a'] ?? 0) > 0);
    }),
  },
];
