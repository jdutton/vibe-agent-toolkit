/**
 * Row bundles the store tests write and read back.
 *
 * Deliberately awkward rather than tidy: every value here is one the codec
 * could plausibly lose — `false`, `0`, `''`, a `Date`, a JSON `null`, a nested
 * object, a nullable key column holding null. A fixture of well-behaved strings
 * would pass against a broken codec.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  PROJECTION_TABLES,
  ROW_SET_ID_FIELDS,
  isProjectionTable,
  parseContentKey,
  rowSetIdText,
  storedRelationSpecs,
  storedRowBytes,
  type RowSetId,
  type RowSetIdText,
  type StoredRowSetSpec,
  type BlobScopedRows,
  type ContentKey,
  type CrawlOptions,
  type ExtentScopedRows,
  type FactStore,
  type Projection,
  type RegistryCrawl,
  type ResourceRegistry,
  storedRowSetSpecs,
} from '@vibe-agent-toolkit/resources';
import { testContentKey } from '@vibe-agent-toolkit/resources/testing';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { beforeAll, expect, it, vi } from 'vitest';

import {
  hydrateRunDatabase,
  openProjectionCompileProbe,
  type ProjectionCompileProbe,
  type RunDatabase,
} from '../src/run-database.js';
import { allSpecs } from '../src/schema-sql.js';
import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, openSqliteFactStore } from '../src/store.js';
import type { SqliteResultValue } from '../src/values.js';

/** A `markdown` content key for a fixture, minted by the one test-key helper. */
export function contentKey(seed: string): ContentKey {
  return testContentKey('markdown', seed);
}

/** The row-set ledger as a statement reads it, every field of the identity a column. */
export const ROW_SET_LEDGER = '"row_set_keys" JOIN "row_set_instances" USING ("instanceId")';

/** Every field of a row set's identity, as the select list of a statement over the ledger. */
export const LEDGER_IDENTITY = ROW_SET_ID_FIELDS.map((field) => `"${field}"`).join(', ');

/**
 * A row set's text from its ledger row, its content key parsed and every other field checked rather
 * than asserted: how a suite reading the file keys a ledger row or a row-set row.
 *
 * @param ledger - The ledger row, every field of the identity in it
 * @returns `rowSetIdText` of the row set
 * @throws TypeError When its content key is not one, or it holds a field that is not text
 */
export function storedRowSetText(ledger: Readonly<Record<string, unknown>>): RowSetIdText {
  const field = (name: keyof RowSetId): string => {
    const value = ledger[name];
    if (typeof value !== 'string') throw new TypeError(`a stored row set names no ${name}: ${JSON.stringify(value)}`);
    return value;
  };
  const contentKey = parseContentKey(field('contentKey'));
  if (contentKey === undefined) throw new TypeError(`a stored row set names no content key: ${JSON.stringify(ledger['contentKey'])}`);
  const others = Object.fromEntries(ROW_SET_ID_FIELDS.filter((name) => name !== 'contentKey').map((name) => [name, field(name)])) as unknown as Omit<RowSetId, 'contentKey'>;
  return rowSetIdText({ ...others, contentKey });
}

/**
 * The stored rows of one row-set table, each filed under the row set its number names in the ledger.
 *
 * @param database - A connection to a store file
 * @param spec - The table
 * @returns Each row's row set, as text, and the row as the file holds it, number included
 * @throws TypeError When a row's number names no ledger row of the table's instance: an orphan
 */
export function storedRowSetRows(database: DatabaseSync, spec: StoredRowSetSpec): StoredMemberRow<RowSetIdText>[] {
  const owned = ROW_SET_ID_FIELDS.map((field) => [field, `ledger.${field}`] as const);
  return storedRowsOf(database, spec.name, {
    ledger: `(SELECT * FROM ${ROW_SET_LEDGER})`, number: 'rowSetId', owner: owned.map(([field, as]) => `k."${field}" AS "${as}"`).join(', '), also: ` AND k."instance" = '${spec.instance}'`,
  }).map(({ ledgerKey: _key, ...stored }) => ({
    text: storedRowSetText(Object.fromEntries(owned.map(([field, as]) => [field, stored[as]]))),
    row: Object.fromEntries(Object.entries(stored).filter(([column]) => !column.startsWith('ledger.'))),
  }));
}

