/**
 * The commit-replay arm's judgement, over fakes: what its one query asks, when two
 * runs are equal, what each run's counters and outcome dump say, and how a carried
 * store's commits fold into a report. No `vat` runs here; the system file runs one.
 *
 * Planted reds, each seen failing for the stated reason and reverted. The observable is the
 * assertion named; a correct build stays green on it because the rule it holds is the arm's own.
 *
 * - `relationQuery` without its closing `ORDER BY relation, row_json`: "closes the compound select"
 *   sees a statement that ends at the last `FROM`. A correct build always closes it.
 * - `judgeRuns` comparing rows without first failing a run that exited non-zero or returned none:
 *   "two refusals that are alike fail" sees `equal: true` and no failure for two exit-2 runs. A
 *   correct build never reports a refusal as equal.
 * - `judgeRuns` comparing only the row count: "an unequal pair fails and names the first
 *   differing row" sees `equal: true` for two runs with one row's text changed.
 * - `comparableDocument` keeping `durationMs`: "a timing or population field is not a difference"
 *   sees `equal: false`. A correct build strips exactly those fields.
 * - `reducesOf` returning 0 for an absent counter: "a build without the counters is refused" sees
 *   a row instead of a refusal naming the first absent counter.
 * - `reportOf` listing a commit that recomputed nothing: "lists the commits that recomputed, with
 *   their subjects' names" sees the unchanged commit among them.
 * - `comparesAt` returning true for every index: "compares at every n-th commit, counting from the
 *   first" sees `true` at index 1 for 2.
 * - `planEdits` appending a Markdown comment to `package.json`: "an edited JSON file still parses"
 *   sees a `SyntaxError` from the parse. A correct build appends only whitespace to JSON.
 */

import { describe, expect, it } from 'vitest';

import {
  type CapturedCommit,
  comparesAt,
  judgeRuns,
  parseQueryRun,
  parseRelationListing,
  queryEnvironment,
  recomputedSubjects,
  reducesOf,
  relationQuery,
  reportOf,
} from '../src/facets/perf/reduce-replay.js';
import { ARM_REFUSED_CODE, armDirectoriesAt } from '../src/harness/arm-dirs.js';
import { type EditSpec, planEdits } from '../src/harness/edit-step.js';

type Counters = Parameters<typeof reducesOf>[0];

/** One row of the replay's query. */
function row(relation: string, ...cells: readonly unknown[]): { relation: string; row_json: string } {
  return { relation, row_json: JSON.stringify(cells) };
}

/**
 * @param rows - The query's rows
 * @param data - Fields of `data` beside the rows
 * @param top - Fields beside `data`
 * @returns A `resources query --format json` document's text
 */
function stdoutOf(rows: readonly object[], data: Record<string, unknown> = {}, top: Record<string, unknown> = {}): string {
  return JSON.stringify({
    status: 'ok',
    examined: 6,
    findings: [],
    durationMs: 450,
    ...top,
    data: { root: '/clone', columns: ['relation', 'row_json'], rows, population: 'derived', populationSecs: 0.4, lensSecs: 0, lensPopulation: 'none', ...data },
  });
}

const ROWS = [row('tsconfig_files', 'r', 'tsconfig.json', 'src/a.ts'), row('ts_import_targets', 'r', 'tsconfig.json', 'src/a.ts', 0)];

