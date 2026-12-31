/**
 * `vat resources query`'s two pure pieces: the report it publishes, and the
 * message it substitutes for an engine-level refusal.
 *
 * Both are exported for this reason and no other — the command itself spawns a
 * crawl, opens a database and calls `process.exit`, so a system test can prove
 * it runs but is a poor place to pin field names or the exact wording a user is
 * shown. These are pure: no file system, no clock, no exit.
 */

import { PROJECTION_STATEMENT_REFUSED_CODE, PROJECTION_TABLES, allDerivedSpecs, isProjectionTable, storedRelationSpecs } from '@vibe-agent-toolkit/resources';
import { VatError } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import {
  RESOURCES_QUERY_REPORT_SCHEMA,
  type ResourcesQueryReport,
} from '../../src/commands/resources/query-schema.js';
import {
  answerStatement,
  buildProjectionQueryReport,
  type ProjectionQueryPayloadInput,
} from '../../src/commands/resources/query.js';
import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import {
  describedFailure,
  describeQueryFailure,
  NOTHING_UNHYDRATED,
  RelationRefusedError,
  refusedStatement,
  type UnhydratedRelations,
} from '../../src/utils/projection-query.js';

/** Every derived relation absent, as in a run whose statements named none of them. */
const NONE_EVALUATED: UnhydratedRelations = { absent: new Set(allDerivedSpecs().map((spec) => spec.name)), withheld: new Map(), ofModules: [], idle: [] };
/** Nothing absent: the compile probe, which carries every relation. */
const ALL_PRESENT: UnhydratedRelations = NOTHING_UNHYDRATED;

/** A stand-in for whatever a statement selected. Two rows, so a count of 1 cannot pass. */
const ROWS: readonly Record<string, unknown>[] = [
  { path: 'docs/a.md', headingCount: 3 },
  { path: 'docs/b.md', headingCount: 1 },
];

/**
 * One report, with only the fields a given test is about stated.
 *
 * The defaults are deliberately unremarkable and deliberately DISTINCT from one
 * another: no two of them share a value, so a test that pins a field is pinning
 * that field rather than accidentally matching its neighbour. Overriding is how
 * a test says what it is about. Every report is parsed with the published
 * schema, so a field the schema would refuse is red here, not only on stdout.
 */
function reportFor(overrides: Partial<ProjectionQueryPayloadInput> = {}): ResourcesQueryReport {
  const report = buildProjectionQueryReport({
    columns: ['path', 'headingCount'],
    rows: ROWS,
    membersEnumerated: 7,
    root: '/corpus',
    population: 'derived',
    lensPopulation: 'none',
    durationMs: 1060,
    populationMs: 190,
    lensMs: 27,
    // Required on the input, and stated here rather than left to a test that
    // happens to override it: a document built without it took the bounds
    // helper's `includes` on `undefined`, which typecheck cannot catch because
    // test files are not typechecked.
    lensesEvaluated: [],
    maps: {}, reduces: {},
    rowSetFindings: [],
    ...overrides,
  });
  RESOURCES_QUERY_REPORT_SCHEMA.parse(report);
  return report;
}

/** The report's own `data` — the query's part of the envelope. */
function reportData(overrides: Partial<ProjectionQueryPayloadInput> = {}): Record<string, unknown> {
  return reportFor(overrides).data as unknown as Record<string, unknown>;
}

