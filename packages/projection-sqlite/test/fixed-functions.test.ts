/**
 * What a reduce's statements may call: only a function whose answer the rows decide, whatever the clock, the machine or
 * the connection, for its rows are kept to be the same on every run.
 */

import { DatabaseSync } from 'node:sqlite';

import { PROJECTION_ROWS_UNREADABLE_CODE, PROJECTION_STATEMENT_REFUSED_CODE } from '@vibe-agent-toolkit/resources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DATE_FUNCTIONS, FIXED_FUNCTIONS } from '../src/fixed-functions.js';
import { hydrateRunDatabase, type RunDatabase } from '../src/run-database.js';

let database: RunDatabase;
beforeEach(() => { database = hydrateRunDatabase({ rootId: 'r', relations: new Map() }); });
afterEach(() => database.close());

/** The one value `call` gives over a column `v` holding `value`, or the code it fails with and its words. */
function asked(call: string, value = "'2020-02-29'"): unknown {
  try {
    return [...database.fixedRows(`WITH t(v) AS (VALUES (${value})) SELECT ${call} AS x FROM t`)][0]?.['x'];
  } catch (error) {
    const { code, message } = error as Error & { code: string };
    return `${code}: ${message}`;
  }
}

/** The functions of SQLite no reduce may call, and why each is not one of {@link FIXED_FUNCTIONS}. */
const REFUSED: Readonly<Record<string, readonly string[]>> = {
  'the mathematics of the machine\'s C library, or a page of it with the rest': 'acos acosh asin asinh atan atan2 atanh ceil ceiling cos cosh degrees exp floor ln log log10 log2 mod pi pow power radians sin sinh sqrt tan tanh trunc'.split(' '),
  'chance and the clock': 'random randomblob current_date current_time current_timestamp'.split(' '),
  'what the connection did or was built with': 'changes total_changes last_insert_rowid load_extension sqlite_compileoption_get sqlite_compileoption_used sqlite_log sqlite_offset sqlite_source_id sqlite_version'.split(' '),
  'full-text and spatial tables, which no run holds': ('bm25 fts3_tokenizer fts5 fts5_get_locale fts5_insttoken fts5_locale fts5_source_id geopoly_area geopoly_bbox geopoly_blob geopoly_ccw geopoly_contains_point geopoly_debug'
    + ' geopoly_group_bbox geopoly_json geopoly_overlap geopoly_regular geopoly_svg geopoly_within geopoly_xform highlight match matchinfo offsets optimize rtreecheck rtreedepth rtreenode snippet').split(' '),
};

describe('the functions a reduce may call', () => {
  it('are decided for each one SQLite has', () => {
    const own = new DatabaseSync(':memory:');
    try {
      const has = own.prepare('SELECT DISTINCT lower(name) AS name FROM pragma_function_list ORDER BY 1').all().map(({ name }) => String(name));
      const decided = new Set([...FIXED_FUNCTIONS, ...DATE_FUNCTIONS, ...Object.values(REFUSED).flat()]);
      expect(has.filter((name) => !decided.has(name)), 'SQLite has a function nobody has decided on. If its answer depends on its arguments alone, on every machine, add it to FIXED_FUNCTIONS in src/fixed-functions.ts; if not, to REFUSED here').toEqual([]);
      expect(has.length).toBeGreaterThan(100);
    } finally {
      own.close();
    }
  });

  it('name none that REFUSED gives a reason against', () => {
    expect(Object.values(REFUSED).flat().filter((name) => FIXED_FUNCTIONS.has(name) || DATE_FUNCTIONS.includes(name))).toEqual([]);
  });

  it.each(['random()', 'hex(randomblob(4))', 'sin(1)', 'floor(1.5)', 'CURRENT_TIME', 'total(1) OVER (ORDER BY random())', 'sqlite_version()', '"random"()'])('refuses the statement that calls %s, before it runs', (call) => {
    const said = asked(call);
    expect(said).toContain(`${PROJECTION_STATEMENT_REFUSED_CODE}: `);
    expect(said).toMatch(/: This statement calls \w+\(\), /u);
  });

  it('gives what SQLite gives for those it takes, VAT\'s own among them', () => {
    expect(asked("group_concat(upper(v) || printf('%03d', length(v)), ',') || iif(v REGEXP '^20', json_array(1), '') || count(*)")).toBe('2020-02-29010[1]1');
  });
});