describe('relationQuery', () => {
  const relations = [
    { name: 'tsconfig_files', columns: ['root', 'config', 'path'], producer: 'tsconfig' },
    { name: 'ts_import_targets', columns: ['path', 'target'], producer: 'tsResolve' },
    { name: 'ts__files', columns: ['blob', 'moduleSyntax'], producer: null },
    { name: 'ts__routes', columns: ['blob'], producer: 'ts' },
    { name: 'blob_references', columns: ['blob'], producer: null },
    { name: 'edges', columns: ['src'], producer: 'lens' },
  ];

  it('reads every column of each reduce step\'s relations as one json_array per row, and leaves out the rest', () => {
    const sql = relationQuery(relations);
    expect(sql).toContain(`SELECT 'tsconfig_files' AS relation, json_array("root", "config", "path") AS row_json FROM tsconfig_files`);
    expect(sql).toContain(`SELECT 'ts_import_targets' AS relation, json_array("path", "target") AS row_json FROM ts_import_targets`);
    expect(sql).toContain(' UNION ALL ');
    // Their rows carry content keys, which differ between a store run and a cold run by design.
    for (const left of ['ts__files', 'ts__routes', 'blob_references', 'edges']) expect(sql).not.toContain(left);
  });

  it('closes the compound select with ORDER BY, which no compound select otherwise promises', () => {
    expect(relationQuery(relations).endsWith(' ORDER BY relation, row_json')).toBe(true);
  });

  it('refuses a build that names no reduce relation, rather than send a bare ORDER BY', () => {
    const none = relations.filter((relation) => relation.producer !== 'tsconfig' && relation.producer !== 'tsResolve');
    expect(() => relationQuery(none)).toThrow(/names no relation produced by tsconfig or tsResolve/u);
    expect(() => relationQuery([])).toThrow(expect.objectContaining({ code: ARM_REFUSED_CODE }) as Error);
  });
});

describe('parseRelationListing', () => {
  it('reads a listing of relations', () => {
    expect(parseRelationListing('[{"name":"a","columns":["x"],"producer":null}]')).toStrictEqual([{ name: 'a', columns: ['x'], producer: null }]);
  });

  it('is null for stdout that is not JSON, or not a listing, so the arm refuses instead of throwing a parse error', () => {
    expect(parseRelationListing('warning: experimental feature\n')).toBeNull();
    expect(parseRelationListing('{"name":"a"}')).toBeNull();
  });
});

describe('queryEnvironment', () => {
  const carried = armDirectoriesAt('/arms/reduce-replay');
  const cold = armDirectoriesAt('/arms/reduce-replay-cold');

  it('runs the comparison arm with the store ON, in the cold arm\'s own cache directory, never the carried one', () => {
    const warmEnv = queryEnvironment(carried, '/w', '/o').set;
    const coldEnv = queryEnvironment(cold, '/w', '/o').set;
    expect(warmEnv['VAT_CACHE_DIR']).toBe(carried.store);
    expect(coldEnv['VAT_CACHE_DIR']).toBe(cold.store);
    expect(coldEnv['VAT_CACHE_DIR']).not.toBe(warmEnv['VAT_CACHE_DIR']);
    // Store off cannot hold a large adopter (the 64 MiB in-memory row cap); the cold arm never sets it.
    expect(coldEnv['VAT_PROJECTION_STORE']).toBeUndefined();
    expect(coldEnv['VAT_WORK_COUNTERS']).toBe('/w');
    expect(coldEnv['VAT_REDUCE_OUTCOMES']).toBe('/o');
  });
});