describe('the query report', () => {
  it('counts the POPULATION as examined, so zero rows over a populated tree is ok', () => {
    // 🔑 The denominator is what the statement ran OVER, never what it
    // selected: "nothing matched" is an answer, and publishing it as a finding
    // would fail every query whose honest answer is empty.
    const report = reportFor({ rows: [], membersEnumerated: 7 });

    expect(report.status).toBe('ok');
    expect(report.examined).toBe(7);
    expect(report.findings).toEqual([]);
    expect((report.data as { rows: unknown[] }).rows).toStrictEqual([]);
  });

  it('publishes the rows AND fails on a routed data file with no rows: the answer omits it, the finding names it', () => {
    const report = reportFor({
      rowSetFindings: [{ code: 'DATA_FILE_NO_ROWS', severity: 'error', message: "'bad/package.json' ... defective DATA_PARSE_ERROR", location: 'bad/package.json', fix: 'fix the file' }],
    });

    expect(report.status).toBe('findings');
    expect(report.summary.errors).toBe(1);
    expect(report.findings.map(({ code, location }) => ({ code, location }))).toStrictEqual([{ code: 'DATA_FILE_NO_ROWS', location: 'bad/package.json' }]);
    expect((report.data as { rows: unknown[] }).rows).toStrictEqual(ROWS);
  });

  it('says how many files each map read, and nothing of maps when the statement reached none', () => {
    const maps = { raw_words: { files: 3, dropped: { '.bin': 2 } } };
    expect(reportData({ maps })['maps']).toEqual(maps);
    expect(reportData()).not.toHaveProperty('maps');
  });

  it('publishes the columns even when the statement selected no row', () => {
    // Rows alone cannot carry the shape of an empty answer.
    expect(reportData({ rows: [], columns: ['path'] })['columns']).toEqual(['path']);
  });

  it('reports where the lens population came from, beside the resources population', () => {
    expect(reportData({ lensPopulation: 'store' })['lensPopulation']).toBe('store');
    expect(reportData({ lensPopulation: 'derived' })['lensPopulation']).toBe('derived');
    expect(reportData({ lensPopulation: 'none' })['lensPopulation']).toBe('none');
  });

  it('reports where its rows came from, which is the only cache tell there is', () => {
    // 🔑 The field this document exists to carry. A correct store hit and a
    // correct re-derivation produce byte-identical rows, so nothing in `rows`
    // can answer "did the cache work" — only this can, and only because the
    // command observes contributor records rather than inspecting the result.
    const served = reportData({ population: 'store' });
    const derived = reportData({ population: 'derived' });

    expect(served['population']).toBe('store');
    expect(derived['population']).toBe('derived');
    // The discriminator: two documents that differ ONLY in the tell.
    expect(served['population']).not.toBe(derived['population']);
  });

  it('says what the population cost, so the tell is a number and not just a label', () => {
    // 🔑 The companion to `population`. Measured on this repository with the
    // parse cache warm, the two origins are 1.16-1.18 s derived against
    // 0.29-0.31 s served, so a reader who is told only `population: store` has
    // to take the saving on faith. The millisecond inputs below are STAND-INS
    // chosen to serialize distinctly, not measurements.
    const served = reportData({ population: 'store', populationMs: 294 });
    const derived = reportData({ population: 'derived', populationMs: 1170 });

    // 5e-11 windows: EXACTNESS assertions, not tolerances.
    expect(served['populationSecs']).toBeCloseTo(0.294, 10);
    expect(derived['populationSecs']).toBeCloseTo(1.17, 10);
  });

  it('reports the population cost separately from the whole run', () => {
    // 🪤 The two are NOT the same number and must not be wired to the same
    // input: the run's wall time is the envelope's `durationMs`; the population
    // is the shared setup inside it.
    const report = reportFor({ durationMs: 1500, populationMs: 400 });

    expect(report.durationMs).toBe(1500);
    expect((report.data as { populationSecs: number }).populationSecs).toBeCloseTo(0.4, 10);
  });

  it('keeps a sub-millisecond population non-zero', () => {
    // 🔑 Why the measurement is `performance.now()`: a warm store population
    // can land under a millisecond, and a rounded `0` reads as "not measured".
    const data = reportData({ populationMs: 0.4 });

    expect(data['populationSecs']).toBeCloseTo(0.0004, 10);
    expect(data['populationSecs']).not.toBe(0);
  });

  it('publishes what the LENS cost, as a field of its own', () => {
    // 🚨 `lensSecs` once shipped with no test naming it. Distinct from
    // `populationMs` in the fixture so wiring the two to one input is red.
    const report = reportFor({ populationMs: 400, lensMs: 27 });
    const data = report.data as { lensSecs: number; populationSecs: number };

    expect(data.lensSecs).toBeCloseTo(0.027, 10);
    expect(data.populationSecs).toBeCloseTo(0.4, 10);
    // 🔑 The two spans are DISJOINT; neither may exceed the run containing both.
    expect((data.populationSecs + data.lensSecs) * 1000).toBeLessThanOrEqual(report.durationMs ?? 0);
  });

  it('places the population cost immediately after the population origin', () => {
    // Field ORDER is part of the shape: the pair reads as a pair only adjacent.
    const keys = Object.keys(reportData());

    expect(keys[keys.indexOf('population') + 1]).toBe('populationSecs');
  });

  it('publishes no `engine` field, because there is only one engine now', () => {
    // ⚠️ A deliberate ABSENCE, pinned. The statement always runs against a
    // per-run in-memory database; the two-root system test is what can fail on
    // the defect the old field described — this pins only the shape.
    const data = reportData();

    expect(data).not.toHaveProperty('engine');
    expect(data['population']).toBe('derived');
  });

  it('publishes the rows and the root, and no second count beside `rows`', () => {
    const data = reportData();

    expect(data['rows']).toEqual(ROWS);
    expect(data['root']).toBe('/corpus');
    // `rows.length` is the count; a `rowCount` beside it is a second answer.
    expect(data).not.toHaveProperty('rowCount');
  });
});