/** SQLite's own type and spelling of each call over each value, and what a reduce is given of the same. */
function spelled(calls: readonly string[], values: readonly string[]): { readonly own: unknown; readonly reduce: unknown } {
  const rows = values.map((value) => `(${value})`).join(', ');
  const columns = calls.flatMap((call, at) => [`typeof(${call}) AS t${String(at)}`, `quote(${call}) AS q${String(at)}`]).join(', ');
  const sql = `WITH t(v) AS (VALUES ${rows}) SELECT ${columns} FROM t`;
  return { own: database.query(sql), reduce: [...database.fixedRows(sql)] };
}

describe('a value that crosses JavaScript in a reduce', () => {
  it('of a date function has the type and the spelling SQLite gives it', () => {
    const modified = DATE_FUNCTIONS.filter((name) => !['strftime', 'timediff'].includes(name)).flatMap((name) => [`${name}(v)`, `${name}(v, '+1 day', 'start of month')`, `${name}(v, NULL)`, `${name}(v, 'subsec')`, `${name}(v, 'auto')`]);
    const { own, reduce } = spelled([...modified, "strftime('%s %J', v)", "strftime('%Y', v, '-1 year')", 'strftime(NULL, v)', "timediff(v, '2020-01-01')", 'timediff(v, NULL)', 'unixepoch(v) / 86400', "strftime(7, '2020-01-01')", "strftime(v, '2020-01-01')"], ["'2020-02-29 12:00:00.5'", '2458908.5', '2458908', '1700000000', "'no date'", "x'32'", 'NULL']);
    expect(reduce).toStrictEqual(own);
  });

  it('of a function of VAT\'s is a whole number or a text, in a check too', () => {
    const { own, reduce } = spelled(["regexp('a', v)", "v REGEXP 'b'", "regexp(NULL, v)", 'length(sha256(v))'], ["'a'", '1', 'NULL']);
    expect(reduce).toStrictEqual(own);
    expect((own as readonly unknown[])[0]).toEqual({ t0: 'integer', q0: '1', t1: 'integer', q1: '0', t2: 'null', q2: 'NULL', t3: 'integer', q3: '64' });
  });
});

