/**
 * The storage seam's own contract: the scope split, the projection split, the
 * shape digest, and identifier quoting.
 *
 * No backend is involved. What is being pinned here is that the *interface*
 * derives everything from the registry — so a new table joins the right
 * bundle, and a schema edit moves the digest, without anyone editing a second
 * list.
 */

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { scalarColumn } from '../src/projection/column-kinds.js';
import { isProjectionTable, storedRelationSpecs } from '../src/projection/derived-table-registry.js';
import { MAP_ROW_SET_TABLES } from '../src/projection/map-row-sets.js';
import type { Projection } from '../src/projection/projection.js';
import { quoteIdentifier } from '../src/projection/sql-identifiers.js';
import { BLOB_BYTE_MEASURE, STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, type BookkeepingTable, type StoreBookkeepingTables, type StoredRowLayout } from '../src/projection/store-bookkeeping.js';
import { projectionShapeDigest, projectionStoreDirectoryName, shapeDigestOf, splitProjectionByScope, STORED_REDUCE_DOCUMENTS, STORED_REDUCE_RELATIONS, storedReduceSpecs } from '../src/projection/store.js';
import { PROJECTION_TABLES, type ProjectionTableName } from '../src/projection/table-registry.js';
import { BlobRowSchema } from '../src/schemas/projection-blobs.js';
import { DataFileRowSchema, DataNodeRowSchema } from '../src/schemas/projection-data.js';
import { HarnessBlobFactsRowSchema } from '../src/schemas/projection-harness.js';

/** The specifier both the digest harness and the no-constant test reach for. */
const TABLE_REGISTRY_MODULE = '../src/projection/table-registry.js';

/** The module declaring the store's bookkeeping tables. */
const BOOKKEEPING_MODULE = '../src/projection/store-bookkeeping.js';

/** Every projection table's registry entry, in declaration order, from the one list. */
const PROJECTION_SPECS = storedRelationSpecs().filter(isProjectionTable);

/**
 * Every table that declares a `contextColumn`, and the column it declares.
 *
 * Transcribed rather than derived, because this list is the *decision*: it says
 * which tables a stored extent can be cut along, and therefore what a write
 * replaces and what a read is allowed to take. Deriving it from the registry
 * would restate the registry and assert nothing.
 */
const EXPECTED_CONTEXT_COLUMNS: Partial<Record<ProjectionTableName, string>> = {
  resourceRealizations: 'extentId',
  resourceExtents: 'extentId',
  realizationConditions: 'extentId',
  resolutionContexts: 'contextId',
  zoneProvenance: 'contextId',
};

/** An empty projection — every table, no rows. */
function emptyProjection(): Projection {
  const tables: Record<string, readonly unknown[]> = {};
  for (const spec of PROJECTION_SPECS) {
    tables[spec.key] = [];
  }
  return tables as unknown as Projection;
}

/**
 * The registry with one table's `contextColumn` or `partitionColumn` rewritten,
 * or removed.
 *
 * Every other fact — schema object, primary key, scope, SQL name, declaration
 * order — is the real registry's, so a digest that moves under this moved
 * because of that one column declaration and nothing else.
 *
 * @param table - Which table to perturb
 * @param field - Which column declaration to perturb
 * @param column - The column to declare, or `undefined` to declare none
 * @returns A registry-shaped object for the mock to serve
 */
function registryWithColumn(
  table: ProjectionTableName,
  field: 'contextColumn' | 'partitionColumn',
  column: string | undefined,
): Record<string, unknown> {
  const spec: Record<string, unknown> = { ...PROJECTION_TABLES[table] };
  if (column === undefined) {
    // The absent key, not a key holding `undefined` — `exactOptionalPropertyTypes`
    // makes those different values, and "this table declares no such column" is
    // the absence.
    delete spec[field];
  } else {
    spec[field] = column;
  }
  return { ...PROJECTION_TABLES, [table]: spec };
}