describe('the failure message', () => {
  it('lists the columns of a table the statement named, when a column was not found', () => {
    // The case this wrapper was written for. VAT ships no schema version, so a
    // renamed column simply breaks a user's SQL; `no such column: contentHash`
    // alone does not say what it is called now, and this is where that is
    // answered.
    const message = describeQueryFailure(
      'SELECT contentHash FROM blobs',
      'no such column: contentHash',
      NONE_EVALUATED,
    );

    expect(message).toContain('no such column: contentHash');
    expect(message).toContain(PROJECTION_TABLES.blobs.name);
    expect(message).toContain('contentKey');
    // Only the table that was named — a listing of all thirteen would bury it.
    expect(message).not.toContain(PROJECTION_TABLES.blobSections.name);
  });

  it('diagnoses a missing column from the relations the statement names, never from words in a literal', () => {
    // The run holds resource_realizations and not resources; 'packages/resources/%' is a string.
    const held: UnhydratedRelations = {
      absent: new Set(['resources', ...allDerivedSpecs().map((spec) => spec.name)]),
      withheld: new Map(),
      ofModules: [], idle: [],
    };
    const message = describeQueryFailure(
      "SELECT pth FROM resource_realizations WHERE path LIKE 'packages/resources/%'",
      'no such column: pth',
      held,
    );

    expect(message).toContain('no such column: pth');
    expect(message).toContain(`resource_realizations(${PROJECTION_TABLES.resourceRealizations.columns.join(', ')})`);
    expect(message).not.toContain('did not hydrate');
  });

  it('names no relation from a comment either', () => {
    const message = describeQueryFailure('SELECT pth FROM blobs -- see edges', 'no such column: pth', NONE_EVALUATED);

    expect(message).not.toContain('did not hydrate');
    expect(message).toContain('blobs(');
  });

  it('lists every table when the statement named none of them', () => {
    const message = describeQueryFailure('SELECT * FROM nope', 'no such table: nope', NONE_EVALUATED);

    expect(message).toContain('no such table: nope');
    for (const spec of storedRelationSpecs().filter(isProjectionTable)) {
      expect(message).toContain(spec.name);
    }
  });

  it.each([
    ['edges', 'SELECT COUNT(*) FROM edges', 'no such table: edges'],
    ['a schema-qualified spelling', 'SELECT COUNT(*) FROM main.edges', 'no such table: main.edges'],
    ['another case', 'SELECT COUNT(*) FROM EDGES', 'no such table: EDGES'],
  ])('explains an absent relation as one this run did not hydrate: %s', (_what, sql, engine) => {
    // 🚨 The run database has no table for a relation the run did not hydrate
    // or no lens filled, so this engine message is that refusal — not a typo. A
    // listing of "what you could have named" would include the very relation
    // SQLite just said is missing, and read as a contradiction.
    const message = describeQueryFailure(sql, engine, NONE_EVALUATED);

    expect(message).toContain(engine);
    expect(message).toMatch(/edges, which this run did not hydrate/su);
    expect(message).toContain('Name it as an identifier in this statement');
  });

  it('names EVERY derived relation from the registry, not a hand-kept list', () => {
    for (const spec of allDerivedSpecs()) {
      expect(describeQueryFailure(`SELECT * FROM ${spec.name}`, `no such table: ${spec.name}`, NONE_EVALUATED))
        .toContain('which this run did not hydrate');
    }
  });

  it('treats an absent projection table exactly as an absent derived one, and lists none of its columns', () => {
    const absent: UnhydratedRelations = { absent: new Set(['blobs']), withheld: new Map(), ofModules: [], idle: [] };
    const message = describeQueryFailure('SELECT contentKey FROM blobs', 'no such table: blobs', absent);

    expect(message).toContain('blobs, which this run did not hydrate');
    expect(message).not.toContain('contentKey,');
  });

  it('names the spellings the planner reads, when a relation was reached only as a single-quoted string', () => {
    // SQLite takes `FROM 'blobs'` as the table; the planner reads a single-quoted name as a string.
    const absent: UnhydratedRelations = { absent: new Set(['blobs']), withheld: new Map(), ofModules: [], idle: [] };
    const message = describeQueryFailure("SELECT COUNT(*) FROM 'blobs'", 'no such table: blobs', absent);

    expect(message).toContain('blobs, "blobs", [blobs], `blobs`');
    expect(message).toContain("A single-quoted 'blobs' is a string, not a name");
  });

  it('says the same of a table of a map no statement reaches, in any case, and only of a map config names', () => {
    const idle: UnhydratedRelations = { absent: new Set(), withheld: new Map(), ofModules: [], idle: ['raw_words__<table>'] };
    const said = (table: string): string => describeQueryFailure(`SELECT 1 FROM '${table}'`, `no such table: ${table}`, idle);

    expect(said('Raw_words__hits')).toContain("A single-quoted 'Raw_words__hits' is a string, not a name");
    for (const other of ['raw_word__hits', 'raw_words']) expect(said(other)).not.toContain('single-quoted');
  });

  it('names why a WITHHELD relation is absent, and lists none of its columns', () => {
    const withheld: UnhydratedRelations = {
      absent: new Set(['resource_realizations']),
      withheld: new Map([['resource_realizations', 'it has a root-relative path column and no `root` column']]),
      ofModules: [], idle: [],
    };
    const message = describeQueryFailure('SELECT path FROM resource_realizations', 'no such table: resource_realizations', withheld);

    expect(message).toContain('resource_realizations, which this run withheld: it has a root-relative path column');
    expect(message).not.toContain('pathLower');
  });

  it('refuses a statement naming a REFUSED relation before it runs, with that lens\'s code and fix', () => {
    // 🚨 Decided from the relations the statement NAMES, never from the engine's text: SQLite
    // names only the FIRST missing table, so a typo beside `changed_files` used to hide the
    // lens's refusal behind "no such table: typo_tbl" and a USAGE_INVALID that was not the fix.
    const refusals = new Map([['changed_files', { refused: 'Pass --base <ref>.', refusal: 'INPUT_UNREADABLE' as const }]]);

    const error = refusedStatement('SELECT t.x, c.path FROM typo_tbl t, changed_files c', refusals);

    expect(refusalCodeOf(error)).toBe('INPUT_UNREADABLE');
    expect(error?.message).toContain('could not be evaluated for this run: Pass --base <ref>.');
    expect(error?.message).not.toContain('Name it as an identifier');
  });

  it('refuses nothing a statement does not name: a comment or a literal mentioning the relation is not a read', () => {
    const refusals = new Map([['changed_files', { refused: 'Pass --base <ref>.', refusal: 'USAGE_INVALID' as const }]]);

    expect(refusedStatement("SELECT 'changed_files' AS x -- changed_files", refusals)).toBeUndefined();
    expect(refusedStatement('SELECT path FROM resource_realizations', refusals)).toBeUndefined();
  });

  it.each([
    'SELECT COUNT(*) AS changed_files FROM resource_realizations',
    'SELECT COUNT(*) as Changed_Files FROM resource_realizations',
    'SELECT COUNT(*) AS "changed_files" FROM resource_realizations',
    'SELECT COUNT(*) AS\n  [changed_files] FROM resource_realizations',
  ])('refuses nothing for a column alias spelled like the relation: %s', (sql) => {
    const refusals = new Map([['changed_files', { refused: 'Pass --base <ref>.', refusal: 'USAGE_INVALID' as const }]]);

    expect(refusedStatement(sql, refusals)).toBeUndefined();
  });

  it.each([
    ['opening a WITH', 'WITH changed_files AS (SELECT 1 AS path) SELECT path FROM changed_files'],
    ['RECURSIVE, quoted and with a column list', 'with recursive "Changed_Files"(path) as (select 1) select path from changed_files'],
    ['after another CTE', 'WITH a AS (SELECT 1), changed_files AS (SELECT 2 AS path) SELECT path FROM changed_files'],
    ['MATERIALIZED', 'WITH changed_files AS NOT MATERIALIZED (SELECT 1 AS path) SELECT path FROM changed_files'],
  ])('refuses a CTE named changed_files, %s, as a reserved name — never with the --base remedy', (_what, sql) => {
    // With or without a base: the name is the relation's, so the CTE either shadows it or trips its refusal.
    for (const refusals of [new Map(), new Map([['changed_files', { refused: 'Pass --base <ref>.', refusal: 'USAGE_INVALID' as const }]])]) {
      const error = refusedStatement(sql, refusals);

      expect(refusalCodeOf(error)).toBe('USAGE_INVALID');
      expect(error?.message).toBe('`changed_files` is a reserved relation name; rename the CTE.');
    }
  });

  it('refuses no CTE of another name, nor a statement that only mentions one in a literal', () => {
    expect(refusedStatement('WITH changes AS (SELECT path FROM resource_realizations) SELECT path FROM changes', new Map())).toBeUndefined();
    expect(refusedStatement("SELECT 'WITH changed_files AS (' AS x FROM resource_realizations", new Map())).toBeUndefined();
  });

  it('still refuses a statement that reads the relation beside an alias of the same name', () => {
    const refusals = new Map([['changed_files', { refused: 'Pass --base <ref>.', refusal: 'USAGE_INVALID' as const }]]);

    expect(refusalCodeOf(refusedStatement('SELECT COUNT(*) AS changed_files FROM changed_files', refusals))).toBe('USAGE_INVALID');
  });

  it('keeps a statement failure\'s own code and never reads a code out of the engine\'s text', () => {
    const engine = new VatError(PROJECTION_STATEMENT_REFUSED_CODE, 'no such table: changed_files');

    expect(refusalCodeOf(describedFailure('SELECT path FROM changed_files', engine, ALL_PRESENT))).toBe('USAGE_INVALID');
  });

  it('does not call a name that is no relation unhydrated', () => {
    expect(describeQueryFailure('SELECT * FROM edgesx', 'no such table: edgesx', NONE_EVALUATED))
      .not.toContain('did not hydrate');
  });

  it('leaves a refusal that is not about a name exactly as the engine phrased it', () => {
    // 🪤 A write refusal and a second-statement refusal are not answered by a
    // column list. Appending one says the problem is the schema when the problem
    // is what the caller asked for — and a wrapper that decorates every failure
    // identically teaches the reader to skip the decoration, which costs the
    // case above.
    const write = describeQueryFailure(
      'DELETE FROM blobs',
      'attempt to write a readonly database',
      NONE_EVALUATED,
    );

    expect(write).toBe('attempt to write a readonly database');
    expect(write).not.toContain('contentKey');
  });
});

