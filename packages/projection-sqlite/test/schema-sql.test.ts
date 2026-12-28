/**
 * The statements, checked without a database.
 *
 * These assert the *shape* the store depends on — that the extent key leads
 * both the columns and the key, that a nullable column is not declared
 * `NOT NULL`, that an `IN ()` with no members is refused rather than emitted.
 * Every one of them would otherwise only fail at runtime, on a connection, with
 * a SQLite error message that names none of these decisions.
 */

import { EXTENT_KEY_COLUMNS, PROJECTION_TABLES, ROW_SET_ID_FIELDS, ROW_SET_TABLES, type RowSetTableEntry, STORE_BOOKKEEPING_TABLES } from '@vibe-agent-toolkit/resources';
import { describe, expect, it } from 'vitest';

import {
  allSpecs,
  blobKeyColumn,
  createBookkeepingTableSql,
  createRowSetTableSql,
  createNumberedTableSql,
  createGroupRowTableSql,
  createTableSql,
  deleteNumberedRowsSql,
  insertRowSetSql,
  insertNumberedRowSql,
  insertSql,
  queryableSpecs,
  rowSetSpecs,
  selectBlobFactsSql,
  selectBlobFactsWhereSql,
  selectBlobPartitionSql,
  selectExtentSql,
  selectStoredRowSetSql,
  storedColumns,
  storedPrimaryKey,
  tierPastBudgetSql,
} from '../src/schema-sql.js';

/** Count a substring's occurrences — placeholder counting, in one place. */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('storedColumns', () => {
  it('prepends the extent key to an extent-scoped table', () => {
    expect(storedColumns(PROJECTION_TABLES.roots).slice(0, 2)).toEqual([...EXTENT_KEY_COLUMNS]);
  });

  it('leaves a blob-scoped table exactly as the registry declares it', () => {
    expect(storedColumns(PROJECTION_TABLES.blobs)).toEqual([...PROJECTION_TABLES.blobs.columns]);
  });

  it('keeps the registry column order after the extent key', () => {
    expect(storedColumns(PROJECTION_TABLES.resources).slice(2))
      .toEqual([...PROJECTION_TABLES.resources.columns]);
  });
});

describe('storedPrimaryKey', () => {
  it('prefixes an extent-scoped key so one tree is a key-range scan', () => {
    expect(storedPrimaryKey(PROJECTION_TABLES.resourceRealizations))
      .toEqual(['storeRootId', 'storeTreeHash', 'extentId', 'path']);
  });

  it('leaves a blob-scoped key alone', () => {
    expect(storedPrimaryKey(PROJECTION_TABLES.blobReferences)).toEqual(['blob', 'ordinal']);
  });
});

describe('createTableSql', () => {
  it('declares the extent key columns for an extent-scoped table', () => {
    const sql = createTableSql(PROJECTION_TABLES.roots);
    expect(sql).toContain('"storeRootId" TEXT NOT NULL');
    expect(sql).toContain('"storeTreeHash" TEXT NOT NULL');
  });

  it('omits them for a blob-scoped table', () => {
    expect(createTableSql(PROJECTION_TABLES.blobs)).not.toContain('"storeTreeHash"');
  });

  it('declares a boolean column as INTEGER, which is SQLite\'s only spelling for one', () => {
    expect(createTableSql(PROJECTION_TABLES.resources)).toContain('"observed" INTEGER NOT NULL');
  });

  it('declares a timestamp column as TEXT so it round-trips and sorts chronologically', () => {
    expect(createTableSql(PROJECTION_TABLES.resourceRealizations)).toContain('"mtime" TEXT,');
  });

  it('omits NOT NULL for a column the row schema makes nullable', () => {
    expect(createTableSql(PROJECTION_TABLES.blobs)).toContain('"frontmatterError" TEXT,');
  });

  it('omits NOT NULL for a JSON column, whose own union admits null', () => {
    // `zone_provenance.parameterSet` carries no `.nullable()` wrapper, so a
    // backend reading only the wrapper chain would declare it NOT NULL and fail
    // on the first null payload.
    expect(createTableSql(PROJECTION_TABLES.zoneProvenance)).toContain('"parameterSet" TEXT,');
  });

  it('names every registry column, for every table', () => {
    for (const spec of allSpecs()) {
      const sql = createTableSql(spec);
      for (const column of storedColumns(spec)) {
        expect(sql, `${spec.name}.${column}`).toContain(`"${column}"`);
      }
    }
  });

  it('is idempotent DDL, so opening an existing store is not an error', () => {
    for (const spec of allSpecs()) {
      expect(createTableSql(spec)).toContain('CREATE TABLE IF NOT EXISTS');
    }
    expect(createBookkeepingTableSql(STORE_BOOKKEEPING_TABLES.extents)).toContain('CREATE TABLE IF NOT EXISTS');
  });
});