/**
 * Take the digest of a hypothetical registry.
 *
 * The digest memoizes per module instance and reads the registry through an
 * import, so the only way to ask "what would this registry hash to" is to reset
 * the module graph, serve the perturbed registry, and re-import `store.js`. The
 * control case below hands back the *real* registry through the same machinery,
 * which is what makes a difference attributable to the perturbation rather than
 * to the mocking.
 *
 * @param tables - The registry the fresh `store.js` should read
 * @returns That registry's shape digest
 */
async function digestUnderRegistry(tables: Record<string, unknown>): Promise<string> {
  vi.resetModules();
  vi.doMock(TABLE_REGISTRY_MODULE, async () => ({
    // Everything else the module exports passes straight through: only the
    // registry itself is being asked a hypothetical question.
    ...(await vi.importActual<Record<string, unknown>>(TABLE_REGISTRY_MODULE)),
    PROJECTION_TABLES: tables,
  }));
  try {
    const { projectionShapeDigest: digestOf } = await import('../src/projection/store.js');
    return digestOf();
  } finally {
    vi.doUnmock(TABLE_REGISTRY_MODULE);
    vi.resetModules();
  }
}

describe('table scopes', () => {
  it('declares a scope for every table', () => {
    for (const spec of PROJECTION_SPECS) {
      expect(['blob', 'extent'], spec.name).toContain(spec.scope);
    }
  });

  it('scopes exactly the blob-keyed tables to blob', () => {
    const blobScoped = PROJECTION_SPECS
      .filter((spec) => spec.scope === 'blob')
      .map((spec) => spec.key);
    expect(blobScoped).toEqual([
      'blobs',
      'blobReferences',
      'blobSections',
      'blobConditions',
      'harnessBlobFacts',
      'harnessBlobImports',
      'skillTextFacts',
      'skillTextMatches',
    ]);
  });

  it('scopes every table that names an extent or a root to extent', () => {
    const extentScoped = PROJECTION_SPECS
      .filter((spec) => spec.scope === 'extent')
      .map((spec) => spec.key);
    expect(extentScoped).toEqual([
      'roots', 'resources', 'resourceRealizations', 'resourceExtents',
      'resourceTags', 'realizationConditions', 'claudeRulePatterns', 'resolutionContexts',
      'zoneProvenance',
    ]);
  });
});

describe('context columns', () => {
  it('declares one on exactly the five divisible tables, and the expected column on each', () => {
    // What makes a stored extent divisible. A table that quietly gained a
    // context column would start being *replaced* per-context by a write that
    // used to merge it by primary key; one that lost its column would have its
    // whole key range replaced by the narrowest run that touched the tree.
    const declared = Object.fromEntries(
      PROJECTION_SPECS
        .filter((spec) => spec.contextColumn !== undefined)
        .map((spec) => [spec.key, spec.contextColumn]),
    );

    expect(declared).toEqual(EXPECTED_CONTEXT_COLUMNS);
  });

  it('leaves exactly roots, resources, resourceTags and claudeRulePatterns without one', () => {
    // These four are facts about the tree or about an identity, not about one
    // extent's view of it, so they are merged by primary key and reconstructed
    // by reachability on read (see `store-hydration.ts`). A fifth name
    // appearing here means some table lost the partitioning a write depends on.
    const contextLess = PROJECTION_SPECS
      .filter((spec) => spec.scope === 'extent' && spec.contextColumn === undefined)
      .map((spec) => spec.key);

    expect(contextLess).toEqual(['roots', 'resources', 'resourceTags', 'claudeRulePatterns']);
  });
});

describe('splitProjectionByScope', () => {
  it('sends every table to exactly one half', () => {
    const { blobs, extent } = splitProjectionByScope(emptyProjection());
    const blobKeys = Object.keys(blobs);
    const extentKeys = Object.keys(extent);

    const byName = (left: string, right: string): number => left.localeCompare(right);
    expect([...blobKeys, ...extentKeys].sort(byName)).toEqual(PROJECTION_SPECS.map((spec) => spec.key).sort(byName));
    expect(blobKeys.filter((key) => extentKeys.includes(key))).toEqual([]);
  });

  it('carries the rows through rather than copying them', () => {
    const projection = emptyProjection();
    const { blobs, extent } = splitProjectionByScope(projection);

    expect(blobs.blobs).toBe(projection.blobs);
    expect(extent.roots).toBe(projection.roots);
  });
});