describe('judgeRuns', () => {
  const run = (stdout: string, exitCode = 0): ReturnType<typeof parseQueryRun> => parseQueryRun(stdout, exitCode);

  it('calls two runs of the same rows equal', () => {
    expect(judgeRuns(run(stdoutOf(ROWS)), run(stdoutOf(ROWS)))).toEqual({ equal: true, failures: [] });
  });

  it('does not compare when there is no cold run, and still holds the store-on run to its own rules', () => {
    expect(judgeRuns(run(stdoutOf(ROWS)), null)).toEqual({ equal: 'not-compared', failures: [] });
    expect(judgeRuns(run('', 2), null)).toEqual({
      equal: 'not-compared',
      failures: ['the store-on query exited 2', 'the store-on query returned no rows'],
    });
  });

  it('two refusals that are alike fail', () => {
    const refused = run('refused: nothing to query', 2);
    const judged = judgeRuns(refused, refused);
    expect(judged.equal).toBe(false);
    expect(judged.failures).toEqual([
      'the store-on query exited 2',
      'the store-on query returned no rows',
      'the cold query exited 2',
      'the cold query returned no rows',
    ]);
  });

  it('two runs that exit 0 and return no rows fail', () => {
    expect(judgeRuns(run(stdoutOf([])), run(stdoutOf([])))).toEqual({
      equal: false,
      failures: ['the store-on query returned no rows', 'the cold query returned no rows'],
    });
  });

  it('an unequal pair fails and names the first differing row', () => {
    const changed = [ROWS[0] as object, row('ts_import_targets', 'r', 'tsconfig.json', 'src/a.ts', 1)];
    const judged = judgeRuns(run(stdoutOf(ROWS)), run(stdoutOf(changed)));
    expect(judged.equal).toBe(false);
    expect(judged.failures).toHaveLength(1);
    expect(judged.failures[0]).toContain('row 2');
    expect(judged.failures[0]).toContain('ts_import_targets');
    expect(judged.failures[0]).toContain('"src/a.ts",0]');
    expect(judged.failures[0]).toContain('"src/a.ts",1]');
  });

  it('a row only one run has fails', () => {
    const judged = judgeRuns(run(stdoutOf(ROWS)), run(stdoutOf(ROWS.slice(0, 1))));
    expect(judged.equal).toBe(false);
    expect(judged.failures[0]).toContain('2 rows');
    expect(judged.failures[0]).toContain('1 row');
  });

  it('a field of the document beside the rows that differs fails', () => {
    const judged = judgeRuns(run(stdoutOf(ROWS)), run(stdoutOf(ROWS, {}, { examined: 7 })));
    expect(judged.equal).toBe(false);
    expect(judged.failures[0]).toContain('differ outside the rows');
  });

  it('a timing or population field is not a difference', () => {
    const other = stdoutOf(ROWS, { population: 'store', populationSecs: 9.9, lensSecs: 1.5, lensPopulation: 'store' }, { durationMs: 9000 });
    expect(judgeRuns(run(stdoutOf(ROWS)), run(other))).toEqual({ equal: true, failures: [] });
  });
});

describe('comparesAt', () => {
  it('compares at every n-th commit, counting from the first', () => {
    expect([0, 1, 2, 3, 4].map((index) => comparesAt(index, 1))).toEqual([true, true, true, true, true]);
    expect([0, 1, 2, 3, 4].map((index) => comparesAt(index, 2))).toEqual([true, false, true, false, true]);
  });
});

/**
 * @param step - The step
 * @param counts - Its four counts
 * @returns The step's four counters as a work dump carries them
 */
function stepCounters(step: 'tsconfig' | 'tsResolve', counts: { served: number; recomputed: number; rootDependent: number; calls: number }): Counters {
  return [
    { name: `reduce.${step}.subjectsServed`, count: counts.served },
    { name: `reduce.${step}.subjectsRecomputed`, count: counts.recomputed },
    { name: `reduce.${step}.recomputed.rootDependent`, count: counts.rootDependent },
    { name: `reduce.${step}.callsValidated`, count: counts.calls },
  ] as Counters;
}

/** @returns Both steps' counters: `served` subjects each served, `recomputed` each recomputed */
function bothSteps(served: number, recomputed: number, rootDependent = 0): Counters {
  return [
    ...stepCounters('tsconfig', { served, recomputed, rootDependent, calls: 11 }),
    ...stepCounters('tsResolve', { served, recomputed, rootDependent: 0, calls: 12 }),
  ];
}

