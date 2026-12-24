/**
 * The extent tier's contract, written once and run against every {@link FactStore}: the SQLite
 * store and the test double alike, the extent tier's twin of the blob writer contract.
 *
 * Framework-free, like the blob contract: each case is a plain async function that throws an
 * `AssertionError` on failure, and each suite registers them with its own runner
 * (`for (const c of EXTENT_WRITER_CONTRACT) it(c.name, () => c.run(open))`).
 *
 * The rules under test are `FactStore.writeExtent`'s (a write replaces the contexts its rows name
 * and merges the rest) and `FactStore.readExtent`'s (rows in primary-key order, every context, and
 * a tree with rows missing is a miss).
 */

import { deepStrictEqual, strictEqual } from 'node:assert/strict';

import { ALL_EXTENT_REQUEST, type ExtentKey, type ExtentScopedRows, type FactStore } from '../projection/store.js';

/** One store under the contract, and what the port does not offer. */
export interface ExtentWriterContractSubject {
  readonly store: FactStore;
  /**
   * Lose one stored realization of a tree, as a fault would: nothing the store records about the
   * tree changes.
   *
   * @param key - The tree
   */
  loseRealization(key: ExtentKey): Promise<void>;
}

/** Open a fresh, empty store: a new one on every call, sharing nothing with an earlier one. */
export type ExtentWriterContractFactory = () => Promise<ExtentWriterContractSubject>;

/** One case of the contract. */
export interface ExtentWriterContractCase {
  /** The rule, as a test name. */
  readonly name: string;
  /** The change to a store that turns this case red. */
  readonly mutant: string;
  /** Run the case against a fresh store; throws on failure. */
  run(open: ExtentWriterContractFactory): Promise<void>;
}

const TREE: ExtentKey = { rootId: 'root-1', treeHash: 'tree-1' };

/** The two contexts the cases write, in key order. */
const FIRST = 'ctx-a';
const SECOND = 'ctx-b';

/** One context's extent over `names`, each a file with an identity, a membership and a realization, in the order given. */
function extentOf(contextId: string, names: readonly string[], kind = 'filesystem'): ExtentScopedRows {
  return {
    roots: [{ id: 'root-1', path: '/corpus' }],
    resources: names.map((name) => ({ resourceId: `res-${name}`, kind: 'file', origin: 'filesystem', observed: true, fromEnumeration: true, vatId: null })),
    resourceExtents: names.map((name) => ({ resourceId: `res-${name}`, extentId: contextId })),
    resourceRealizations: names.map((name) => ({
      resourceId: `res-${name}`,
      extentId: contextId,
      path: name,
      pathLower: name,
      basenameLower: name,
      dir: '',
      depth: 0,
      ext: '',
      mime: null,
      contentKey: null,
      contentState: 'deferred',
      contentFaultClass: null,
      mtime: null,
      exists: true,
      isDirectory: false,
      gitignored: false,
      isSymlink: false,
      symlinkResolves: null,
    })),
    resourceTags: [],
    realizationConditions: [],
    claudeRulePatterns: [],
    resolutionContexts: [{ contextId, species: 'extent', kind, rootId: 'root-1', extentContextId: null, role: null }],
    zoneProvenance: [],
  };
}

/** A tree's identities, realizations (each with its context) and contexts, as read; `undefined` for a miss. */
async function heldBy(store: FactStore): Promise<{ resources: string[]; realizations: string[]; contexts: string[] } | undefined> {
  const extent = await store.readExtent(TREE, ALL_EXTENT_REQUEST);
  if (extent === undefined) return undefined;
  return {
    resources: extent.resources.map((row) => row.resourceId),
    realizations: extent.resourceRealizations.map((row) => `${row.extentId} ${row.path}`),
    contexts: extent.resolutionContexts.map((row) => `${row.contextId} ${row.kind}`),
  };
}

/** Every rule of the extent tier. */
export const EXTENT_WRITER_CONTRACT: readonly ExtentWriterContractCase[] = [
  {
    name: 'a read answers in primary-key order, whatever order the rows were written in',
    mutant: 'read rows back as written, or order strings by UTF-16 code unit',
    async run(open: ExtentWriterContractFactory): Promise<void> {
      const { store } = await open();
      // The last two sort the other way by UTF-16 code unit than by the bytes stored.
      await store.writeExtent(TREE, extentOf(FIRST, ['\u{1F600}', 'b', '\uFF5E', 'a']));
      const held = await heldBy(store);
      deepStrictEqual(held?.resources, ['res-a', 'res-b', 'res-\uFF5E', 'res-\u{1F600}']);
      deepStrictEqual(held.realizations, [`${FIRST} a`, `${FIRST} b`, `${FIRST} \uFF5E`, `${FIRST} \u{1F600}`]);
    },
  },
  {
    name: 'a write leaves the contexts it does not name, and merges the tables without one by key',
    mutant: 'replace the whole tree on every write',
    async run(open: ExtentWriterContractFactory): Promise<void> {
      const { store } = await open();
      await store.writeExtent(TREE, extentOf(SECOND, ['b', 'c']));
      await store.writeExtent(TREE, extentOf(FIRST, ['a', 'b']));
      deepStrictEqual(await heldBy(store), {
        resources: ['res-a', 'res-b', 'res-c'],
        realizations: [`${FIRST} a`, `${FIRST} b`, `${SECOND} b`, `${SECOND} c`],
        contexts: [`${FIRST} filesystem`, `${SECOND} filesystem`],
      });
    },
  },
  {
    name: 'a write replaces a context it names in every table, the ones it has no rows for included',
    mutant: 'replace a context only in the tables the write has rows for',
    async run(open: ExtentWriterContractFactory): Promise<void> {
      const { store } = await open();
      await store.writeExtent(TREE, extentOf(FIRST, ['a', 'b']));
      await store.writeExtent(TREE, extentOf(FIRST, [], 'closure'));
      const held = await heldBy(store);
      deepStrictEqual(held?.realizations, []);
      deepStrictEqual(held.contexts, [`${FIRST} closure`]);
    },
  },
  {
    name: 'a tree with a row missing is a miss, and is whole again after the next write',
    mutant: 'answer with the rows that are left',
    async run(open: ExtentWriterContractFactory): Promise<void> {
      const { store, loseRealization } = await open();
      const rows = extentOf(FIRST, ['a', 'b']);
      await store.writeExtent(TREE, rows);
      await loseRealization(TREE);
      strictEqual(await heldBy(store), undefined);
      await store.writeExtent(TREE, rows);
      deepStrictEqual((await heldBy(store))?.realizations, [`${FIRST} a`, `${FIRST} b`]);
    },
  },
];