describe('projectionShapeDigest', () => {
  it('is twelve lowercase hex digits', () => {
    expect(projectionShapeDigest()).toMatch(/^[\da-f]{12}$/u);
  });

  it('is stable within a process, so a store path does not move under it', () => {
    expect(projectionShapeDigest()).toBe(projectionShapeDigest());
  });

  it('is derived rather than declared — no constant to bump', async () => {
    // The guard this replaces was a hand-bumped `PROJECTION_SCHEMA_VERSION`.
    // If one comes back, it will be findable by name; the digest never is.
    const source = await import('../src/projection/store.js');
    expect(Object.keys(source)).not.toContain('PROJECTION_SCHEMA_VERSION');
  });

  it('is unmoved when the real registry is served back through the mock, so the harness itself proves nothing', () => {
    // The control for the two cases below. Resetting the module graph and
    // re-importing `store.js` is machinery, and machinery that moved the digest
    // on its own would make every "it moves" assertion below vacuous.
    return expect(digestUnderRegistry({ ...PROJECTION_TABLES })).resolves.toBe(projectionShapeDigest());
  });

  it('moves when a row schema gains a column, which is the ONLY thing making a new column safe to add', async () => {
    // This repository prohibits hand-maintained version constants, so nothing
    // gets bumped when a column is added — the store simply has to land in a
    // different directory, or a build written before the column is read back by
    // a build that expects it. The three decode columns
    // (`encoding`/`encodingSource`/`replacementCharacters`) are the live case:
    // the digest under a `blobs` schema WITHOUT them must differ from the digest
    // this build actually uses.
    const schema = BlobRowSchema.omit({
      encoding: true,
      encodingSource: true,
      replacementCharacters: true,
    });
    const withoutDecodeColumns = await digestUnderRegistry({
      ...PROJECTION_TABLES,
      // The columns follow the schema, as the registry's own `table()` derives them.
      blobs: { ...PROJECTION_TABLES.blobs, schema, columns: Object.keys(schema.shape) },
    });

    expect(withoutDecodeColumns).not.toBe(projectionShapeDigest());
  });

  it('moves across the harness tables, so a store written before them is never served after', async () => {
    // The registry without `harness_blob_facts` and `harness_blob_imports`. A
    // warm store from that build holds no harness facts at all — hydrated here,
    // every reached memory file would be a HarnessFactsAbsentError. A different
    // digest is a different directory, so that store is simply cold.
    const before = Object.fromEntries(
      PROJECTION_SPECS.filter((spec) => spec.key !== 'harnessBlobFacts' && spec.key !== 'harnessBlobImports').map((spec) => [spec.key, spec]),
    );
    const beforeHarnessTables = await digestUnderRegistry(before);

    expect(beforeHarnessTables).not.toBe(projectionShapeDigest());
  });

  it('moves across `harness_blob_facts.paths`, so a store whose rows carry no harness-read `paths:` is never served after', async () => {
    // A warm store from before the column hydrates every facts row with
    // `paths` undefined — every rule and every scoped import would read as
    // unscoped and be charged at launch. The digest must send it cold.
    const schema = HarnessBlobFactsRowSchema.omit({ paths: true });
    const beforePaths = await digestUnderRegistry({
      ...PROJECTION_TABLES,
      harnessBlobFacts: { ...PROJECTION_TABLES.harnessBlobFacts, schema, columns: Object.keys(schema.shape) },
    });

    expect(beforePaths).not.toBe(projectionShapeDigest());
  });

  it('moves when a table declares a DIFFERENT contextColumn', async () => {
    // The column decides what a write replaces. Rows already filed under one
    // partitioning survive a write that partitions differently, so a store
    // written before the change and read after it holds rows this build would
    // never have kept — and nothing in the rows themselves says so. Sharing a
    // directory across the change is the failure; a different digit in the path
    // is the whole prevention.
    const moved = await digestUnderRegistry(registryWithColumn('resourceRealizations', 'contextColumn', 'resourceId'));

    expect(moved).not.toBe(projectionShapeDigest());
  });

  it('moves when a table stops declaring a contextColumn at all', async () => {
    // The other direction, and not the same edit: dropping the column turns a
    // per-context replace into a whole-key-range replace, which is how the
    // narrow run silently deletes the broad run's closure extents.
    const dropped = await digestUnderRegistry(registryWithColumn('resourceRealizations', 'contextColumn', undefined));

    expect(dropped).not.toBe(projectionShapeDigest());
  });

  it('moves when a harness table declares a DIFFERENT partitionColumn', async () => {
    // The partition column decides which rows a lazy harness write replaces, the
    // same way `contextColumn` does for an extent write: a store partitioned on
    // one column and read by a build partitioning on another keeps rows this
    // build would have replaced.
    const moved = await digestUnderRegistry(registryWithColumn('harnessBlobFacts', 'partitionColumn', 'blob'));

    expect(moved).not.toBe(projectionShapeDigest());
  });

  it('moves when a harness table stops declaring a partitionColumn', async () => {
    const dropped = await digestUnderRegistry(registryWithColumn('harnessBlobImports', 'partitionColumn', undefined));

    expect(dropped).not.toBe(projectionShapeDigest());
  });
});