describe('createBookkeepingTableSql', () => {
  it('numbers the row-set ledger without ever reusing a number, and keeps its identity unique', () => {
    expect(createBookkeepingTableSql(STORE_BOOKKEEPING_TABLES.rowSetKeys)).toBe(
      'CREATE TABLE IF NOT EXISTS "row_set_keys" ("rowSetId" INTEGER PRIMARY KEY AUTOINCREMENT, "contentKey" TEXT NOT NULL,'
      + ' "instance" TEXT NOT NULL, "variant" TEXT NOT NULL, "parametersDigest" TEXT NOT NULL, "codeDigest" TEXT NOT NULL,'
      + ' "tablesDigest" TEXT NOT NULL, "writtenAt" TEXT NOT NULL, "bytes" INTEGER NOT NULL,'
      + ' UNIQUE ("contentKey", "instance", "variant", "parametersDigest", "codeDigest", "tablesDigest"))',
    );
  });

  it('refuses to number a table keyed on anything but one INTEGER column', () => {
    expect(() => createBookkeepingTableSql({ ...STORE_BOOKKEEPING_TABLES.reduceKeys, autoIncrement: true })).toThrow(TypeError);
    expect(() => createBookkeepingTableSql({ ...STORE_BOOKKEEPING_TABLES.rowSetKeys, primaryKey: ['rowSetId', 'bytes'] })).toThrow(TypeError);
  });

  it('builds blob_keys from the declaration the shape digest hashes', () => {
    expect(createBookkeepingTableSql(STORE_BOOKKEEPING_TABLES.blobKeys)).toBe(
      'CREATE TABLE IF NOT EXISTS "blob_keys" ("blobId" INTEGER PRIMARY KEY AUTOINCREMENT, "contentKey" TEXT NOT NULL,'
      + ' "writtenAt" TEXT NOT NULL, "bytes" INTEGER NOT NULL, UNIQUE ("contentKey"))',
    );
  });

  it('follows an edit of the declaration, so no second copy of the DDL can drift from it', () => {
    const { blobKeys } = STORE_BOOKKEEPING_TABLES;
    const edited = { ...blobKeys, columns: [...blobKeys.columns, { name: 'lastRead', type: 'TEXT' as const }] };
    expect(createBookkeepingTableSql(edited)).toContain('"lastRead" TEXT NOT NULL, UNIQUE ("contentKey")');
  });

  it('builds extents with the extent key leading its columns and its primary key', () => {
    expect(createBookkeepingTableSql(STORE_BOOKKEEPING_TABLES.extents)).toBe(
      'CREATE TABLE IF NOT EXISTS "extents" ("storeRootId" TEXT NOT NULL, "storeTreeHash" TEXT NOT NULL,'
      + ' "writtenAt" TEXT NOT NULL, "usedAt" TEXT NOT NULL, "groupCount" INTEGER NOT NULL, PRIMARY KEY ("storeRootId", "storeTreeHash"))',
    );
  });
});