describe('reducesOf', () => {
  it('reads served, recomputed, rootDependent and callsValidated for each step', () => {
    expect(reducesOf(bothSteps(3, 1, 1), 'abc')).toEqual({
      tsconfig: { served: 3, recomputed: 1, rootDependent: 1, callsValidated: 11 },
      tsResolve: { served: 3, recomputed: 1, rootDependent: 0, callsValidated: 12 },
    });
  });

  it('a build without the counters is refused, never reported as zero', () => {
    const [, ...withoutFirst] = bothSteps(1, 0);
    expect(() => reducesOf(withoutFirst, 'abc')).toThrow(/reduce\.tsconfig\.subjectsServed/u);
    expect(() => reducesOf([], 'abc')).toThrow(/reduce\.tsconfig\.subjectsServed/u);
  });
});

describe('recomputedSubjects', () => {
  it('names each subject that was not served, with its step, outcome and root dependence', () => {
    const subject = (name: string, outcome: string, rootDependence: string | null = null): object => ({
      subject: name, outcome, rootDependence, callsValidated: 0, walkedFiles: null, outsideAsked: null,
    });
    const dump = {
      pid: 1,
      runs: [{
        tsconfig: [{ root: 'r', subjects: [subject('tsconfig.json', 'served'), subject('packages/a/tsconfig.json', 'changed')] }],
        tsResolve: [{ root: 'r', subjects: [subject('packages/a/tsconfig.json', 'rootDependent', 'output')] }],
      }],
    };
    expect(recomputedSubjects([dump] as Parameters<typeof recomputedSubjects>[0])).toEqual([
      { step: 'tsconfig', subject: 'packages/a/tsconfig.json', outcome: 'changed', rootDependence: null },
      { step: 'tsResolve', subject: 'packages/a/tsconfig.json', outcome: 'rootDependent', rootDependence: 'output' },
    ]);
  });
});

describe('reportOf: three commits of a carried store, over a fake runner', () => {
  /** One captured commit; `dumps` names which fake reading `read` returns. */
  const captured = (commit: string, equalsCold: CapturedCommit['equalsCold'], failures: readonly string[] = []): CapturedCommit => ({
    commit, wallMs: 100, exitCode: 0, storeBytes: 4096, equalsCold, coldWallMs: equalsCold === 'not-compared' ? null : 300, failures, workDir: commit, outcomesDir: commit,
  });
  const subject = (name: string, outcome: string): object => ({ subject: name, outcome, rootDependence: null, callsValidated: 0, walkedFiles: null, outsideAsked: null });
  const outcomes = (...entries: readonly [string, string][]): Awaited<ReturnType<Parameters<typeof reportOf>[1]>>['outcomes'] => [{
    pid: 1,
    runs: [{ tsconfig: [{ root: 'r', subjects: entries.map(([name, outcome]) => subject(name, outcome)) }], tsResolve: [] }],
  }] as never;

  /** First commit: everything absent. Second: nothing changed. Third: one config edited, and its dependant. */
  const READINGS: Readonly<Record<string, { counters: Counters; outcomes: ReturnType<typeof outcomes> }>> = {
    c1: { counters: bothSteps(0, 3), outcomes: outcomes(['tsconfig.json', 'absent'], ['packages/a/tsconfig.json', 'absent'], ['packages/b/tsconfig.json', 'absent']) },
    c2: { counters: bothSteps(3, 0), outcomes: outcomes(['tsconfig.json', 'served'], ['packages/a/tsconfig.json', 'served'], ['packages/b/tsconfig.json', 'served']) },
    c3: { counters: bothSteps(2, 1), outcomes: outcomes(['tsconfig.json', 'served'], ['packages/a/tsconfig.json', 'served'], ['packages/b/tsconfig.json', 'changed']) },
  };
  const read = (commit: CapturedCommit): ReturnType<Parameters<typeof reportOf>[1]> => {
    const reading = READINGS[commit.workDir];
    if (reading === undefined) throw new Error(`no fake reading for ${commit.workDir}`);
    return Promise.resolve(reading);
  };

  it('lists the commits that recomputed, with their subjects\' names, and the rows beside them', async () => {
    const report = await reportOf([captured('c1', true), captured('c2', true), captured('c3', true)], read);

    expect(report.perCommit.map((each) => [each.commit, each.reduces.tsconfig.served, each.reduces.tsconfig.recomputed, each.equalsCold])).toEqual([
      ['c1', 0, 3, true],
      ['c2', 3, 0, true],
      ['c3', 2, 1, true],
    ]);
    expect(report.recomputing).toEqual([
      { commit: 'c1', subjects: [
        { step: 'tsconfig', subject: 'tsconfig.json', outcome: 'absent', rootDependence: null },
        { step: 'tsconfig', subject: 'packages/a/tsconfig.json', outcome: 'absent', rootDependence: null },
        { step: 'tsconfig', subject: 'packages/b/tsconfig.json', outcome: 'absent', rootDependence: null },
      ] },
      { commit: 'c3', subjects: [{ step: 'tsconfig', subject: 'packages/b/tsconfig.json', outcome: 'changed', rootDependence: null }] },
    ]);
    expect(report.failures).toEqual([]);
  });

  it('carries a commit the comparison skipped as not-compared, with no cold time', async () => {
    const report = await reportOf([captured('c1', true), captured('c2', 'not-compared')], read);
    expect(report.perCommit.map((each) => [each.equalsCold, each.coldWallMs])).toEqual([[true, 300], ['not-compared', null]]);
  });

  it('a commit whose runs reported zero demanded subjects fails, so two empty runs cannot pass', async () => {
    const empty = { counters: bothSteps(0, 0), outcomes: outcomes() };
    const report = await reportOf([captured('c2', true)], () => Promise.resolve(empty));
    expect(report.failures).toEqual([{ commit: 'c2', reason: 'the query demanded zero tsconfig or resolve subjects' }]);
  });

  it('names a failure the capture found against its commit', async () => {
    const report = await reportOf([captured('c2', false, ['the store-on query exited 2'])], read);
    expect(report.failures).toEqual([{ commit: 'c2', reason: 'the store-on query exited 2' }]);
    expect(report.perCommit[0]?.equalsCold).toBe(false);
  });

  it('refuses a build whose dumps carry no reduce counter, naming the commit', async () => {
    await expect(reportOf([captured('c2', true)], () => Promise.resolve({ counters: [], outcomes: outcomes() }))).rejects.toThrow(/c2.*reduce\.tsconfig\.subjectsServed/u);
  });
});