/** Each ledger row of the row-set tier as the file holds it, beside its row set. */
function storedKeyRows(database: DatabaseSync): StoredMemberRow<RowSetIdText>[] {
  const texts = new Map(database.prepare(`SELECT ${LEDGER_IDENTITY}, "rowSetId" FROM ${ROW_SET_LEDGER}`).all().map((row) => [row['rowSetId'], storedRowSetText(row)]));
  return database.prepare('SELECT * FROM "row_set_keys"').all().map((row) => ({ text: texts.get(row['rowSetId']) as RowSetIdText, row }));
}

/**
 * The stored rows of one blob-scoped table, each filed under the content key its number names in the ledger.
 *
 * @param database - A connection to a store file
 * @param table - The table's SQL name
 * @returns Each row's content key, and the row as the file holds it, number included
 * @throws TypeError When a row's number names no ledger row: an orphan
 */
export function storedBlobRows(database: DatabaseSync, table: string): StoredMemberRow<ContentKey>[] {
  return storedRowsOf(database, table, { ledger: '"blob_keys"', number: 'blobId', owner: 'NULL AS "ledgerVariant"', also: '' })
    .map(({ ledgerKey, ledgerVariant: _none, ...row }) => {
      const text = typeof ledgerKey === 'string' ? parseContentKey(ledgerKey) : undefined;
      if (text === undefined) throw new TypeError(`a stored row of ${table} names no content key: ${JSON.stringify(ledgerKey)}`);
      return { text, row };
    });
}

/** A second, read-only connection onto the store file in a directory. */
export function openStoreFile(at: string): DatabaseSync {
  return new DatabaseSync(safePath.join(at, 'projection.db'), { readOnly: true });
}

/** Run `use` on a second connection, one that may write, to the store file in a directory. */
export function onStoreFile<T>(at: string, use: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(safePath.join(at, 'projection.db'));
  try {
    return use(database);
  } finally {
    database.close();
  }
}