describe('insertSql', () => {
  it('binds one placeholder per stored column, extent key included', () => {
    const sql = insertSql(PROJECTION_TABLES.roots);
    expect(occurrences(sql, '?')).toBe(storedColumns(PROJECTION_TABLES.roots).length);
  });

  it('lists columns in the same order the store binds them', () => {
    expect(insertSql(PROJECTION_TABLES.roots))
      .toBe('INSERT INTO "roots" ("storeRootId", "storeTreeHash", "id", "path") VALUES (?, ?, ?, ?)');
  });

  it('agrees with the DDL on placeholder count for every table', () => {
    for (const spec of allSpecs()) {
      expect(occurrences(insertSql(spec), '?'), spec.name).toBe(storedColumns(spec).length);
    }
  });
});

describe('the stored shape of an extent-scoped table', () => {
  it('leads with a group and a place in it, names no tree, and repeats the key in no index', () => {
    const sql = createGroupRowTableSql(PROJECTION_TABLES.roots);
    expect(sql).toBe('CREATE TABLE IF NOT EXISTS "roots" ("groupId" INTEGER NOT NULL, "groupOrdinal" INTEGER NOT NULL,'
      + ' "id" TEXT NOT NULL, "path" TEXT NOT NULL, PRIMARY KEY ("groupId", "groupOrdinal")) WITHOUT ROWID');
  });

  it('refuses a table that declares a group column of its own', () => {
    const { roots } = PROJECTION_TABLES;
    expect(() => createGroupRowTableSql({ ...roots, columns: [...roots.columns, 'groupId'] })).toThrow(/puts ahead of every row/u);
  });

  it('is read back as the declared columns only, in primary-key order', () => {
    // Re-selecting the group would hand every row two columns the row schema does
    // not declare, and `.strict()` would then reject it.
    const sql = selectExtentSql(PROJECTION_TABLES.roots);
    expect(sql).toMatch(/^SELECT r\."id", r\."path" FROM /u);
    expect(sql).toMatch(/ORDER BY r\."id", r\."groupOrdinal"$/u);
  });
});

describe('blobKeyColumn', () => {
  it('is contentKey on the blobs table itself', () => {
    expect(blobKeyColumn(PROJECTION_TABLES.blobs)).toBe('contentKey');
  });

  it('is blob on every table that hangs off it', () => {
    expect(blobKeyColumn(PROJECTION_TABLES.blobReferences)).toBe('blob');
    expect(blobKeyColumn(PROJECTION_TABLES.blobSections)).toBe('blob');
    expect(blobKeyColumn(PROJECTION_TABLES.blobConditions)).toBe('blob');
  });
});

describe('a blob table and the one column its ledger row holds', () => {
  const { blobReferences } = PROJECTION_TABLES;

  it('refuses a table declaring both names for the content key, whose stored rows would lose one of them', () => {
    const both = { ...blobReferences, columns: [...blobReferences.columns, 'contentKey'] };
    expect(() => createNumberedTableSql(both)).toThrow(/"blob_references".*"contentKey".*"blob"|"blob_references".*"blob".*"contentKey"/u);
  });

  it('refuses a table declaring neither, whose rows nothing would name', () => {
    const neither = { ...blobReferences, columns: blobReferences.columns.filter((column) => column !== 'blob') };
    expect(() => createNumberedTableSql(neither)).toThrow(TypeError);
  });
});