describe('the edit writer', () => {
  const edit = (path: string, round: number): string => {
    const spec: EditSpec = { kind: 'modify', count: 1, paths: [path] };
    const [action] = planEdits([path], spec, round);
    if (action?.kind !== 'modify') throw new Error('expected a modify action');
    return action.append;
  };

  it('an edited JSON file still parses, and its bytes differ every round', () => {
    const original = '{\n  "name": "x"\n}\n';
    const edited = [0, 1, 2].map((round) => `${original}${edit('package.json', round)}`);
    for (const text of edited) expect(JSON.parse(text)).toEqual({ name: 'x' });
    expect(new Set(edited).size).toBe(3);
  });

  it('keeps the whitespace trailing: an edited tsconfig.json under a subdirectory is JSON too', () => {
    expect(JSON.parse(`{}${edit('packages/a/tsconfig.json', 4)}`)).toEqual({});
  });

  it('adds a // comment, different every round, to a .ts file, and nothing that is not a comment', () => {
    for (const round of [0, 1]) {
      const appended = edit('src/a.ts', round);
      expect(appended.trim().startsWith('//')).toBe(true);
      expect(appended.trim().split('\n')).toHaveLength(1);
    }
    expect(edit('src/a.ts', 0)).not.toBe(edit('src/a.ts', 1));
  });

  it('keeps the Markdown comment for anything else', () => {
    expect(edit('docs/a.md', 2)).toBe('\n<!-- lab edit round 2 -->\n');
    expect(edit('notes.txt', 2)).toBe('\n<!-- lab edit round 2 -->\n');
  });
});