describe('a date function in a reduce', () => {
  it.each([
    ["date(v, '+1 day')", '2020-03-01'],
    ["DATETIME ( v ) || ' ' || time(v)", '2020-02-29 00:00:00 00:00:00'],
    ['"unixepoch"(v)', 1_582_934_400],
    ["strftime('%j', v)", '060'],
    ["timediff(v, '2020-02-28')", '+0000-00-01 00:00:00.000'],
    ['[julianday](v)', 2_458_908.5],
  ])('answers %s of a stored date as SQLite does', (call, answer) => {
    expect(asked(call)).toBe(answer);
    expect(database.query(`WITH t(v) AS (VALUES ('2020-02-29')) SELECT ${call} AS x FROM t`)[0]?.['x']).toBe(answer);
  });

  it.each([
    ['date(v)', "'now'"],
    ['date(v)', "'NOW'"],
    ["datetime('2020-01-01', v)", "'localtime'"],
    ["datetime('2020-01-01', v)", "'utc'"],
    ["timediff(v, '2020-01-01')", "'now'"],
  ])('fails %s over %s, which the clock or the machine decides', (call, value) => {
    const said = asked(call, value);
    expect(said).toContain(`${PROJECTION_ROWS_UNREADABLE_CODE}: `);
    expect(said).toMatch(/: \w+\(\) was asked/u);
  });

  it.each(['date()', "Time( 'NOW' )", "strftime('%s')", "strftime('%s', 'now')", "timediff(v, 'now')", "datetime(v, '+1 day', 'localtime')", "datetime(v, 'utc')"])('refuses %s as it is written, whatever the rows', (call) => {
    const said = asked(`iif(v IS NULL, ${call}, '')`);
    expect(said).toContain(`${PROJECTION_STATEMENT_REFUSED_CODE}: `);
    expect(said).toMatch(/: This statement calls \w+\(\) for what the clock/u);
  });

  it.each([
    ['date(*)', 'This statement calls date() for what the clock'],
    ["datetime('subsec')", 'This statement calls datetime() for what the clock'],
    ["strftime('%s', 'SubSecond', '+1 day')", 'This statement calls strftime() for what the clock'],
    ["timediff(v, 'subsec')", 'This statement calls timediff() for what the clock'],
    ["date((('now')))", 'This statement calls date() for what the clock'],
    ['timediff(v)', 'wrong number of arguments to function timediff()'],
    ["timediff(v, v, v)", 'wrong number of arguments to function timediff()'],
  ])('refuses %s over no row at all', (call, said) => {
    const sql = `WITH t(v) AS (VALUES ('2020-01-01')) SELECT ${call} AS x FROM t WHERE 0`;
    for (const use of [() => database.fixedColumns(sql), () => [...database.fixedRows(sql)]]) {
      expect(use).toThrow(expect.objectContaining({ code: PROJECTION_STATEMENT_REFUSED_CODE, message: expect.stringContaining(said) as string }));
    }
  });

  it('is not what a format, or a text inside an argument, says', () => {
    expect(asked("strftime('now', v) || date(iif(v = 'now', '2020-01-01', v))")).toBe('now2020-02-29');
    expect(asked("strftime(('subsec'), v) || date(('2020-01-01'), 'subsec') || date(('n') || ('ow') || v)")).toBeNull();
  });

  it('may give its name to a WITH, beside a call of it', () => {
    const named = "WITH date(d) AS (SELECT '2020-02-29'), \"time\" (t) AS MATERIALIZED (VALUES (1)) SELECT date(d) || t AS x FROM date, time";
    expect([...database.fixedRows(named)]).toEqual([{ x: '2020-02-291' }]);
  });

  it('leaves `now` to a check, whose statements name no function of the reduce\'s', () => {
    expect(asked('date(v)')).toBe('2020-02-29');
    expect(database.query("SELECT date('now') IS NOT NULL AS x")).toEqual([{ x: 1 }]);
  });

  it('is asked for by its own name alone, whatever a reduce has read before', () => {
    expect(asked('date(v)')).toBe('2020-02-29');
    const [open] = [database.fixedRows('SELECT date(1) AS x')[Symbol.iterator]()];
    open.next();
    const sql = `SELECT "VAT_date" ('2020-01-01') AS x WHERE 0`;
    for (const use of [() => database.query(sql), () => database.columns(sql), () => database.fixedColumns(sql), () => [...database.fixedRows(sql)]]) {
      expect(use).toThrow(expect.objectContaining({ code: PROJECTION_STATEMENT_REFUSED_CODE, message: expect.stringContaining('no such function: vat_date') as string }));
    }
    expect(database.query('WITH vat_date(d) AS (VALUES (1)) SELECT d AS vat_time FROM vat_date')).toEqual([{ vat_time: 1 }]);
    open.return?.();
  });

  it('fails on a value when an argument may give `now`, and is not refused as it is written', () => {
    expect(asked("date(coalesce(v, 'now'))")).toBe('2020-02-29');
    expect(asked("date(coalesce(v, 'now'))", 'NULL')).toContain(`${PROJECTION_ROWS_UNREADABLE_CODE}: `);
  });
});

const NOT_TAKEN = 'a function was given a value it does not take, such as text that is not JSON or an ESCAPE of more than one character, or a sum is past what a whole number holds';
const givesNuls = new DatabaseSync(':memory:').prepare("SELECT 'a' || char(0) || 'b' AS x").get()?.['x'] === 'a\0b';