describe('blob-fact statements', () => {
  it('reach the stored rows through the ledger, one placeholder per content key, in the relation\'s own order', () => {
    expect(selectBlobFactsSql(PROJECTION_TABLES.skillTextFacts, 3)).toBe(
      'SELECT k."contentKey" AS "blob", n."lineCount" AS "lineCount", n."h1" AS "h1", n."frontmatterFence" AS "frontmatterFence",'
      + ' n."matchCount" AS "matchCount", n."held" AS "held"'
      + ' FROM "main"."blob_keys" AS k CROSS JOIN "main"."skill_text_facts" AS n ON n."blobId" = k."blobId"'
      + ' WHERE k."contentKey" IN (?, ?, ?) ORDER BY k."contentKey"',
    );
    expect(selectBlobFactsSql(PROJECTION_TABLES.harnessBlobImports, 1)).toMatch(/ ORDER BY k\."contentKey", n\."harness", n\."ordinal"$/u);
  });

  it('delete by number, one placeholder per member', () => {
    expect(deleteNumberedRowsSql(PROJECTION_TABLES.blobSections, 2))
      .toBe('DELETE FROM "blob_sections" WHERE "blobId" IN (?, ?)');
  });

  it('read a pair\'s rows as the file holds them, number included, so they measure what was written', () => {
    expect(selectBlobPartitionSql(PROJECTION_TABLES.harnessBlobFacts)).toBe(
      'SELECT "blobId", "harness", "injectedBytes", "injectedTokens", "paths" FROM "harness_blob_facts" WHERE "blobId" = ? AND "harness" = ?',
    );
  });

  it('refuses an empty key set rather than emitting IN () — a syntax error', () => {
    expect(() => selectBlobFactsSql(PROJECTION_TABLES.blobs, 0)).toThrow(RangeError);
    expect(() => deleteNumberedRowsSql(PROJECTION_TABLES.blobs, 0)).toThrow(RangeError);
  });

  it('refuses a fractional count, which would emit a wrong placeholder run', () => {
    expect(() => selectBlobFactsSql(PROJECTION_TABLES.blobs, 1.5)).toThrow(RangeError);
  });

  it('filters on one column after the keys, one placeholder per value', () => {
    expect(selectBlobFactsWhereSql(PROJECTION_TABLES.blobReferences, 2, 'syntacticForm', 3))
      .toMatch(/WHERE k\."contentKey" IN \(\?, \?\) AND n\."syntacticForm" IN \(\?, \?, \?\) ORDER BY /);
  });

  it('refuses an empty value set, which would emit IN ()', () => {
    expect(() => selectBlobFactsWhereSql(PROJECTION_TABLES.blobReferences, 1, 'syntacticForm', 0)).toThrow(RangeError);
  });
});

describe('the stored shape of a blob-scoped table', () => {
  it('leads with the blob\'s number, which stands for its content key', () => {
    expect(createNumberedTableSql(PROJECTION_TABLES.harnessBlobFacts)).toBe(
      'CREATE TABLE IF NOT EXISTS "harness_blob_facts" ("blobId" INTEGER NOT NULL, "harness" TEXT NOT NULL, "injectedBytes" INTEGER NOT NULL,'
      + ' "injectedTokens" INTEGER NOT NULL, "paths" TEXT, PRIMARY KEY ("blobId", "harness")) WITHOUT ROWID',
    );
    expect(insertNumberedRowSql(PROJECTION_TABLES.harnessBlobFacts)).toBe(
      'INSERT INTO "harness_blob_facts" ("blobId", "harness", "injectedBytes", "injectedTokens", "paths") VALUES (?, ?, ?, ?, ?)',
    );
    const blobs = createNumberedTableSql(PROJECTION_TABLES.blobs);
    expect(blobs).not.toContain('"contentKey"');
    expect(blobs).toMatch(/PRIMARY KEY \("blobId"\)\) WITHOUT ROWID$/u);
  });

  it('keeps a rowid exactly where a stored key column may be null, read from the row schema', () => {
    // WITHOUT ROWID makes every key column NOT NULL, so such a table would refuse its own rows.
    const { blobReferences, blobConditions } = PROJECTION_TABLES;
    expect(createNumberedTableSql(blobConditions)).toMatch(/PRIMARY KEY \("blobId", "code", "ordinal", "line", "message"\)\)$/u);
    expect(createNumberedTableSql({ ...blobConditions, primaryKey: ['blob', 'code', 'ordinal'] })).toMatch(/ WITHOUT ROWID$/u);
    expect(createNumberedTableSql({ ...blobReferences, primaryKey: ['blob', 'column'] })).not.toContain('WITHOUT ROWID');
  });

  it('refuses a table of a tier that numbers nothing', () => {
    expect(() => createNumberedTableSql(PROJECTION_TABLES.roots)).toThrow(TypeError);
  });
});

