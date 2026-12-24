/**
 * The run database: one run's projection, in memory, asked a question the fact
 * store was not written to answer.
 *
 * Everything the fact store does is keyed: `readExtent` hands back one tree's
 * rows, `readBlobFacts` one blob's. Stage 5's whole point is the unkeyed
 * question — *which resources are in this directory*, *which references have no
 * extension*, *how many sections does the deepest file have* — and none of them
 * are expressible as a key lookup.
 *
 * ## Two properties, and the second is the one that bites
 *
 * **Rows come back exactly as SQLite holds them, undecoded.** That is a
 * decision, not an omission: `decodeRows` can only run against a known
 * {@link StoredTableSpec}, and arbitrary SQL has no spec — `SELECT COUNT(*)`,
 * a join, an alias and an expression all produce columns no registry describes.
 * Decoding "where we can" would mean a boolean that arrives as `true` from one
 * query and `1` from another depending on whether the caller happened to select
 * a bare column, which is worse than one honest rule.
 *
 * **A query may not write.** The surface is a read, and a caller who can reach
 * `DELETE` through it can silently empty another process's cache — a store is
 * shared by every `vat` invocation on the machine.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  PROJECTION_TABLES,
  isProjectionTable,
  projectionColumnTypes,
  quoteIdentifier,
  splitProjectionByScope,
  storedRelationSpecs,
} from '@vibe-agent-toolkit/resources';
import { uncoveredBlobWrite } from '@vibe-agent-toolkit/resources/testing';
import { PROJECTION_STATEMENT_REFUSED_CODE } from '@vibe-agent-toolkit/schema';
import { isVatError, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hydrateRunDatabase, type RunDatabase } from '../src/run-database.js';
import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, openSqliteFactStore } from '../src/store.js';

import { FIRST_BLOB, hydrateEveryTable, sampleProjection, SECOND_BLOB } from './fixtures.js';

/** Asked after every refusal, to prove the refusal was real and not just a message. */
const COUNT_BLOBS = 'SELECT COUNT(*) AS n FROM "blobs"';

/**
 * A bound generous enough that only the WAL stall can trip it.
 *
 * The stall is 50 × 20 ms of blocking `Atomics.wait` — about a second — against
 * single-digit milliseconds for an honest open. Two orders of magnitude of
 * headroom, so this measures the defect and not the machine.
 */
const OPEN_BUDGET_MS = 300;

/** Every projection table, as the registry declares it. */
const TABLES = storedRelationSpecs().filter((spec) => isProjectionTable(spec));

/**
 * One table's declared columns, every row, in a stable order — the extent key
 * columns left out, since a run database files its one extent under a key
 * nothing else reads.
 *
 * @param run - Runs one statement on whichever database is being read
 * @param spec - The table
 * @returns Its rows, each serialized, sorted
 */
function rowsOf(
  run: (sql: string) => readonly Record<string, unknown>[],
  spec: (typeof TABLES)[number],
): string[] {
  const columns = projectionColumnTypes(spec).map(([column]) => quoteIdentifier(column)).join(', ');
  return run(`SELECT ${columns} FROM ${quoteIdentifier(spec.name)}`)
    .map((row) => JSON.stringify(row))
    .sort((a, b) => a.localeCompare(b));
}

let store: RunDatabase;

beforeEach(() => {
  store = hydrateEveryTable(sampleProjection([FIRST_BLOB, SECOND_BLOB]));
});

afterEach(async () => {
  await store.close();
});

/**
 * 🪤 **The file-backed configuration cannot simply be pointed at `:memory:`.**
 * Measured on Node 24.13.1: `PRAGMA journal_mode = WAL` on an in-memory
 * database is *accepted without throwing* and leaves the mode at `memory`. So
 * `enableWal`'s `catch` never fires, its `journalMode()` check never returns
 * `'wal'`, all 50 attempts burn a blocking `Atomics.wait`, and it ends at the
 * final `throw` — after about a second — with the wrong diagnosis: it names a
 * rollback journal, and this is a memory journal. So opening is asserted on,
 * not only reading back: routing the run database through the file-backed
 * `configure()` is the regression.
 */