/**
 * The declaration with one `blob_keys` column replaced.
 *
 * @param column - Which column
 * @param replacement - What it becomes
 * @returns The perturbed declaration
 */
function withBlobKeysColumn(column: string, replacement: { name: string; type: 'TEXT' | 'INTEGER' }): StoreBookkeepingTables {
  const { blobKeys } = STORE_BOOKKEEPING_TABLES;
  return {
    ...STORE_BOOKKEEPING_TABLES,
    blobKeys: { ...blobKeys, columns: blobKeys.columns.map((each) => (each.name === column ? replacement : each)) },
  };
}

/**
 * The store directory a build with another bookkeeping declaration would open, asked as
 * {@link digestUnderRegistry} asks: the module graph is reset and `store.js` read afresh.
 *
 * @param tables - The declaration that build holds
 * @returns Its store directory's name
 */
async function directoryUnderBookkeeping(tables: StoreBookkeepingTables): Promise<string> {
  vi.resetModules();
  vi.doMock(BOOKKEEPING_MODULE, async () => ({
    ...(await vi.importActual<Record<string, unknown>>(BOOKKEEPING_MODULE)),
    STORE_BOOKKEEPING_TABLES: tables,
  }));
  try {
    const { projectionStoreDirectoryName: directoryOf } = await import('../src/projection/store.js');
    return directoryOf();
  } finally {
    vi.doUnmock(BOOKKEEPING_MODULE);
    vi.resetModules();
  }
}

/** Every table a store holds rows in: the registries' and those of the adopter's maps. */
const everyStoredSpec = (): Parameters<typeof shapeDigestOf>[0] => [...storedRelationSpecs(), ...Object.values(MAP_ROW_SET_TABLES)];