describe('the registry drives everything', () => {
  // The SETS, not their sizes: a count still reads thirteen when one table is
  // dropped and another added, which is the change this exists to notice.
  const EXTENT_SCOPED = [
    'roots',
    'resources',
    'resourceRealizations',
    'resourceExtents',
    'resourceTags',
    'realizationConditions',
    'claudeRulePatterns',
    'resolutionContexts',
    'zoneProvenance',
  ];
  const BLOB_SCOPED = ['blobs', 'blobReferences', 'blobSections', 'blobConditions', 'harnessBlobFacts', 'harnessBlobImports', 'skillTextFacts', 'skillTextMatches'];

  it('covers every projection table, in registry order', () => {
    expect(allSpecs().map((spec) => spec.key)).toEqual([...EXTENT_SCOPED, ...BLOB_SCOPED]);
  });

  it('splits them blob-scoped and extent-scoped', () => {
    expect(allSpecs().filter((spec) => spec.scope === 'blob').map((spec) => spec.key)).toEqual(BLOB_SCOPED);
    expect(allSpecs().filter((spec) => spec.scope === 'extent').map((spec) => spec.key)).toEqual(EXTENT_SCOPED);
  });
});

describe('the row-set tables', () => {
  it('are every row-set registry entry, in registry order', () => {
    expect(rowSetSpecs().map((spec) => spec.key)).toEqual([
      'dataFiles', 'dataDocuments', 'dataNodes', 'dataConditions', 'tsFiles', 'tsImports', 'tsImportNames', 'tsExports',
    ]);
  });

  it('carry no extent key, and key on the declared primary key', () => {
    const sql = createRowSetTableSql(ROW_SET_TABLES.dataNodes);
    expect(sql).not.toContain('"storeRootId"');
    expect(sql).toMatch(/PRIMARY KEY \("blob", "variant", "doc", "ordinal"\)\)$/u);
  });

  it('declare a scalar column with no type, so SQLite keeps the class it is bound, and nullable', () => {
    const sql = createRowSetTableSql(ROW_SET_TABLES.dataNodes);
    expect(sql).toContain('"value", ');
    expect(sql).not.toMatch(/"value" [A-Z]/u);
  });

  it('are stored under the row set\'s number, which stands for its content key and variant', () => {
    expect(createNumberedTableSql(ROW_SET_TABLES.dataDocuments)).toBe(
      'CREATE TABLE IF NOT EXISTS "data__documents" ("rowSetId" INTEGER NOT NULL, "doc" INTEGER NOT NULL, "rootType" TEXT NOT NULL,'
      + ' "nodeCount" INTEGER NOT NULL, "maxDepth" INTEGER NOT NULL, PRIMARY KEY ("rowSetId", "doc")) WITHOUT ROWID',
    );
    expect(createNumberedTableSql(ROW_SET_TABLES.dataFiles)).toMatch(/PRIMARY KEY \("rowSetId"\)\) WITHOUT ROWID$/u);
  });

  it('read, insert and delete one stored row set by its number, answering whole rows in primary-key order', () => {
    const spec = ROW_SET_TABLES.dataDocuments;
    expect(selectStoredRowSetSql(spec)).toBe(
      'SELECT $contentKey AS "blob", $variant AS "variant", "doc", "rootType", "nodeCount", "maxDepth" FROM "data__documents"'
      + ' WHERE "rowSetId" = $rowSetId ORDER BY "doc"',
    );
    expect(selectStoredRowSetSql(ROW_SET_TABLES.dataFiles)).toMatch(/ WHERE "rowSetId" = \$rowSetId$/u);
    expect(deleteNumberedRowsSql(spec, 1)).toBe('DELETE FROM "data__documents" WHERE "rowSetId" IN (?)');
    expect(insertNumberedRowSql(spec)).toBe(
      'INSERT INTO "data__documents" ("rowSetId", "doc", "rootType", "nodeCount", "maxDepth") VALUES (?, ?, ?, ?, ?)',
    );
    expect(occurrences(insertRowSetSql(spec), '?')).toBe(spec.columns.length);
  });

  it('refuse a relation declaring a column by the number\'s name', () => {
    const spec = { ...ROW_SET_TABLES.dataDocuments, columns: [...ROW_SET_TABLES.dataDocuments.columns, 'rowSetId'] };
    expect(() => createNumberedTableSql(spec as unknown as RowSetTableEntry)).toThrow(/"data__documents" declares a column named "rowSetId"/u);
  });

  it('are queryable relations with their own DDL and no extent key', () => {
    const byName = new Map(queryableSpecs().map((relation) => [relation.spec.name, relation]));
    for (const spec of rowSetSpecs()) {
      const relation = byName.get(spec.name);
      expect(relation?.createSql, spec.name).toBe(createRowSetTableSql(spec));
      expect(relation?.extentKeyed, spec.name).toBe(false);
    }
  });
});