describe('hydrateRunDatabase', () => {
  it('opens without throwing, and without the file-backed WAL stall', async () => {
    const before = performance.now();
    const opened = hydrateEveryTable(sampleProjection());
    const elapsed = performance.now() - before;
    await opened.close();

    expect(
      elapsed,
      'opening took long enough to be the WAL retry loop — the run database must bypass enableWal, '
      + 'which cannot succeed on an in-memory database and burns ~1s before throwing',
    ).toBeLessThan(OPEN_BUDGET_MS);
  });

  it('holds every row of the projection it was opened over', () => {
    const projection = sampleProjection([FIRST_BLOB, SECOND_BLOB]);

    expect(TABLES.filter((spec) => projection[spec.key].length > 0).length, 'the fixture fills no table')
      .toBeGreaterThan(0);
    for (const spec of TABLES) {
      const counted = store.query(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(spec.name)}`)[0]?.['n'];
      expect(counted, spec.name).toBe(projection[spec.key].length);
    }
  });

  it('holds exactly the mapped relations: no other table, no extents, no blob_keys', async () => {
    const projection = sampleProjection();
    const only = hydrateRunDatabase({ rootId: 'root-1', relations: new Map([['blobs', { rows: projection.blobs }]]) });
    try {
      expect(only.query(COUNT_BLOBS)[0]?.['n']).toBe(projection.blobs.length);
      for (const name of ['resource_realizations', 'extents', 'blob_keys', 'edges']) {
        expect(() => only.query(`SELECT 1 FROM ${quoteIdentifier(name)}`), name).toThrow(/no such table/u);
      }
    } finally {
      await only.close();
    }
  });

  it('refuses a name that is not a queryable relation, rather than creating it', () => {
    expect(() => hydrateRunDatabase({ rootId: 'root-1', relations: new Map([['extents', { rows: [] }]]) }))
      .toThrow(/not a queryable relation/u);
  });

  it('holds nothing across instances — each is its own projection', async () => {
    const other = hydrateEveryTable(sampleProjection([]));
    try {
      expect(other.query(COUNT_BLOBS)[0]?.['n']).toBe(0);
      expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
    } finally {
      await other.close();
    }
  });
});

describe('a refused statement carries a code, not only a message', () => {
  // The caller learns WHICH failure this is — the caller's statement, not the
  // store — from `code`, never from the words. One case per refusal site.
  it.each([
    ['a write', 'DELETE FROM "blobs"'],
    ['a second statement', 'SELECT 1; SELECT 2'],
    ['an unbound placeholder', 'SELECT ? AS x'],
    ['a name the schema lacks', 'SELECT "no_such_column" FROM "blobs"'],
    // A value over SQLite's length limit is built by the statement, not by the store.
    ['a value too big to build', 'SELECT zeroblob(2147483647) AS big'],
    // Two columns under one name: a row is keyed by name, so one value would be lost.
    ['two result columns sharing a name', 'SELECT 1 AS a, 2 AS a'],
  ])('%s', (_label, sql) => {
    let caught: unknown;
    try {
      store.query(sql);
    } catch (error) {
      caught = error;
    }
    expect(isVatError(caught, PROJECTION_STATEMENT_REFUSED_CODE), String(caught)).toBe(true);
  });
});

describe('columns', () => {
  it('names a statement\'s result columns in order, even when it would select no row', () => {
    // A zero-row answer is still an answer with a SHAPE: rows alone cannot say
    // which columns it had, so a document built from them would publish none.
    expect(store.columns('SELECT "contentKey" AS key, "encoding" FROM "blobs" WHERE 0')).toEqual(['key', 'encoding']);
  });

  it('binds the same parameters as query and runs nothing', () => {
    expect(store.columns('SELECT COUNT(*) AS n FROM "blobs" WHERE "encoding" = ?', 'utf-16le')).toEqual(['n']);
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });

  it('refuses what query refuses', () => {
    expect(() => store.columns('DELETE FROM "blobs"')).toThrow(/read/i);
    expect(() => store.columns('SELECT "no_such_column" FROM "blobs"')).toThrow(/no such column/);
  });

  // `columns` compiles and never steps, so a refusal SQLite raises only when a
  // statement runs is invisible to it. These two are decided from the compiled
  // statement's own shape, so both verbs refuse them — and identically.
  it.each([
    ['a write behind a WITH, which produces no result column', 'WITH x AS (SELECT 1) INSERT INTO "blobs" DEFAULT VALUES'],
    ['two result columns sharing a name', 'SELECT 1 AS a, 2 AS a'],
  ])('refuses %s, as query does', (_label, sql) => {
    const refusal = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    expect(isVatError(refusal(() => store.columns(sql)), PROJECTION_STATEMENT_REFUSED_CODE)).toBe(true);
    expect(isVatError(refusal(() => store.query(sql)), PROJECTION_STATEMENT_REFUSED_CODE)).toBe(true);
    // And nothing was written on the way to refusing.
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });
});

describe('query', () => {
  it('answers an aggregate no keyed read can express', () => {
    const rows = store.query(COUNT_BLOBS);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.['n'], 'two blobs were written').toBe(2);
  });

  it('answers a predicate over a non-key column', () => {
    const rows = store.query('SELECT "contentKey" FROM "blobs" WHERE "encoding" = ?', 'utf-16le');

    const byText = (a: unknown, b: unknown): number => String(a).localeCompare(String(b));
    expect(rows.map((row) => row['contentKey']).sort(byText))
      .toEqual([FIRST_BLOB, SECOND_BLOB].sort(byText));
  });

  it('returns an empty result rather than throwing when nothing matches', () => {
    expect(store.query('SELECT * FROM "blobs" WHERE "encoding" = ?', 'no-such-encoding')).toEqual([]);
  });

  it('hands back SQLite\'s own values, undecoded', () => {
    // `frontmatter` is a JSON column: stored as text, and it must come back as
    // text rather than as a parsed object. A caller selecting an expression over
    // it would otherwise get a different type than a caller selecting the
    // column, from the same store.
    const rows = store.query('SELECT "frontmatter" FROM "blobs" WHERE "contentKey" = ?', FIRST_BLOB);

    expect(typeof rows[0]?.['frontmatter'], 'a JSON column decoded itself on the way out').toBe('string');
  });

  it('refuses a statement that writes', () => {
    expect(() => store.query('DELETE FROM "blobs"')).toThrow(/read/i);
    // And the refusal is real, not a message: the rows are still there.
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });

  it('refuses a write hidden behind a leading comment or extra whitespace', () => {
    expect(() => store.query('  /* just looking */ DROP TABLE "blobs"')).toThrow(/read/i);
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });

  it('refuses a second statement smuggled after a legitimate select', () => {
    expect(() => store.query('SELECT 1; DELETE FROM "blobs"')).toThrow();
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });

  it('does not mistake a semicolon inside a string literal for a second statement', () => {
    // The separator scan has to understand literals, or every query about text
    // containing a `;` is refused — and headings, link text and frontmatter all
    // contain them.
    expect(store.query("SELECT ';' AS x")[0]?.['x']).toBe(';');
  });

  it("understands SQL's doubled-quote escape inside that literal", () => {
    // `'it''s; fine'` is ONE string. A scanner that ended the literal at the
    // second quote would see the `;` as top-level and refuse a valid query.
    expect(store.query("SELECT 'it''s; fine' AS x")[0]?.['x']).toBe("it's; fine");
  });

  it('does not mistake a semicolon inside a comment for a second statement', () => {
    expect(store.query('SELECT 1 AS x -- trailing ; comment')[0]?.['x']).toBe(1);
  });

  it('allows a single trailing semicolon, which terminates rather than separates', () => {
    expect(store.query('SELECT 1 AS x;')[0]?.['x']).toBe(1);
  });

  it('reports an unknown column as a legible error naming it', () => {
    // Stage 5 binds user text to column names and VAT ships no schema version,
    // so a column that moves simply breaks the caller's SQL. A raw SQLite error
    // reaching the user is what this guards against.
    expect(() => store.query('SELECT "noSuchColumn" FROM "blobs"')).toThrow(/noSuchColumn/);
  });

  it('rejects a closed store rather than answering from a dead connection', async () => {
    const doomed = hydrateEveryTable(sampleProjection());
    await doomed.close();

    expect(() => doomed.query('SELECT 1 AS n')).toThrow();
  });
});

/**
 * What a foreign database holds, so a leak is recognisable rather than inferred.
 *
 * The real target is `tmpdir/.vat-cache/<version>/projection-*`, whose rows are
 * link text, heading text and frontmatter from every repository on the machine.
 * A stand-in with one obvious string proves the same reachability without
 * needing that cache to exist.
 */
const FOREIGN_SECRET = 'not-this-repository';

/**
 * A real SQLite file that this store has no business reading.
 *
 * @param directory - Where to put it
 * @returns Its absolute path
 */
function writeForeignDatabase(directory: string): string {
  const path = safePath.join(directory, 'secret.db');
  const foreign = new DatabaseSync(path);
  foreign.exec('CREATE TABLE "secrets" ("k" TEXT, "v" TEXT)');
  foreign.exec(`INSERT INTO "secrets" VALUES ('client', '${FOREIGN_SECRET}')`);
  foreign.close();
  return path;
}

/**
 * Attach, and tolerate the statement-kind gate refusing to.
 *
 * 🪤 Deliberately not an assertion that it throws. Two independent guards stop a
 * foreign schema outliving a call — the kind gate refuses `ATTACH`, and the
 * detach sweep unwinds one that got through — and a test that pinned the first
 * here would go vacuous the moment the second was the one under examination. The
 * assertions that follow the call have to hold either way, which is the whole
 * point of there being two.
 *
 * @param path - The database to try to attach
 */
function attachIfTheGateLetsIt(path: string): void {
  try {
    store.query(`ATTACH DATABASE '${path}' AS smuggled`);
  } catch (error) {
    expect(String(error), 'refused, but for some other reason').toMatch(/SELECT/);
  }
}

describe('query cannot reach a database it was not opened on', () => {
  let directory: string;
  let secretPath: string;

  beforeEach(() => {
    directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-projection-attach-'));
    secretPath = writeForeignDatabase(directory);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('refuses ATTACH, which the engine itself accepts under query_only', () => {
    const fresh = safePath.join(directory, 'created-by-attach.db');

    expect(() => store.query(`ATTACH DATABASE '${fresh}' AS smuggled`)).toThrow(/SELECT/);
    // A name this test built inside its own `mkdtempSync` directory moments ago.
    expect(existsSync(fresh), 'the attach ran and left a file behind').toBe(false);
  });

  it('cannot carry an attached schema from one call into the next', () => {
    // The reproduction that matters: `vat resources check` runs every declared
    // check through ONE connection, so check `a` attaching and check `b` reading
    // is not a contrived sequence — it is the shape of the command.
    attachIfTheGateLetsIt(secretPath);

    expect(() => store.query('SELECT "v" FROM "smuggled"."secrets"')).toThrow(/no such table/i);
    // The gate refuses to prepare while any schema but main and temp is attached, so a call
    // that answers proves none survived.
    expect(store.query('SELECT 1 AS n')[0]?.['n'], 'a foreign schema survived the call that attached it').toBe(1);
  });
});

describe('query requires a statement that is a query', () => {
  it.each([
    ['ATTACH', "ATTACH DATABASE ':memory:' AS x"],
    ['PRAGMA', 'PRAGMA query_only = 0'],
    ['a PRAGMA that returns rows', 'PRAGMA table_info("blobs")'],
    ['EXPLAIN', 'EXPLAIN SELECT 1'],
    ['EXPLAIN QUERY PLAN', 'EXPLAIN QUERY PLAN SELECT 1'],
    ['a bare table name', '"blobs"'],
  ])('refuses %s, which cannot fail and so cannot be a check', (_kind, sql) => {
    // A statement SQLite accepts and that yields no rows is indistinguishable
    // from a check that passed, because selecting nothing is what success means
    // on the `resources.checks` surface.
    expect(() => store.query(sql)).toThrow(/SELECT/);
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });

  it.each([
    ['SELECT', 'SELECT 1 AS n', 'n'],
    ['a lower-case select', 'select 1 as n', 'n'],
    ['WITH', 'WITH c("n") AS (VALUES (1)) SELECT "n" FROM c', 'n'],
    ['VALUES', 'VALUES (1)', 'column1'],
    ['a leading line comment', '-- looking\nSELECT 1 AS n', 'n'],
    ['a leading block comment', '/* looking */ SELECT 1 AS n', 'n'],
  ])('accepts %s', (_kind, sql, column) => {
    expect(store.query(sql)[0]?.[column]).toBe(1);
  });

  it('refuses, from the engine\'s grammar, the writes a leading token cannot see', () => {
    // `WITH … DELETE` is real SQLite grammar and its first token is `WITH`, so
    // the kind gate passes it, and `RETURNING` gives it a result column, so the
    // result-shape check passes it too. SQLite will not compile it as a
    // subquery, and that is what refuses it — on `columns` and the compile
    // probe, which never step, as much as here. `query_only` still stands behind
    // a step: `statement-refusal.test.ts` proves it armed with no program gate in front.
    const write = 'WITH c(a) AS (VALUES (1)) DELETE FROM "blobs" RETURNING "contentKey"';
    expect(() => store.query(write)).toThrow(/^near "DELETE": syntax error\n.*how a PRAGMA or a write behind a WITH is refused/s);
    expect(() => store.columns(write)).toThrow(/^near "DELETE": syntax error\n.*how a PRAGMA or a write behind a WITH is refused/s);
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });
});

describe('what follows the terminating semicolon', () => {
  it.each([
    ['a line comment', 'SELECT 1 AS n; -- done'],
    ['a block comment', 'SELECT 1 AS n; /* done */'],
    ['both, over several lines', 'SELECT 1 AS n;\n-- see ADR-14\n/* and this */\n'],
  ])('accepts %s, which SQLite would not have run anyway', (_kind, sql) => {
    // A `resources.checks` statement written as a YAML block scalar ending
    // `…;  -- see ADR-14` used to become a "could not run" ERROR finding and
    // fail the adopter's gate over a comment.
    expect(store.query(sql)[0]?.['n']).toBe(1);
  });

  it.each([
    ['a second statement', 'SELECT 1 AS n; DELETE FROM "blobs"'],
    ['a second statement hidden behind a comment', 'SELECT 1 AS n; -- ok\nDELETE FROM "blobs"'],
    ['a stray literal, which SQLite would also discard', "SELECT 1 AS n; 'leftover'"],
  ])('still refuses %s', (_kind, sql) => {
    expect(() => store.query(sql)).toThrow(/single statement/);
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });
});

describe('the separator scan agrees with SQLite on all four quoting forms', () => {
  // The guard on the guard. SQLite accepts `'…'`, `"…"`, `` `…` `` and `[…]`,
  // and a scanner that knows only some of them DESYNCHRONISES: it walks into the
  // form it does not know, mistakes a character inside for a delimiter, and
  // swallows the real `;` — so the guard passes and SQLite silently discards the
  // smuggled tail. These cases are chosen for what a refactor would break.
  it.each([
    ['a double-quoted identifier', 'SELECT 1 AS "a;b"', 'a;b'],
    ['a back-quoted identifier', 'SELECT 1 AS `a;b`', 'a;b'],
    ['a bracketed identifier', 'SELECT 1 AS [a;b]', 'a;b'],
    ['a doubled quote inside a double-quoted identifier', 'SELECT 1 AS "a""b;c"', 'a"b;c'],
    ['a doubled back-quote', 'SELECT 1 AS `a``b;c`', 'a`b;c'],
    ['a line-comment opener inside brackets', 'SELECT 1 AS [a--b]', 'a--b'],
    ['a block-comment opener inside brackets', 'SELECT 1 AS [a/*b]', 'a/*b'],
  ])('accepts a legitimate %s holding a semicolon', (_form, sql, column) => {
    expect(store.query(sql)[0]?.[column]).toBe(1);
  });

  it('accepts an unterminated block comment, which really does swallow the rest', () => {
    // Not a hole: SQLite runs the same text the same way (measured on Node
    // 24.13.1 — it returns the one row), so the `DELETE` is a comment to both.
    expect(store.query('SELECT 1 AS n /* still a comment ; DELETE FROM "blobs"')[0]?.['n']).toBe(1);
    expect(store.query(COUNT_BLOBS)[0]?.['n']).toBe(2);
  });

  it.each([
    ['a double-quoted identifier', 'SELECT 1 AS "a;b"; DELETE FROM "blobs"'],
    ['a back-quoted identifier holding an apostrophe', "SELECT 1 AS `a'b`; DELETE FROM \"blobs\""],
    ['a bracketed identifier', 'SELECT 1 AS [a;b]; DELETE FROM "blobs"'],
    ['a string literal', 'SELECT \'x;y\' AS n; DELETE FROM "blobs"'],
    ['a doubled double-quote', 'SELECT 1 AS "a""b"; DELETE FROM "blobs"'],
    ['a doubled back-quote', 'SELECT 1 AS `a``b`; DELETE FROM "blobs"'],
    ['a bracket opener inside a string literal', 'SELECT \'[\' AS n; DELETE FROM "blobs"'],
    ['a bracket SQLite itself ends at the first ]', 'SELECT 1 AS [a]]b]; DELETE FROM "blobs"'],
  ])('refuses a second statement smuggled past %s', (_form, sql) => {
    expect(() => store.query(sql)).toThrow(/single statement/);
    expect(store.query(COUNT_BLOBS)[0]?.['n'], 'the smuggled DELETE ran').toBe(2);
  });
});

/** Two anonymous slots, so the under- and over-bound cases have room on both sides. */
const TWO_SLOTS = 'SELECT ? AS x, ? AS y';

describe('every placeholder must be bound', () => {
  // 🚨 The engine refuses ONE direction. Over-binding throws `column index out
  // of range` at bind time; under-binding binds SQL NULL, every comparison
  // against it is false, and the statement returns zero rows at exit 0 — which
  // on a surface where "selected nothing" is success is a check that passes
  // while asserting nothing. Measured through `vat resources query` before this
  // gate existed: `WHERE "encoding" = ?` with no value reported `n: 0`,
  // `status: success`. `StatementSync` exposes no parameter count (Node
  // 24.13.1), so the count is derived by the same scanner the separator gate
  // uses — which is what the literal-and-comment cases below are checking.
  it('refuses an under-bound statement, naming both counts', () => {
    expect(() => store.query('SELECT "contentKey" FROM "blobs" WHERE "encoding" = ?'))
      .toThrow(/1 placeholder.*0 values? (was|were) bound/s);
    expect(() => store.query(TWO_SLOTS, 'a'))
      .toThrow(/2 placeholders.*1 value was bound/s);
  });

  it('refuses an over-bound statement with the same message, not the engine\'s', () => {
    expect(() => store.query('SELECT ? AS x', 'a', 'b'))
      .toThrow(/1 placeholder.*2 values were bound/s);
  });

  it('accepts a statement whose every placeholder is bound', () => {
    expect(store.query(TWO_SLOTS, 'a', 'b')).toEqual([{ x: 'a', y: 'b' }]);
  });

  it.each([
    ['a string literal', "SELECT '?' AS q, ? AS x"],
    ['a doubled-quote escape inside a string literal', "SELECT 'it''s ?' AS q, ? AS x"],
    ['double quotes', 'SELECT 1 AS "a?b", ? AS x'],
    ['back-quotes', 'SELECT 1 AS `a?b`, ? AS x'],
    ['brackets', 'SELECT 1 AS [a?b], ? AS x'],
    ['a line comment', 'SELECT ? AS x -- was it ?\n'],
    ['a block comment', 'SELECT /* ? or ? */ ? AS x'],
  ])('does not count a ? inside %s', (_form, sql) => {
    expect(store.query(sql, 'a').at(0)?.['x']).toBe('a');
  });

  it.each([
    ['SELECT :a AS x', ':a'],
    ['SELECT @a AS x', '@a'],
    ['SELECT $a AS x', '$a'],
    ['SELECT ?2 AS x, ?1 AS y', '?2'],
    ['SELECT ?1 AS x', '?1'],
    ['SELECT ? AS x, ?3 AS y', '?3'],
  ])(
    'refuses a placeholder positional values cannot reach on every supported Node: %s',
    (sql, form) => {
      // `StatementSync` never binds positional values into a `:a` slot, and on
      // the declared floor it does not bind them into `?NNN` either — measured,
      // Node 22.13.0, 22.14.0 and 22.16.0 throw `column index out of range` for
      // `SELECT ?1 AS x` with one value, while 22.22.3 and 24.x bind it. The
      // engine's message is about a column, for a statement with no column
      // problem; a form that works on one supported runtime and fails on
      // another is refused on all of them, by name, however many values arrive.
      expect(() => store.query(sql, 'a', 'b', 'c')).toThrow(`numbered parameter (\`${form}\`)`);
      expect(() => store.query(sql)).toThrow(/named or numbered parameter/);
    },
  );
});

/**
 * The fact store has no SQL surface, and the same SQL must still get the same
 * answer whether or not one was on disk: its file is read with a raw
 * connection, and the run database through `query`.
 */
describe('the file-backed fact store answers no SQL, and holds what the run database holds', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-projection-query-'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('has no query, columns or writeDerived at runtime, only the port', async () => {
    // The type says so (the factory returns `FactStore`); this pins that no
    // method hides behind the narrowed type either. A statement there would
    // answer from every repository on the machine.
    const onDisk = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
    try {
      // @ts-expect-error -- the port has no SQL surface
      expect(onDisk.query).toBeUndefined();
      // @ts-expect-error -- the port has no SQL surface
      expect(onDisk.columns).toBeUndefined();
      // @ts-expect-error -- a lens's rows never reach the fact store
      expect(onDisk.writeDerived).toBeUndefined();
    } finally {
      await onDisk.close();
    }
  });

  it('returns the same rows from every table as the run database, for the same projection', async () => {
    const writer = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
    const { blobs, extent } = splitProjectionByScope(sampleProjection([FIRST_BLOB, SECOND_BLOB]));
    await writer.writeBlobFacts(uncoveredBlobWrite(blobs));
    await writer.writeExtent({ rootId: 'root-1', treeHash: 'tree-aaa' }, extent);
    await writer.close();

    const onDisk = new DatabaseSync(safePath.join(directory, 'projection.db'), { readOnly: true });
    try {
      const fromDisk = (sql: string): readonly Record<string, unknown>[] =>
        onDisk.prepare(sql).all() as readonly Record<string, unknown>[];
      for (const spec of TABLES) {
        expect(rowsOf((sql) => store.query(sql), spec), spec.name).toEqual(rowsOf(fromDisk, spec));
      }
      expect(rowsOf(fromDisk, PROJECTION_TABLES.blobs), 'the control is empty — the comparison is vacuous')
        .toHaveLength(2);
    } finally {
      onDisk.close();
    }
  });
});
