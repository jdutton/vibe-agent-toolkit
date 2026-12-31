/**
 * A reduce's statement may not read where SQLite keeps a row: `rowid`, `_rowid_` and `oid`, but for a column a relation
 * declares by that name. SQLite judges it, over copies of the relations whose rows have no place, so every way to write one is held to it here.
 */

import { PROJECTION_STATEMENT_REFUSED_CODE, queryableRelationNames } from '@vibe-agent-toolkit/resources';
import { mapTableSpec } from '@vibe-agent-toolkit/resources/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hydrateRunDatabase, type RunDatabase } from '../src/run-database.js';

const TEXT = { type: 'text', max: 99 } as const;
const INTEGER = { type: 'integer' } as const;
let database: RunDatabase;

beforeAll(async () => {
  database = hydrateRunDatabase({ rootId: 'r', relations: new Map() });
  const row = { root: 'r', blob: 'k', variant: 'raw', seq: 0 };
  await database.writeReduce([
    { spec: mapTableSpec('m', 'plain', { path: TEXT, n: INTEGER }), rows: ['b', 'a'].map((path, n) => ({ ...row, path, seq: n, n })) },
    // Two of the three names, as an author may declare them: `_rowid_` is no name of a column.
    { spec: mapTableSpec('m', 'named', { rowid: TEXT, oid: INTEGER }), rows: [{ ...row, path: 'c', rowid: 'own', oid: 7 }] },
  ]);
});
afterAll(() => database.close());

const refusal = (name: string): object => expect.objectContaining({ code: PROJECTION_STATEMENT_REFUSED_CODE, message: expect.stringContaining(`This statement reads \`${name}\`, `) as string }) as object;

/** Every way to read it, and the name each is refused by where that is not `rowid`. */
const READS: readonly (readonly [form: string, sql: string, name?: string])[] = [
  ['each name', 'SELECT rowid AS n FROM m__plain'],
  ['each name', 'SELECT _rowid_ AS n FROM m__plain', '_rowid_'],
  ['each name', 'SELECT oid AS n FROM m__plain', 'oid'],
  ['any case', 'SELECT RowID AS n FROM m__plain', 'RowID'],
  ['quoted', 'SELECT "rowid" AS n FROM m__plain'],
  ['quoted', 'SELECT [OID] AS n FROM m__plain', 'OID'],
  ['quoted', 'SELECT `rowid` AS n FROM m__plain'],
  ['qualified', 'SELECT m__plain.rowid AS n FROM m__plain'],
  ['qualified', 'SELECT main.m__plain.rowid AS n FROM main.m__plain'],
  ['qualified', "SELECT p . /* of it */ 'rowid' AS n FROM m__plain p"],
  ['in an expression', 'SELECT max(rowid) + 1 AS n FROM m__plain'],
  ['with no alias', 'SELECT rowid FROM m__plain'],
  ['in a subquery', 'SELECT n FROM (SELECT rowid AS n FROM m__plain)'],
  ['in a subquery, under its own name', 'SELECT rowid AS n FROM (SELECT rowid FROM m__plain)'],
  ['in a subquery, under the words of its expression', 'SELECT "max(rowid)" AS n FROM (SELECT max(rowid) FROM m__plain)'],
  ['in a subquery, under those words, of a table with its schema', 'SELECT "max(rowid)" AS n FROM (SELECT max(rowid) FROM main.m__plain)'],
  ['in a CTE, under those words, of a table with its schema', 'WITH c AS (SELECT max(rowid) FROM main.m__plain) SELECT "max(rowid)" AS n FROM c'],
  ['in a subquery, under the words of a sum, of a table with its schema', 'SELECT "rowid+0" AS n FROM (SELECT rowid+0 FROM main.m__plain)'],
  ['of a table with its schema, quoted', 'SELECT "rowid+0" AS n FROM (SELECT rowid+0 FROM "MAIN".m__plain)'],
  ['of a table with its schema, quoted', 'SELECT "rowid+0" AS n FROM (SELECT rowid+0 FROM [main].[M__plain])'],
  ['of a table with its schema, quoted', 'SELECT "rowid+0" AS n FROM (SELECT rowid+0 FROM `main` . `m__plain`)'],
  ['of a table with its schema, quoted', `SELECT "rowid+0" AS n FROM (SELECT rowid+0 FROM 'main' /* the */ . -- one\n m__plain)`],
  ['in a CTE', 'WITH c(n) AS (SELECT rowid FROM m__plain) SELECT n FROM c'],
  ['in WHERE of a CTE', 'WITH x AS (SELECT * FROM m__plain WHERE rowid = 1) SELECT n FROM x'],
  ['in WHERE', 'SELECT n FROM m__plain WHERE rowid = 1'],
  ['in WHERE, where it is always so', 'SELECT n FROM m__plain WHERE rowid IS NOT NULL'],
  ['in ORDER BY, as the rows are kept', 'SELECT n FROM m__plain ORDER BY rowid LIMIT 1'],
  ['in ORDER BY, the other way', 'SELECT n FROM m__plain ORDER BY rowid DESC LIMIT 1'],
  ['in GROUP BY', 'SELECT count(*) AS n FROM m__plain GROUP BY rowid'],
  ['in a window', 'SELECT row_number() OVER (ORDER BY rowid) AS n FROM m__plain'],
  ['in a join', 'SELECT a.n FROM m__plain a JOIN m__plain b ON b.rowid = a.n + 1'],
  ['in a join in brackets', 'SELECT n FROM (m__plain JOIN (SELECT 1 AS one)) WHERE m__plain.rowid = 1'],
  ['in half of a UNION', 'SELECT n FROM m__plain UNION ALL SELECT rowid FROM m__plain'],
  ['under an alias of the same name, ordered by it', 'SELECT max(n) AS rowid FROM m__plain GROUP BY m__plain.rowid ORDER BY rowid'],
  ['of a table that declares the other two', 'SELECT _rowid_ AS n FROM m__named', '_rowid_'],
  ['beside a string that says it', "SELECT 'rowid' AS t, oid AS n FROM m__plain", 'oid'],
];