describe('the rows of a reduce\'s statement', () => {
  it('come one at a time, and the database takes a write once the reader stops', async () => {
    const lastFails = database.fixedRows("WITH c(i) AS (VALUES (1), (2), (3), (4)) SELECT iif(i = 4, json('{'), i) AS i FROM c");
    const seen: unknown[] = [];
    for (const { i } of lastFails) {
      seen.push(i);
      if (seen.length === 3) break;
    }
    expect(seen).toEqual([1, 2, 3]);
    await expect(database.writeReduce([])).resolves.toBeUndefined();
  });

  it('are of columns that are had, and its calls judged, before one is read', () => {
    expect(database.fixedColumns("SELECT 1 AS root, date('2020-01-01') AS n, json('{') AS bad")).toEqual(['root', 'n', 'bad']);
    for (const call of ['random()', "date('now')", 'nothing_such()']) {
      expect(() => database.fixedColumns(`SELECT ${call} AS n`)).toThrow(expect.objectContaining({ code: PROJECTION_STATEMENT_REFUSED_CODE }));
    }
  });

  it.each(['?', '?1', ':n'])('are refused over the placeholder %s, with what to write in its place', (placeholder) => {
    expect(asked(placeholder)).toBe(`${PROJECTION_STATEMENT_REFUSED_CODE}: This statement has the placeholder \`${placeholder}\`, and nothing is bound to a reduce's: write the value into the statement.`);
  });

  // Elsewhere the text arrives whole, and whoever takes the row refuses it.
  it.skipIf(givesNuls)('name the row and the column of a text with a NUL, where the runtime would give it cut', () => {
    const sql = "WITH t(k, v) AS (VALUES (3, 'c'), (1, 'a' || char(0) || 'made-up'), (2, 'b' || char(0))) SELECT k AS n, v AS \"the \"\"t\"\"\" FROM t ORDER BY k DESC -- so";
    expect(() => [...database.fixedRows(sql)]).toThrow(expect.objectContaining({ code: PROJECTION_ROWS_UNREADABLE_CODE, message: '`[1].the "t"` holds a NUL, which no reduce is given: leave such rows out in the SQL' }));
  });

  it('hold a text, a number or a blob as it is, a blob with a NUL too', () => {
    expect([...database.fixedRows("SELECT 'ab' AS t, x'610062' AS b, 1.5 AS r, 7 AS i, NULL AS z;")]).toEqual([{ t: 'ab', b: new Uint8Array([0x61, 0, 0x62]), r: 1.5, i: 7, z: null }]);
  });

  it.each([
    ['a table the run has not', 'SELECT * FROM blobs', PROJECTION_STATEMENT_REFUSED_CODE],
    ['a placeholder', 'SELECT ? AS x', PROJECTION_STATEMENT_REFUSED_CODE],
    ['a value it cannot read', "SELECT json('{bad') AS x", PROJECTION_ROWS_UNREADABLE_CODE],
    ['a pattern that is none', "SELECT regexp('(', 'x') AS x", PROJECTION_ROWS_UNREADABLE_CODE],
    ['a number past what a row may hold', 'SELECT 9223372036854775807 AS x', PROJECTION_ROWS_UNREADABLE_CODE],
    ['a limit that is no number', "SELECT 1 AS x LIMIT (SELECT 'x')", PROJECTION_ROWS_UNREADABLE_CODE],
  ])('tell %s, by whether the statement was wrong before it ran', (_what, sql, code) => {
    expect(() => [...database.fixedRows(sql)]).toThrow(expect.objectContaining({ code }));
  });

  it.each([
    ['regexp() was given a pattern or flags it cannot use, in the statement or in a row', 'regexp(v, 1)', "'(kept-back'"],
    [NOT_TAKEN, "json_extract('{}', v)", "'kept-back'"],
    [NOT_TAKEN, "'a' LIKE 'a' ESCAPE v", "'kept-back'"],
    [NOT_TAKEN, '(SELECT sum(9223372036854775807) FROM (SELECT 1 UNION ALL SELECT 2)) + v', '1'],
    ['a whole number is past what a row may hold', 'v + 0', '9007199254740993'],
    ['a LIMIT or an OFFSET is no whole number', '(SELECT count(*) FROM (SELECT 1 LIMIT (SELECT v FROM t)))', "'kept-back'"],
    ['a text or a blob is past the length SQLite allows', 'zeroblob(v)', '2147483647'],
  ])('say that %s, and never the value', (said, call, value) => {
    const message = asked(call, value);
    expect(message).toBe(`${PROJECTION_ROWS_UNREADABLE_CODE}: It failed on a row: ${said}.`);
  });
});