/** Run `use` on a store in a directory whose row-set tier has a budget of its own, and close it. */
export async function onRowSetStore(directory: string, rowSetTierBudgetBytes: number, use: (store: ReturnType<typeof openSqliteFactStore>) => unknown): Promise<void> {
  const store = openSqliteFactStore({ directory, rowSetTierBudgetBytes, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  try {
    await use(store);
  } finally {
    await store.close();
  }
}

/** `storedRowBytes` summed over each member's stored rows, read from the file. */
export function bytesByMember(at: string, rowsOf: (database: DatabaseSync) => readonly StoredMemberRow<string>[]): Record<string, number> {
  const database = openStoreFile(at);
  try {
    const bytes: Record<string, number> = {};
    for (const { text, row } of rowsOf(database)) bytes[text] = (bytes[text] ?? 0) + storedRowBytes(Object.values(row));
    return bytes;
  } finally {
    database.close();
  }
}

/**
 * The row-set ledger as the file holds it, keyed as `rowSetIdText` keys a row set.
 *
 * @param at - The store directory
 * @returns Each tracked row set's text and its recorded bytes
 */
export function rowSetLedgerBytes(at: string): Record<string, number> {
  const database = openStoreFile(at);
  try {
    const rows = database.prepare(`SELECT ${LEDGER_IDENTITY}, "bytes" FROM ${ROW_SET_LEDGER}`).all() as Record<string, string | number>[];
    return Object.fromEntries(rows.map((row) => [storedRowSetText(row), Number(row['bytes'])]));
  } finally {
    database.close();
  }
}

/**
 * `storedRowBytes` over each row set's ledger row and its stored rows in every row-set table, read from the file.
 *
 * @param at - The store directory
 * @returns Each row set's text and the bytes its key row and rows measure
 */
export function rowSetStoredBytes(at: string): Record<string, number> {
  return bytesByMember(at, (database) => [...storedKeyRows(database), ...storedRowSetSpecs().flatMap((spec) => storedRowSetRows(database, spec))]);
}

/** Every blob-scoped table. */
export function blobSpecs(): ReturnType<typeof allSpecs> {
  return allSpecs().filter(({ scope }) => scope === 'blob');
}

/**
 * The blob ledger as the file holds it.
 *
 * @param at - The store directory
 * @returns Each tracked content key and its recorded bytes
 */
export function blobLedgerBytes(at: string): Record<string, number> {
  const database = openStoreFile(at);
  try {
    const rows = database.prepare('SELECT "contentKey", "bytes" FROM "blob_keys"').all() as { contentKey: string; bytes: number }[];
    return Object.fromEntries(rows.map((row) => [row.contentKey, Number(row.bytes)]));
  } finally {
    database.close();
  }
}

/**
 * The logical bytes of every key's STORED rows, read from the file rather than
 * through the store: what the ledger must equal for every key.
 *
 * @param at - The store directory
 * @returns Per content key, the `storedRowBytes` of its stored rows; a row no ledger row numbers throws
 */
export function blobStoredBytes(at: string): Record<string, number> {
  return bytesByMember(at, (database) => blobSpecs().flatMap((spec) => storedBlobRows(database, spec.name)));
}

/**
 * Open a store under the budgets the CLI passes, none of which a case that asks for this comes near.
 *
 * @param directory - Where the store lives
 * @returns The open store
 */
export function openWideStore(directory: string): FactStore {
  return openSqliteFactStore({
    directory,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
    onTierPastBudget: () => undefined,
  });
}

/**
 * Makes an empty store once for the calling test file: each new store starts from its bytes, for less than making the
 * schema again.
 *
 * @returns Makes a new directory holding an empty store, given under which directory and how it is named
 */
export function emptyStoreDirectories(): (prefix: string) => string {
  let emptyStore: Buffer;
  beforeAll(async () => {
    const at = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-projection-empty-'));
    await openWideStore(at).close();
    emptyStore = readFileSync(safePath.join(at, 'projection.db'));
    rmSync(at, { recursive: true, force: true });
  });
  return (prefix) => {
    const at = mkdtempSync(prefix);
    writeFileSync(safePath.join(at, 'projection.db'), emptyStore);
    return at;
  };
}

/** One stored row as the file holds it, number included, with the ledger member its number names. */
interface StoredMemberRow<Text extends string> {
  readonly text: Text;
  readonly row: Record<string, SqliteResultValue>;
}

/** A table's rows beside the ledger row each one's number names, whose columns are null for an orphan. */
function storedRowsOf(
  database: DatabaseSync,
  table: string,
  tier: { readonly ledger: string; readonly number: string; readonly owner: string; readonly also: string },
): Record<string, SqliteResultValue>[] {
  return database.prepare(
    `SELECT k."contentKey" AS "ledgerKey", ${tier.owner}, r.* FROM "${table}" AS r`
    + ` LEFT JOIN ${tier.ledger} AS k ON k."${tier.number}" = r."${tier.number}"${tier.also}`,
  ).all() as Record<string, SqliteResultValue>[];
}

/**
 * Make every stamp a store's ledger holds an hour older, their order kept: how a case about recency
 * puts writes of one millisecond apart.
 *
 * @param at - The store directory
 * @param ledger - The ledger
 */
export function ageStampsOf(at: string, ledger: 'blob_keys' | 'row_set_keys'): void {
  const database = new DatabaseSync(safePath.join(at, 'projection.db'));
  try {
    database.exec(`UPDATE "${ledger}" SET "writtenAt" = strftime('%Y-%m-%dT%H:%M:%fZ', "writtenAt", '-1 hour')`);
  } finally {
    database.close();
  }
}

/** The first fixture blob's key, named once so tests do not restate it. */
export const FIRST_BLOB = contentKey('a');

/** A second blob, for the tests that need two. */
export const SECOND_BLOB = contentKey('b');

/**
 * Blob-scoped rows for one blob, exercising every column kind.
 *
 * @param key - Which content key the rows are about
 * @returns Every blob-scoped table
 */
export function sampleBlobRows(key: ContentKey = FIRST_BLOB): BlobScopedRows {
  return {
    blobs: [{
      contentKey: key,
      bytes: 0,
      encoding: 'utf-16le',
      encodingSource: 'bom',
      replacementCharacters: 4,
      tokenEstimate: 12,
      frontmatter: { title: 'x', tags: ['a', 'b'], nested: { deep: null } },
      // The frontmatter codec's encoding of the mapping above, as text: a JSON
      // string column, never re-parsed by the store.
      frontmatterValue: '[["o","title","x","tags",[1],"nested",[2]],["a","a","b"],["o","deep",null]]',
      frontmatterError: null,
      frontmatterNotAMapping: false,
      anchors: ['intro', 'usage'],
      wordCount: 3,
      proseCodeUnits: 2,
      codeBlockCodeUnits: 0,
      linkCount: 1,
      headingCount: 1,
      sectionCount: 1,
      findingCount: 0,
    }],
    blobReferences: [{
      blob: key,
      ordinal: 0,
      rawRef: './other.md',
      text: null,
      line: 1,
      column: null,
      startOffset: 0,
      endOffset: 11,
      astIndex: 0,
      syntacticForm: 'markdown-link',
      hasExtension: true,
      leadingAt: false,
      slashCount: 1,
      variableExpansion: null,
      inCodeSpan: false,
      inFence: false,
    }],
    blobSections: [{
      blob: key,
      ordinal: 0,
      depth: 1,
      title: 'Heading',
      slug: 'heading',
      slugOccurrence: 0,
      parentOrdinal: null,
      lineStart: 1,
      lineEnd: 2,
      bytes: 9,
      tokens: 2,
    }],
    // `line: null` is the case a nullable primary-key column makes interesting:
    // SQLite's unique index treats two NULLs as distinct, so a store relying on
    // a conflict clause would accumulate duplicates of exactly this row.
    blobConditions: [{
      blob: key,
      code: 'PARSE_ODDITY',
      ordinal: 0,
      severity: 'info',
      message: '',
      line: null,
    }],
    harnessBlobFacts: [{
      blob: key,
      harness: 'claude-code',
      injectedBytes: 48,
      injectedTokens: 12,
      paths: ['src/**', 'docs/*.md'],
    }],
    harnessBlobImports: [{
      blob: key,
      harness: 'claude-code',
      ordinal: 0,
      rawRef: String.raw`@my\ other.md#top`,
      target: 'my other.md',
      line: 1,
    }],
    // A markdown blob carries exactly one facts row; the CR in `h1` and
    // `matchText` is a CRLF file's, kept raw.
    skillTextFacts: [{ blob: key, lineCount: 3, h1: 'Heading\r', frontmatterFence: 'none', matchCount: 1, held: true }],
    skillTextMatches: [{
      blob: key,
      ordinal: 0,
      family: 'timeSensitive',
      patternId: 'as-of-month',
      line: 2,
      matchText: 'as of March 2024',
      loneSurrogates: null,
    }],
  };
}

/**
 * Extent-scoped rows for one tree, exercising every column kind.
 *
 * @param rootId - The root these rows belong to
 * @returns The nine extent-scoped tables
 */
/**
 * One `resourceRealizations` row, varying only the three fields a caller cares
 * about and pinning the rest.
 *
 * Extracted because two suites were spelling the same row out in full — this
 * module's fixed sample and `store.test.ts`'s per-context builder — and every
 * column restated twice is another chance for the two to drift into describing
 * different rows while both look plausible. Deliberately not numbered: the
 * column count moves (`mime` was added after this was written) and a stale count
 * in a docstring is a claim a reader has to disprove.
 *
 * @param fields - The identity, the context, and the path this row realizes
 * @param fields.resourceId - The identity the row realizes
 * @param fields.extentId - The context it belongs to
 * @param fields.path - Root-relative, forward-slashed
 * @returns The row
 */
export function realizationRow(fields: {
  resourceId: string;
  extentId: string;
  path: string;
}): ExtentScopedRows['resourceRealizations'][number] {
  return {
    resourceId: fields.resourceId,
    extentId: fields.extentId,
    path: fields.path,
    pathLower: fields.path,
    basenameLower: 'a.md',
    dir: 'docs',
    depth: 1,
    ext: '.md',
    // Pinned alongside `ext`: these rows are markdown paths, so this is the type
    // a real population would record rather than a filler.
    mime: 'text/markdown',
    contentKey: FIRST_BLOB,
    contentState: 'keyed',
    contentFaultClass: null,
    mtime: new Date('2026-08-18T12:34:56.789Z'),
    exists: true,
    isDirectory: false,
    gitignored: false,
    isSymlink: false,
    symlinkResolves: null,
  };
}

export function sampleExtentRows(rootId = 'root-1'): ExtentScopedRows {
  return {
    roots: [{ id: rootId, path: '/corpus' }],
    resources: [{
      resourceId: 'res-1',
      kind: 'file',
      origin: 'filesystem',
      observed: true,
      fromEnumeration: false,
      vatId: null,
    }],
    resourceRealizations: [
      realizationRow({ resourceId: 'res-1', extentId: 'ext-1', path: 'docs/a.md' }),
    ],
    resourceExtents: [{ resourceId: 'res-1', extentId: 'ext-1' }],
    resourceTags: [{ resourceId: 'res-1', tag: 'kind', value: null, source: 'filename' }],
    realizationConditions: [{
      extentId: 'ext-1',
      path: 'docs/a.md',
      code: 'REALIZATION_PATH_COLLISION',
      severity: 'warning',
      message: 'collided',
      resourceId: null,
      sourcePath: null,
      sourceLine: null,
      sourceRef: null,
      targetExists: null,
      matchedPattern: null,
      matchedPayload: null,
      targetFaultClass: null,
    }],
    claudeRulePatterns: [{
      resourceId: 'res-1',
      ordinal: 0,
      pattern: 'docs/**',
      literalPrefix: 'docs',
      witnessPath: 'docs/a.md',
      status: 'matched',
    }],
    resolutionContexts: [{
      contextId: 'ext-1',
      species: 'extent',
      kind: 'filesystem',
      rootId,
      extentContextId: null,
      role: null,
    }],
    zoneProvenance: [{
      contextId: 'ext-1',
      contributorId: 'filesystem',
      parameterSet: { include: ['**/*.md'], depth: 0 },
      extentDigest: 'digest-1',
    }],
  };
}

/**
 * A blob the derivation stage **declined to parse**: a `blob_conditions` row and
 * no `blobs` row at all.
 *
 * This is what every binary file in a corpus produces — `blob-population.ts`
 * sniffs a NUL byte, records `BLOB_NOT_TEXT` and returns before any `blobs` row
 * is emitted — and the same shape `BLOB_UNREADABLE` and `BLOB_CONTENT_CHANGED`
 * produce, neither of which *could* carry a `blobs` row, because there are no
 * trustworthy bytes to measure. `FactStore.readBlobFacts` states the rule
 * this fixture stands for: a key is held when it has a `blobs` row **or** a
 * `blobConditions` row.
 *
 * A fixture of well-formed blobs cannot exercise it, which is precisely how a
 * store that rejected this shape outright shipped green.
 *
 * @param key - Which content key the condition is about
 * @returns The four blob-scoped tables, three of them empty
 */
export function declinedBlobRows(key: ContentKey = FIRST_BLOB): BlobScopedRows {
  return {
    blobs: [],
    blobReferences: [],
    blobSections: [],
    blobConditions: [{
      blob: key,
      code: 'BLOB_NOT_TEXT',
      ordinal: 0,
      severity: 'warning',
      message: 'contains a NUL byte, so no parser was run over it',
      line: null,
    }],
    harnessBlobFacts: [],
    harnessBlobImports: [],
    skillTextFacts: [],
    skillTextMatches: [],
  };
}

/**
 * One run's whole projection: {@link sampleBlobRows} and {@link sampleExtentRows}
 * as the single value a run database is opened over.
 *
 * @param blobKeys - Which blobs it holds, each with {@link sampleBlobRows}'s rows
 * @returns Every projection table, the blob-scoped and extent-scoped rows together
 */
export function sampleProjection(blobKeys: readonly ContentKey[] = [FIRST_BLOB]): Projection {
  const bundles = blobKeys.map((key) => sampleBlobRows(key));
  const tables = Object.keys(sampleBlobRows()) as (keyof BlobScopedRows)[];
  // Each blob-scoped table is the concatenation of every blob's rows for it; an
  // empty `blobKeys` gives every one of them empty.
  const blobs = Object.fromEntries(
    tables.map((table) => [table, bundles.flatMap((bundle) => bundle[table] as readonly unknown[])]),
  ) as unknown as BlobScopedRows;
  return { ...blobs, ...sampleExtentRows() };
}

/**
 * A run database hydrated with EVERY projection table of `projection` — a test's
 * shorthand for "a run whose statements name every table". The CLI never asks
 * for this: it hydrates only what a run's statements name.
 *
 * @param projection - The rows to hydrate
 * @returns The open run database; close it when done
 */
export function hydrateEveryTable(projection: Projection): RunDatabase {
  return hydrateTables(projection, storedRelationSpecs().filter((spec) => isProjectionTable(spec)).map((spec) => spec.key));
}

/**
 * A run database hydrated with the named projection tables of {@link sampleProjection}, and a
 * compile probe beside it: the two gated handles a gate test asks.
 *
 * @param tables - The projection tables to hydrate, by registry key
 * @returns Both handles, open; close them with {@link closeGatedHandles}
 */
export function openGatedHandles(tables: readonly (keyof typeof PROJECTION_TABLES)[]): { readonly database: RunDatabase; readonly probe: ProjectionCompileProbe } {
  return { database: hydrateTables(sampleProjection(), tables), probe: openProjectionCompileProbe() };
}

/**
 * Close both gated handles.
 *
 * @param handles - What {@link openGatedHandles} opened
 * @param handles.database - The run database
 * @param handles.probe - The compile probe
 */
export async function closeGatedHandles(handles: { readonly database: RunDatabase; readonly probe: ProjectionCompileProbe }): Promise<void> {
  await handles.database.close();
  await handles.probe.close();
}

/**
 * A run database hydrated with the named projection tables of `projection`.
 *
 * @param projection - The rows
 * @param tables - The tables, by registry key
 * @returns The open run database
 */
function hydrateTables(projection: Projection, tables: readonly (keyof typeof PROJECTION_TABLES)[]): RunDatabase {
  const rootId = projection.roots[0]?.id ?? 'root-1';
  const relations = new Map(tables.map((key) => [PROJECTION_TABLES[key].name, { rows: projection[key] }] as const));
  return hydrateRunDatabase({ rootId, relations });
}

/**
 * Crawl `root` for every markdown, HTML and JSON file, refusing the unreadable, through a run's population.
 *
 * @param registry - The registry to crawl into
 * @param root - The tree's root
 * @param populationSource - The run's population source
 * @returns The crawl
 */
export function crawlWholeTree(registry: ResourceRegistry, root: string, populationSource: CrawlOptions['populationSource']): Promise<RegistryCrawl> {
  return registry.crawl({
    baseDir: root,
    include: ['**/*.md', '**/*.html', '**/*.json'],
    outputs: [],
    unreadable: 'refuse',
    ignoredRefusals: 'record',
    populationSource,
    dataClaims: 'none',
  });
}

/**
 * The `afterAll` of a suite that stubbed its environment and planted a tree and a store directory.
 *
 * @param directories - The directories to remove
 */
export function teardownTreeSuite(...directories: readonly string[]): void {
  vi.unstubAllEnvs();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
}

/**
 * Registers a test for each case of a shared writer contract, run over the SQLite store.
 *
 * @param contract - The cases
 * @param open - Opens the store a case runs over
 */
export function itKeepsContract<Factory>(contract: readonly { readonly name: string; readonly mutant: string; readonly run: (open: Factory) => Promise<void> }[], open: Factory): void {
  for (const { name, mutant, run } of contract) {
    it(name, async () => {
      await expect(run(open), mutant).resolves.toBeUndefined();
    });
  }
}