describe('answerStatement', () => {
  const finding = { code: 'DATA_FILE_NO_ROWS', severity: 'error', message: "'package.json' has no rows", location: 'package.json', fix: 'fix the file' } as const;
  const refusal = new RelationRefusedError('INPUT_UNREADABLE', 'This statement reads workspace_packages, refused');
  const refusing = (): never => {
    throw refusal;
  };

  it('answers with the columns and rows when the statement runs', () => {
    const answer = answerStatement({ sql: 'SELECT 1', parameters: [], ask: () => ROWS, columnsOf: () => ['path'] }, { membersEnumerated: 7, rowSetFindings: [finding] });
    expect(answer).toStrictEqual({ columns: ['path'], rows: ROWS });
  });

  it('carries the data findings beside a refused statement, so the refusal publishes what check publishes', () => {
    const answer = answerStatement({ sql: 'SELECT 1', parameters: [], ask: refusing, columnsOf: refusing }, { membersEnumerated: 7, rowSetFindings: [finding] });
    expect(answer).toMatchObject({ refused: refusal, finished: { examined: 7, data: null } });
    expect('finished' in answer && answer.finished.findings.map(({ code, location }) => ({ code, location }))).toStrictEqual([{ code: 'DATA_FILE_NO_ROWS', location: 'package.json' }]);
  });
});