describe('shapeDigestOf: the store bookkeeping tables are part of the shape', () => {
  // What lets each case below hold a changed declaration against `projectionShapeDigest`, which is computed once.
  it('is what projectionShapeDigest memoizes for the stored relations and the bookkeeping declaration', () => {
    expect(shapeDigestOf(everyStoredSpec(), STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).toBe(projectionShapeDigest());
  });

  it('moves when a bookkeeping column changes its type', () => {
    expect(shapeDigestOf(everyStoredSpec(), withBlobKeysColumn('bytes', { name: 'bytes', type: 'TEXT' }), STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS))
      .not.toBe(projectionShapeDigest());
  });

  it('moves when a bookkeeping column is renamed', () => {
    expect(shapeDigestOf(everyStoredSpec(), withBlobKeysColumn('bytes', { name: 'byteCount', type: 'INTEGER' }), STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS))
      .not.toBe(projectionShapeDigest());
  });

  it.each((['blobKeys', 'rowSetKeys'] as const).flatMap((ledger) => {
    const changes: [string, Partial<BookkeepingTable>][] = [
      ['key', { primaryKey: ['contentKey', 'variant'] }],
      ['identity', { unique: ['contentKey', 'variant'] }],
      ['numbering', { autoIncrement: false }],
    ];
    return changes.map(([what, change]) => [ledger, what, change] as const);
  }))('moves when the %s ledger\'s %s changes', (ledger, _, change) => {
    const bookkeeping = { ...STORE_BOOKKEEPING_TABLES, [ledger]: { ...STORE_BOOKKEEPING_TABLES[ledger], ...change } };
    expect(shapeDigestOf(everyStoredSpec(), bookkeeping, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it.each((Object.keys(STORED_ROW_LAYOUTS) as (keyof typeof STORED_ROW_LAYOUTS)[]).flatMap((tier) => {
    const { leading, inLedger, key, withoutRowid } = STORED_ROW_LAYOUTS[tier];
    const changes: [string, Partial<StoredRowLayout>][] = [
      ['a leading column', { leading: [...leading, { name: 'extra', type: 'TEXT' }] }],
      ['a column left to the ledger', { inLedger: { ...inLedger, extra: 'extra' } }],
      ['the key', { key: key === 'leading' ? 'leading-then-own' : 'leading' }],
      ['the rowid', { withoutRowid: !withoutRowid }],
    ];
    return changes.map(([what, change]) => [tier, what, change] as const);
  }))('moves when the %s tier\'s row layout changes %s', (tier, _, change) => {
    const layouts = { ...STORED_ROW_LAYOUTS, [tier]: { ...STORED_ROW_LAYOUTS[tier], ...change } };
    expect(shapeDigestOf(everyStoredSpec(), STORE_BOOKKEEPING_TABLES, layouts, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it('names the same store directory for the real declaration through the mock: the control of the next cases', async () => {
    expect(await directoryUnderBookkeeping(STORE_BOOKKEEPING_TABLES)).toBe(projectionStoreDirectoryName());
  });

  it.each(['blobKeys', 'rowSetKeys'] as const)('names another store directory for a build whose %s ledger has no number, so an old store is never opened', async (name) => {
    const ledger = STORE_BOOKKEEPING_TABLES[name];
    const textKeyed = {
      ...STORE_BOOKKEEPING_TABLES,
      [name]: { ...ledger, columns: ledger.columns.slice(1), primaryKey: ledger.unique, autoIncrement: false, unique: [] },
    };
    expect(await directoryUnderBookkeeping(textKeyed)).not.toBe(projectionStoreDirectoryName());
  });

  // `blob_keys.bytes` is recorded in this measure, so a store written under one
  // measure and budgeted under another would evict by a sum of two units.
  it.each([
    ['a number', { ...BLOB_BYTE_MEASURE, numberBytes: 4 }],
    ['a null', { ...BLOB_BYTE_MEASURE, nullBytes: 1 }],
    ['a string', { ...BLOB_BYTE_MEASURE, stringEncoding: 'utf16le' as const }],
  ])('moves when the byte measure of %s changes', (_, measure) => {
    expect(shapeDigestOf(everyStoredSpec(), STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, measure, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });
});

/**
 * The stored relations with one row-set table's spec replaced.
 *
 * @param name - The table's SQL name
 * @param perturb - What to change in its spec
 * @returns The perturbed list, every other spec the real one
 */
function withRowSetSpec(name: string, perturb: Record<string, unknown>): ReturnType<typeof everyStoredSpec> {
  return everyStoredSpec().map((spec) => (spec.name === name ? { ...spec, ...perturb } as typeof spec : spec));
}

describe('shapeDigestOf: the row-set tables are part of the shape', () => {
  it('folds the row-set tables at all, so a store from before them is never served after', () => {
    const projectionOnly = storedRelationSpecs().filter((spec) => spec.kind === 'projection');
    expect(shapeDigestOf(projectionOnly, STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it.each([
    ['the head moves to another table', 'data__files', { head: false }],
    ['a second table claims the head', 'data__nodes', { head: true }],
    ['a table moves to another instance', 'data__nodes', { instance: 'yaml' }],
    ['a primary key changes', 'data__nodes', { primaryKey: ['blob', 'variant', 'ordinal'] }],
    ['the variants change', 'data__files', { variants: ['json'] }],
    ['the key of the maps\' rows changes', 'map_rows', { primaryKey: ['blob', 'variant', 'seq'] }],
  ])('moves when %s', (_, name, perturb) => {
    expect(shapeDigestOf(withRowSetSpec(name, perturb), STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it('moves when a row-set row schema gains a column', () => {
    const schema = DataFileRowSchema.extend({ extra: z.string() });
    const perturbed = withRowSetSpec('data__files', { schema, columns: Object.keys(schema.shape) });
    expect(shapeDigestOf(perturbed, STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it('moves when a scalar column names other companions, which the JSON Schema of its union cannot see', () => {
    const value = scalarColumn({ type: 'type', lexeme: 'pointer' });
    const schema = DataNodeRowSchema.extend({ value });
    const perturbed = withRowSetSpec('data__nodes', { schema });
    expect(shapeDigestOf(perturbed, STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });
});

describe('quoteIdentifier', () => {
  it.each([
    ['blob_sections', '"blob_sections"'],
    ['we"ird', '"we""ird"'],
    ['"; DROP TABLE blobs; --', '"""; DROP TABLE blobs; --"'],
    ['', '""'],
  ])('quotes %j as %j', (input, expected) => {
    expect(quoteIdentifier(input)).toBe(expected);
  });
});

describe('shapeDigestOf: the reduce tier is part of the shape', () => {
  it('folds the stored reduce relations at all, so a store from before them is never served after', () => {
    expect(shapeDigestOf(everyStoredSpec(), STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, [], STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it('moves when a stored relation gains a column', () => {
    const [first, ...rest] = storedReduceSpecs();
    if (first === undefined) throw new Error('no stored reduce relation');
    const widened = { ...first, columns: [...first.columns, 'extra'], schema: (first.schema as z.ZodObject).extend({ extra: z.string() }) };
    expect(shapeDigestOf(everyStoredSpec(), STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, [widened, ...rest], STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it('moves when a reduce ledger column is renamed', () => {
    const { reduceKeys } = STORE_BOOKKEEPING_TABLES;
    const renamed = { ...STORE_BOOKKEEPING_TABLES, reduceKeys: { ...reduceKeys, columns: reduceKeys.columns.map((each) => (each.name === 'anchor' ? { ...each, name: 'origin' } : each)) } };
    expect(shapeDigestOf(everyStoredSpec(), renamed, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it('moves when the reduce ledger loses its lookup index', () => {
    const { reduceKeys } = STORE_BOOKKEEPING_TABLES;
    const bare = { ...STORE_BOOKKEEPING_TABLES, reduceKeys: { ...reduceKeys, indexes: [] } };
    expect(shapeDigestOf(everyStoredSpec(), bare, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS)).not.toBe(projectionShapeDigest());
  });

  it.each(Object.keys(STORED_REDUCE_DOCUMENTS))('moves when the %s document schema gains a field', (name) => {
    const documents = { ...STORED_REDUCE_DOCUMENTS, [name]: z.strictObject({ extra: z.string() }) };
    expect(shapeDigestOf(everyStoredSpec(), STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), documents)).not.toBe(projectionShapeDigest());
  });

  it('keeps a document schema for every reduce the tier stores', () => {
    expect(Object.keys(STORED_REDUCE_DOCUMENTS)).toEqual(Object.keys(STORED_REDUCE_RELATIONS));
  });

  it('keeps no root column in any stored reduce relation', () => {
    expect(storedReduceSpecs().filter((spec) => spec.columns.includes('root'))).toStrictEqual([]);
    expect(storedReduceSpecs().map((spec) => spec.name)).toEqual(Object.values(STORED_REDUCE_RELATIONS).flat().map((name) => `stored_${name}`));
  });
});