/**
 * What gets through: over the copies a name that finds no place goes on to an alias, or to a column of a relation around the
 * subquery. (`SELECT (SELECT n FROM m__plain ORDER BY rowid LIMIT 1) FROM m__named` does so with some versions of SQLite only.)
 */
const LIMIT: readonly string[] = [
  'SELECT n AS rowid FROM m__plain WHERE rowid = 1',
  'SELECT n AS rowid, n AS oid, n AS _rowid_ FROM m__plain WHERE rowid = 1',
  'SELECT (SELECT n FROM m__plain WHERE rowid = 1) AS n FROM m__named',
  'SELECT (SELECT max(rowid) FROM m__plain) AS n FROM m__named',
  'SELECT (SELECT rowid FROM (SELECT rowid FROM m__plain LIMIT 1)) AS n FROM m__named',
  'SELECT (SELECT oid FROM (SELECT n AS _rowid_, n AS rowid FROM m__plain) t, m__plain p LIMIT 1) AS n FROM m__named',
];

describe('where SQLite keeps a row', () => {
  it.each(READS.map(([form, sql, name = 'rowid']) => [form, sql, name] as const))('is not read %s: %s', (_form, sql, name) => {
    for (const use of [() => database.fixedColumns(sql), () => [...database.fixedRows(sql)]]) expect(use).toThrow(refusal(name));
    // A check may: its answer is this run's alone.
    expect(database.query(sql)).toBeInstanceOf(Array);
  });

  it.each<readonly [what: string, sql: string, rows: readonly object[]]>([
    ['a declared column', 'SELECT rowid, "OID" AS n FROM m__named', [{ rowid: 'own', n: 7 }]],
    ['a declared column, qualified, in a join', 'SELECT b.rowid AS t FROM m__plain a JOIN m__named b ON a.n = 0', [{ t: 'own' }]],
    ['a declared column, without a qualifier in a join', 'SELECT rowid FROM m__plain JOIN m__named WHERE n = 0', [{ rowid: 'own' }]],
    ['a declared column, in every clause', "SELECT count(rowid) AS n FROM m__named WHERE rowid = 'own' GROUP BY rowid HAVING max(oid) = 7 ORDER BY rowid", [{ n: 1 }]],
    ['an alias of a declared column, by the name of another', 'SELECT rowid AS oid FROM m__named ORDER BY oid', [{ oid: 'own' }]],
    ['a declared column that is never null', 'SELECT count(*) AS n FROM m__named WHERE rowid IS NOT NULL', [{ n: 1 }]],
    ['a declared column that is asked whether it is null', 'SELECT oid FROM m__named WHERE oid IS NOT NULL', [{ oid: 7 }]],
    ['a declared column, asked so and ordered by', 'SELECT path, oid FROM m__named WHERE oid NOTNULL AND rowid IS NOT NULL ORDER BY oid', [{ path: 'c', oid: 7 }]],
    ['a declared column, grouped by', 'SELECT count(oid) AS c, oid FROM m__named WHERE oid IS NOT NULL GROUP BY oid', [{ c: 1, oid: 7 }]],
    ['a declared column of the other table of a join', 'SELECT q.oid FROM m__named q LEFT JOIN m__plain p USING (path) WHERE q.oid IS NOT NULL', [{ oid: 7 }]],
    ['a declared column with something in its place', "SELECT coalesce(oid, rowid) AS o, iif(oid IS NULL, 1, 0) AS i FROM m__named", [{ o: 7, i: 0 }]],
    ['a declared column of a CTE in the name of its table', 'WITH m__named AS (SELECT * FROM main.m__named) SELECT oid FROM m__named', [{ oid: 7 }]],
    ['a declared column, under the words of its expression', 'SELECT "max(oid)" AS s FROM (SELECT max(oid) FROM main.m__named)', [{ s: 7 }]],
    ['a declared column that orders rows only counted', 'SELECT count(*) AS c FROM m__named ORDER BY oid', [{ c: 1 }]],
    ['a declared column beside a comment and an end', 'SELECT oid FROM m__named; -- rowid', [{ oid: 7 }]],
    ['a declared column, with functions of VAT and a date', "SELECT regexp('o', rowid) AS r, length(sha256(rowid)) AS h, date('2020-01-01') AS d FROM m__named", [{ r: 1, h: 64, d: '2020-01-01' }]],
    ['a declared column, beside an index that is named', "SELECT oid FROM m__named INDEXED BY sqlite_autoindex_m__named_1 WHERE root = 'r'", [{ oid: 7 }]],
    ['an alias by the name no relation declares', 'SELECT n AS _rowid_ FROM m__plain WHERE n = 1', [{ _rowid_: 1 }]],
    ['the place in a list of JSON, which its text decides', "SELECT j.rowid AS n FROM json_each('[4]') j", [{ n: 0 }]],
    ['a declared column of a CTE that nothing reads', 'WITH c AS (SELECT rowid, oid FROM m__named) SELECT oid FROM c', [{ oid: 7 }]],
    ['a declared column of rows that are only counted', 'SELECT count(*) AS c FROM (SELECT oid, rowid FROM m__named)', [{ c: 1 }]],
    ['a declared column of a subquery that nothing reads', 'SELECT c.n FROM (SELECT rowid, oid AS n FROM m__named) c', [{ n: 7 }]],
    ['a declared column of rows that need only be there', 'SELECT path FROM m__plain WHERE EXISTS (SELECT oid FROM m__named) AND n = 0', [{ path: 'b' }]],
    ['a declared column of a table with its schema', 'SELECT main.m__named.oid AS n FROM main.m__named', [{ n: 7 }]],
    ['the alias of a table that is called as the schema is', 'SELECT main.n, main.oid FROM (SELECT 1 AS n, oid FROM m__named) AS main', [{ n: 1, oid: 7 }]],
    ['a column of a CTE', 'WITH c(rowid) AS (VALUES (4)) SELECT rowid FROM c', [{ rowid: 4 }]],
    ['a column of a subquery', 'SELECT q.rowid AS n FROM (SELECT n rowid FROM m__plain) q ORDER BY 1', [{ n: 0 }, { n: 1 }]],
    ['an alias', 'SELECT n AS rowid FROM m__plain ORDER BY rowid DESC', [{ rowid: 1 }, { rowid: 0 }]],
    ['an alias with no AS', 'SELECT n rowid FROM m__plain WHERE n = 1', [{ rowid: 1 }]],
    ['the name of a table', 'SELECT rowid.n FROM m__plain AS rowid WHERE n = 1', [{ n: 1 }]],
    ['a string', "SELECT 'rowid' AS t, 'a.oid' AS u FROM m__plain WHERE path <> 'rowid' AND n = 0", [{ t: 'rowid', u: 'a.oid' }]],
    ['a comment', 'SELECT n /* rowid */ FROM m__plain WHERE n = 0 -- oid', [{ n: 0 }]],
    ['part of a name', 'SELECT n AS rowid_of FROM m__plain WHERE n = 0', [{ rowid_of: 0 }]],
  ])('is not what %s is: %s', (_what, sql, rows) => {
    expect([...database.fixedRows(sql)]).toEqual(rows);
  });

  it('is refused in the words of SQLite where it finds another fault without it', () => {
    expect(() => database.fixedColumns('SELECT count(*) AS oid FROM m__plain WHERE oid > 1')).toThrow(expect.objectContaining({
      code: PROJECTION_STATEMENT_REFUSED_CODE, message: expect.stringContaining('misuse of aggregate') as string,
    }) as object);
  });

  it.each(LIMIT)('is read unseen, a known limit, where an alias or a table around has the name: %s', (sql) => {
    expect(database.fixedColumns(sql)).not.toHaveLength(0);
  });

  it('is judged over every relation of VAT', async () => {
    const names = [...queryableRelationNames()];
    const every = hydrateRunDatabase({ rootId: 'r', relations: new Map(names.map((name) => [name, { rows: [] }])) });
    try {
      for (const name of names) {
        expect(every.fixedColumns(`SELECT *, 1 AS oid FROM "${name}"`)).toContain('oid');
        expect(() => every.fixedColumns(`SELECT rowid AS n FROM "${name}"`)).toThrow(refusal('rowid'));
      }
    } finally {
      await every.close();
    }
  });

  it('is refused with what to write in its place', () => {
    expect(() => database.fixedColumns('SELECT rowid AS n FROM m__plain')).toThrow('This statement reads `rowid`, the place where SQLite keeps the row in this run, which moves with other files and with the store on or off. A reduce\'s may read only what the row holds: name its own columns, or number the rows with `row_number() OVER (ORDER BY ...)`.');
  });
});