describe('a tier\'s past-budget statement', () => {
  it('names held members by every identity column, as a tuple bound in one JSON array', () => {
    const identity = STORE_BOOKKEEPING_TABLES.rowSetKeys.unique;
    const sql = tierPastBudgetSql(STORE_BOOKKEEPING_TABLES.rowSetKeys, identity, 'identity');
    expect(identity).toEqual(ROW_SET_ID_FIELDS);
    const columns = identity.map((column) => `"${column}"`).join(', ');
    const bound = identity.map((_, index) => `json_extract("value", '$[${String(index)}]')`).join(', ');
    expect(sql).toContain(`(${columns}) IN (SELECT ${bound} FROM json_each(?))`);
    expect(sql).toContain('FROM "row_set_keys"');
    expect(occurrences(sql, '?')).toBe(2);
  });

  it('breaks a tie by insertion or by identity, as its tier asks', () => {
    const { reduceKeys, rowSetKeys } = STORE_BOOKKEEPING_TABLES;
    expect(tierPastBudgetSql(reduceKeys, ['reduceKey'], 'insertion')).toContain('"writtenAt" DESC, "position" DESC ROWS');
    const byIdentity = tierPastBudgetSql(rowSetKeys, rowSetKeys.unique, 'identity');
    expect(byIdentity).toContain('"writtenAt" DESC, "contentKey", "instance", "variant", "parametersDigest", "codeDigest", "tablesDigest" ROWS');
    expect(byIdentity).not.toMatch(/rowid|rowSetId/u);
  });

  it('refuses to break a tie by insertion where the rowid is the ledger\'s declared number', () => {
    const { blobKeys, rowSetKeys } = STORE_BOOKKEEPING_TABLES;
    expect(() => tierPastBudgetSql(rowSetKeys, rowSetKeys.unique, 'insertion')).toThrow(/"row_set_keys" numbers its rows/u);
    expect(() => tierPastBudgetSql(blobKeys, blobKeys.unique, 'insertion')).toThrow(/"blob_keys" numbers its rows/u);
  });

  it('refuses an identity column its ledger does not declare', () => {
    expect(() => tierPastBudgetSql(STORE_BOOKKEEPING_TABLES.blobKeys, ['contentKey', 'variant'], 'identity')).toThrow(/declares no "variant" column/u);
  });
});
