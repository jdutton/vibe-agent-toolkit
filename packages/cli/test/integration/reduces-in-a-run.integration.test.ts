/**
 * The reduces an adopter wrote, in a run of `vat resources check` and of a query, over one committed tree: what a check
 * over one demands and counts, how a refusal below one passes up, and what a run that names none does for them: nothing.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { NO_GIT_MEMBERS, type ResourceCheck, runReduceOnRows, withPopulationRun } from '@vibe-agent-toolkit/resources';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { parseProgressLog, reducesOf } from '../../src/commands/resources/check-progress.js';
import { buildCheckOutputData, buildInterruptedCheckInput } from '../../src/commands/resources/check.js';
import { queryCommand } from '../../src/commands/resources/query.js';
import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { loadReachedReduces } from '../../src/utils/projection-reduces.js';
import { PROJECTION_STORE_OFF } from '../../src/utils/projection-store.js';
import { ask, askAll, checkRun, NO_MODULES, queryLaneDirs } from '../helpers/query-lane-asks.js';
import { captureCommand } from '../helpers/stdout-capture.js';

const TOKEN = 'made-up-token-41';

const AUTHORING = 'vibe-agent-toolkit/authoring';
const mapOf = (tables: string, body: string): string => `import { defineMap } from '${AUTHORING}';
export default defineMap({ input: { kinds: ['raw'] }, tables: ${tables}, map: ({ text }) => {${body}} });\n`;
/** A reduce of one list `of`, whose rows have `columns`. */
const reduceOf = (columns: string, tables: string, body: string): string => `import { defineReduce } from '${AUTHORING}';
export default defineReduce({ input: { rows: { of: ${columns} } }, tables: ${tables}, reduce: ({ rows }) => {${body}} });\n`;
const TOTAL = "{ total: { n: { type: 'integer' } } }";
const N = "{ n: { type: 'integer' } }";
const SUM = 'return { total: [{ n: rows.of.reduce((sum, { n }) => sum + n, 0) }] };';

/** A table with a column of every type, and of each one that may be null. */
const TYPES = { i: "type: 'integer'", r: "type: 'real'", b: "type: 'boolean'", t: "type: 'text', max: 9", o: "type: 'text', oneOf: ['a', 'b']" };
const COLUMNS = Object.entries(TYPES).map(([name, type]) => `${name}: { ${type} }, ${name}0: { ${type}, nullable: true }`);
const EVERY = `{ every: { ${COLUMNS.join(', ')} } }`;
const GIVES_EVERY = "return { every: [{ i: 7, r: 1.5, b: true, t: 'x', o: 'a', i0: null, r0: null, b0: null, t0: null, o0: null }, { i: -1, r: 2, b: false, t: '', o: 'b', i0: 0, r0: 0.5, b0: true, t0: 'y', o0: 'a' }] };";

const [ALL, ONE] = [{ include: ['docs/*.txt'] }, { include: ['docs/a.txt'] }];
const MAPS = {
  raw_lines: { module: './tools/lines.ts', ...ALL },
  raw_halves: { module: './tools/halves.ts', ...ALL },
  raw_broken: { module: './tools/broken.ts', ...ONE },
  raw_every: { module: './tools/every-map.ts', ...ONE },
  raw_secret: { module: './tools/sizes.ts', include: ['**/*.tfvars'] },
};
const sum = (sql: string): object => ({ module: './tools/sum.ts', rows: { of: sql } });
// Each stands before what it reads.
const REDUCES = {
  sum_top: sum('SELECT root, n FROM sum_files__files UNION ALL SELECT root, long FROM raw_lines__lines'),
  sum_files: { module: './tools/files.ts', rows: { of: 'SELECT root, path FROM raw_lines__lines' } },
  sum_halves: sum('SELECT root, n FROM raw_halves__sizes'),
  sum_random: sum('SELECT root, random() AS n FROM git_content'),
  sum_now: sum("SELECT root, date(text) IS NULL AS n FROM raw_lines__lines"),
  sum_broken: sum('SELECT root, n FROM raw_broken__sizes'),
  sum_above: sum('SELECT root, n FROM sum_broken__total'),
  // Over what failed on a value, and over a module that does not compile.
  sum_late: sum('SELECT root, n FROM sum_now__total'),
  sum_torn: { module: './tools/broken.ts', rows: { of: 'SELECT root, seq AS n FROM raw_lines__lines' } },
  sum_kept: sum('SELECT root, n FROM raw_secret__sizes'),
  sum_leak: { module: './tools/spill.ts', rows: { of: 'SELECT root, n FROM sum_kept__total' } },
  sum_quote: sum("SELECT root, json_extract('{}', 'q' || n) AS n FROM raw_secret__sizes"),
  sum_scaled: { module: './tools/scaled.ts', rows: { of: 'SELECT root, n FROM sum_files__files', to: 'SELECT root, path FROM sum_files__files WHERE n > 1' }, parameters: { by: 5 } },
  sum_first: sum('SELECT root, n FROM sum_files__files LIMIT (SELECT min(path) FROM sum_files__files)'),
  sum_heads: sum('SELECT depth AS n FROM blob_sections'),
  sum_loads: sum('SELECT 1 AS n FROM claude_context_loads'),
  sum_spill: { module: './tools/spill.ts', rows: { of: 'SELECT root, n FROM raw_secret__sizes' } },
  sum_typo: sum('SELECT root, m AS n FROM sum_files__files'),
  sum_data: sum("SELECT 1 AS n FROM data__routes WHERE path LIKE 'docs/%'"),
  sum_less: sum("SELECT root FROM raw_lines__lines WHERE path = 'none'"),
  sum_more: sum("SELECT root, seq AS n, path FROM raw_lines__lines WHERE path = 'none'"),
  sum_twice: sum("SELECT root, seq AS n, long AS n FROM raw_lines__lines WHERE path = 'none'"),
  sum_every: { module: './tools/every.ts', rows: { of: 'SELECT root, seq AS n FROM raw_lines__lines' } },
  sum_two: { module: './tools/two.ts', rows: { of: 'SELECT 1 AS n' } },
  sum_loud: { module: './tools/loud.ts', rows: { of: 'SELECT root, seq AS n FROM raw_lines__lines' } },
  // Its first list fails on a value, and its second is wrong as written.
  sum_mixed: { module: './tools/scaled.ts', rows: { of: "SELECT root, json('{') AS n FROM sum_files__files", to: 'SELECT root, hex(randomblob(1)) AS path FROM sum_files__files' }, parameters: { by: 5 } },
  // Its first list reads what failed on a value, and its second is wrong as written.
  sum_worst: { module: './tools/scaled.ts', rows: { of: 'SELECT root, n FROM sum_now__total', to: "WITH git_content(path) AS (VALUES ('a')) SELECT path FROM git_content" }, parameters: { by: 5 } },
  sum_cte: sum('WITH raw_lines__lines(n) AS (VALUES (1)) SELECT n FROM raw_lines__lines'),
  sum_cte_git: sum('WITH git_content(n) AS (VALUES (1)) SELECT n FROM git_content'),
  sum_above_cte: sum('SELECT n FROM sum_cte__total'),
  sum_changed: sum('SELECT 1 AS n FROM changed_files'),
  sum_own: sum("SELECT vat_unixepoch('2020-01-01') AS n"),
  sum_idle: sum('SELECT root, seq AS n FROM raw_lines__lines'),
};
const over = (reduce: string, more: object = {}): ResourceCheck => ({ description: reduce, sql: `SELECT n FROM ${reduce}__total WHERE n > 100`, ...more } as ResourceCheck);
const CHECKS: Readonly<Record<string, ResourceCheck>> = {
  top: over('sum_top'),
  'top-again': { description: 'again', sql: 'SELECT n AS x FROM sum_top__total' } as ResourceCheck,
  stated: over('sum_top', { examined: 'SELECT n + 40 FROM sum_top__total' }),
  halves: over('sum_halves'),
  random: over('sum_random'),
  now: over('sum_now'),
  above: over('sum_above'),
  spill: over('sum_spill'),
  typo: over('sum_typo'),
  data: over('sum_data'),
  late: over('sum_late'),
  torn: over('sum_torn'),
  leak: over('sum_leak'),
  quote: over('sum_quote'),
  scaled: over('sum_scaled'),
  first: over('sum_first'),
  heads: over('sum_heads'),
  loads: over('sum_loads'),
  less: over('sum_less'),
  more: over('sum_more'),
  twice: over('sum_twice'),
  every: { description: 'every', sql: 'SELECT i FROM sum_every__every WHERE i > 100' } as ResourceCheck,
  loud: over('sum_loud'),
  mixed: over('sum_mixed'),
  worst: over('sum_worst'),
  cte: over('sum_cte'),
  'cte-git': over('sum_cte_git'),
  'above-cte': over('sum_above_cte'),
  changed: over('sum_changed'),
  own: over('sum_own'),
};

const configOf = (over: object = {}): string => JSON.stringify({ resources: { extractors: { data: { include: ['docs/*.json', 'none/*.json'] } }, maps: MAPS, reduces: REDUCES, checks: CHECKS, ...over } });
const TREE = {
  'vibe-agent-toolkit.config.yaml': configOf(),
  'tools/lines.ts': mapOf("{ lines: { long: { type: 'boolean' }, text: { type: 'text', max: 99 } } }", String.raw`return { lines: text.trimEnd().split('\n').map((line) => ({ long: line.length > 3, text: line })) };`),
  'tools/halves.ts': mapOf(`{ sizes: ${N} }`, "if (text.includes('now')) throw new Error('no'); return { sizes: [{ n: text.length }] };"),
  'tools/every-map.ts': mapOf(EVERY, GIVES_EVERY),
  'tools/every.ts': reduceOf(N, EVERY, GIVES_EVERY),
  'tools/two.ts': reduceOf(N, `{ one: ${N}, two: ${N} }`, 'return { one: [{ n: 1 }], two: [{ n: 2 }, { n: 3 }] };'),
  'tools/loud.ts': `console.log('loading'); throw new Error('no');\n${reduceOf(N, TOTAL, SUM)}`,
  'tools/sizes.ts': mapOf(`{ sizes: ${N} }`, 'return { sizes: [{ n: text.length }] };'),
  'tools/broken.ts': 'export default = ;\n',
  'tools/sum.ts': reduceOf(N, TOTAL, SUM),
  'tools/files.ts': reduceOf("{ path: { type: 'text' } }", "{ files: { path: { type: 'text', max: 99 }, n: { type: 'integer' } } }", String.raw`
    const counts = new Map(); for (const { path } of rows.of) counts.set(path, (counts.get(path) ?? 0) + 1);
    return { files: [...counts].map(([path, n]) => ({ path, n })) };`).replace('const counts', "console.log('made two rows'); const counts"),
  'tools/spill.ts': reduceOf(N, TOTAL, `console.log('${TOKEN}'); throw new Error('${TOKEN} ' + rows.of[0].n);`),
  'tools/scaled.ts': `import { defineReduce } from '${AUTHORING}';
export default defineReduce({ input: { rows: { of: ${N}, to: { path: { type: 'text' } } } }, parameters: { by: { type: 'integer' } }, tables: ${TOTAL},
  reduce: ({ rows, parameters: { by } }) => ({ total: [{ n: rows.of.reduce((sum, { n }) => sum + n * by, 0) + rows.to.length }] }) });\n`,
  'CLAUDE.md': '# One\n\n## Two\n',
  'docs/a.txt': 'one\ntwo\nthree\n',
  'docs/b.txt': 'now\n',
  'docs/c.json': '{}',
  'prod.tfvars': 'key = "x"\n',
};

const INERT = 'DATA_INCLUDE_GLOB_INERT resources.extractors.data.include';
const dirs = queryLaneDirs();
let root: string;
type Run = Awaited<ReturnType<typeof checkRun>>;
let full: Run;
/** What the modules of the full run printed. */
const printed: string[] = [];
/** The lines the full run wrote for whoever supervises it. */
let log: ReturnType<typeof parseProgressLog>;
/** What the full run counted. */
let ran: Record<'reduce.modulesLoaded' | 'reduce.run', number>;
const shown: string[] = [];

async function counted<T>(run: () => Promise<T>): Promise<{ readonly answer: T; readonly counts: typeof ran }> {
  const before = readWorkCounters();
  const answer = await run();
  const after = readWorkCounters();
  const moved = (name: keyof typeof ran): number => after[name] - before[name];
  return { answer, counts: { 'reduce.modulesLoaded': moved('reduce.modulesLoaded'), 'reduce.run': moved('reduce.run') } };
}

beforeAll(async () => {
  dirs.freshCache();
  root = dirs.plantTree(TREE);
  const progressLog = safePath.join(dirs.freshCache(), 'progress.jsonl');
  ({ answer: full, counts: ran } = await counted(() => checkRun(root, CHECKS, shown, undefined, { progressLog, printed })));
  log = parseProgressLog(readFileSync(progressLog, 'utf8'));
});
afterAll(() => { dirs.removeAll(); });

const examined = (name: string): number | undefined => full.costs.find((cost) => cost.name === name)?.examined;
/** What broke a check: the refusal, and its message. */
function brokenBy(name: string): { readonly refusal: string | undefined; readonly message: string } {
  const issue = full.issues.find(({ check }) => check === name);
  return { refusal: (issue?.reason as { refusal: string } | undefined)?.refusal, message: issue?.message ?? '' };
}

describe('a check that reaches a reduce', () => {
  it('answers from it, whatever stands between it and a map, and counts the files of every map below when it states no count', () => {
    expect(full.issues.filter(({ check }) => check === 'top')).toEqual([]);
    expect(full.issues.filter(({ check }) => check === 'top-again')).toHaveLength(1);
    expect([examined('top'), examined('top-again'), examined('halves')]).toEqual([2, 2, 1]);
  });

  it('has no count when no map is below it', () => {
    expect(full.costs.find(({ name }) => name === 'heads')).toMatchObject({ rows: 0 });
    expect(full.costs.filter(({ name }) => ['data', 'heads'].includes(name)).filter((cost) => 'examined' in cost || 'examinedByMaps' in cost)).toEqual([]);
  });

  it('keeps the count it states', () => {
    expect(examined('stated')).toBe(45);
  });

  it.each([
    ['random', 'CONFIG_INVALID', 'resources.reduces.sum_random.rows.of: This statement calls random(), '],
    ['typo', 'CONFIG_INVALID', 'sum_files__files(root, seq, path, n)'],
    ['less', 'CONFIG_INVALID', 'resources.reduces.sum_less.rows.of: This statement has no column `n`'],
    ['more', 'CONFIG_INVALID', 'resources.reduces.sum_more.rows.of: This statement has the column `path`'],
    ['twice', 'CONFIG_INVALID', 'resources.reduces.sum_twice.rows.of: '],
    ['now', 'INPUT_UNREADABLE', 'REDUCE_FAILED: The reduce `sum_now` gave no rows. resources.reduces.sum_now.rows.of: date() was asked'],
    ['above', 'CONFIG_INVALID', 'resources.reduces.sum_above.rows.of: resources.reduces.sum_broken.rows.of: The map `raw_broken` cannot be used. tools/broken.ts:1'],
    ['late', 'INPUT_UNREADABLE', 'resources.reduces.sum_late.rows.of: REDUCE_FAILED: The reduce `sum_now` gave no rows. '],
    ['torn', 'CONFIG_INVALID', 'The reduce `sum_torn` cannot be used. tools/broken.ts:1'],
    ['leak', 'INPUT_UNREADABLE', '(withheld: a map below it read a file on the list of credential files)'],
    ['quote', 'INPUT_UNREADABLE', 'resources.reduces.sum_quote.rows.of: It failed on a row: a function was given a value it does not take'],
    ['first', 'INPUT_UNREADABLE', 'resources.reduces.sum_first.rows.of: It failed on a row: a LIMIT or an OFFSET is no whole number'],
    ['spill', 'INPUT_UNREADABLE', '(withheld: a map below it read a file on the list of credential files)'],
    ['loud', 'CONFIG_INVALID', 'The reduce `sum_loud` cannot be used. tools/loud.ts:1'],
    ['mixed', 'CONFIG_INVALID', 'resources.reduces.sum_mixed.rows.to: This statement calls randomblob(), '],
    ['worst', 'CONFIG_INVALID', 'resources.reduces.sum_worst.rows.to: `git_content` is a reserved relation name'],
    ['cte', 'CONFIG_INVALID', 'The reduce `sum_cte` cannot be used. resources.reduces.sum_cte.rows.of: `raw_lines__lines` is a reserved relation name'],
    ['cte-git', 'CONFIG_INVALID', 'The reduce `sum_cte_git` cannot be used. resources.reduces.sum_cte_git.rows.of: `git_content` is a reserved relation name'],
    ['above-cte', 'CONFIG_INVALID', 'resources.reduces.sum_above_cte.rows.of: The reduce `sum_cte` cannot be used. '],
    ['changed', 'USAGE_INVALID', 'resources.reduces.sum_changed.rows.of: This statement reads changed_files'],
    ['own', 'CONFIG_INVALID', 'resources.reduces.sum_own.rows.of: no such function: vat_unixepoch'],
  ])('breaks alone when its reduce has no rows: %s', (name, refusal, words) => {
    expect(brokenBy(name)).toEqual({ refusal, message: expect.stringContaining(words) });
    expect(examined(name)).toBeUndefined();
  });
});

describe('the run', () => {
  it('runs each reduce once, however many checks reach it, and none that no check reaches or whose rows are refused', () => {
    // Loaded: all but the idle one. Run: not the four over what has no rows, the three with a CTE that has a name of VAT's or of a map's, and the two whose module cannot be used.
    expect(ran).toEqual({ 'reduce.modulesLoaded': 31, 'reduce.run': 21 });
  });

  it('fails over a file a map below has no rows for, and says which reduce no check reaches, but of no map a reduce does', () => {
    const unowned = full.issues.filter(({ check }) => check === undefined).map(({ code, location, field }) => `${code} ${location ?? field ?? ''}`);
    expect(new Set(unowned)).toEqual(new Set([INERT, 'MAP_FILE_NO_ROWS docs/b.txt', 'MAP_UNUSED resources.reduces.sum_idle', 'MAP_UNUSED resources.reduces.sum_two', 'MAP_UNUSED resources.maps.raw_every']));
    expect(unowned).toHaveLength(5);
  });

  it('reports of each reduce that it ran: the rows it was given and those it gave', () => {
    const one = { state: 'ran', rowsIn: 1, rowsOut: 1, ms: expect.any(Number) as number };
    expect(full.reduces).toEqual({
      sum_files: { ...one, rowsIn: 4, rowsOut: 2 }, sum_top: { ...one, rowsIn: 6 }, sum_halves: one, sum_data: one, sum_kept: one, sum_scaled: { ...one, rowsIn: 3 }, sum_heads: { ...one, rowsIn: 2 }, sum_loads: { ...one, rowsIn: expect.any(Number) }, sum_every: { ...one, rowsIn: 4, rowsOut: 2 },
    });
  });

  it('gives a reduce its parameters and every list it asks for', async () => {
    expect((await ask(root, 'SELECT n FROM sum_scaled__total')).rows).toEqual([{ n: 21 }]);
  });

  it('writes each reduce as a unit of its own once the population is done, and a run killed in one names it and keeps what was ready', () => {
    const kinds = log.map(({ kind }) => kind).filter((kind) => kind !== 'madeRows' && !kind.startsWith('module-'));
    const starts = log.filter((entry) => entry.kind === 'reduce-start').map(({ name }) => name);
    expect(kinds.slice(0, 2 + 2 * starts.length)).toEqual(['not-admitted', 'population', ...starts.flatMap(() => ['reduce-start', 'reduce'])]);
    expect(starts).toHaveLength(31);
    expect(reducesOf(log)).toEqual(full.reduces);

    const at = log.findIndex((entry) => entry.kind === 'reduce-start' && entry.name === 'sum_every');
    const killed = buildCheckOutputData(buildInterruptedCheckInput({ entries: log.slice(0, at + 1), root, ending: { kind: 'budget', budgetSecs: 3, invocation: 'standalone' }, durationMs: 1 }));
    expect(killed.data).toMatchObject({ population: 'derived', reduces: { sum_files: { state: 'ran', rowsIn: 4 } } });
    expect(killed.findings.map(({ code }) => code)).toEqual(expect.arrayContaining(['MAP_FILE_NO_ROWS', 'RESOURCE_CHECK_BROKEN']));
    const message = killed.findings.find(({ code }) => code === 'RESOURCE_CHECK_BROKEN')?.message;
    expect(message).toContain('while `resources.reduces.sum_every` was running');
    expect(message).toMatch(/ Refused before that: .*The reduce `sum_random` cannot be used\. /u);
  });

  it('fills what only a reduce names, and judges the config of it, for each check asked for', async () => {
    const about = async (...only: readonly string[]): Promise<unknown> => {
      const { issues, reduces } = await checkRun(root, CHECKS, shown, only);
      return [issues.map(({ code }) => code), Object.keys(reduces)];
    };
    expect(await about('data')).toEqual([['DATA_INCLUDE_GLOB_INERT'], ['sum_data']]);
    expect(await about('halves')).toEqual([['MAP_FILE_NO_ROWS'], ['sum_halves']]);
    expect(await about('halves', 'data')).toEqual([['MAP_FILE_NO_ROWS', 'DATA_INCLUDE_GLOB_INERT'], ['sum_halves', 'sum_data']]);
  });

  it('shows neither what a module says over a credential file nor what it prints', () => {
    expect(JSON.stringify([full, shown, printed])).not.toContain(TOKEN);
    expect(printed).toEqual(expect.arrayContaining(['made two rows', 'loading']));
  });

  it('says it is at a reduce as its turn comes, its module already loaded, and counts the load in its time', async () => {
    // A clock that a module's load moves, and nothing else.
    const loads = (): number => readWorkCounters()['reduce.modulesLoaded'];
    const clock = vi.spyOn(performance, 'now').mockImplementation(loads);
    try {
      const start = loads();
      const seen: unknown[] = [];
      await askAll(root, ['SELECT n FROM sum_data__total'], { watched: {
        ...NO_MODULES, directory: dirs.freshCache(), madeRows: () => undefined,
        reduceStarts: (name) => { seen.push([name, loads() - start]); }, reduceEnds: (name, did) => { seen.push([name, loads() - start, did]); },
      } });
      expect(seen).toEqual([['sum_data', 1], ['sum_data', 1, expect.objectContaining({ state: 'ran', ms: 1 })]]);
    } finally {
      clock.mockRestore();
    }
  });

  it('refuses a reduce alone when git says nothing as it is loaded', async () => {
    const silent = new Error('git says nothing');
    const refused = { refusal: 'INPUT_UNREADABLE', refused: 'No answer.' } as const;
    const asked: unknown[] = [];
    const loaded = await withPopulationRun(NO_GIT_MEMBERS, (populationRun) => loadReachedReduces({
      root, names: ['sum_data', 'sum_top'], populationRun, watched: undefined, refusedModule: () => undefined, around: () => { throw silent; }, gitNoAnswer: (error) => { asked.push(error); return refused; },
    }));
    expect([asked, [...loaded].map(([name, { load }]) => [name, load])]).toEqual([[silent, silent], ['sum_data', 'sum_top'].map((name) => [name, { ok: false, refused, printed: [] }])]);
  });

  it('breaks a check whose reduce would be given a text with a NUL, on every Node', async () => {
    const other = dirs.plantTree({ 'docs/z.json': String.raw`{"a": "x\u0000y"}`, 'tools/t.ts': reduceOf("{ t: { type: 'text', nullable: true } }", TOTAL, 'return { total: [] };'), 'vibe-agent-toolkit.config.yaml': configOf({ checks: {}, maps: {}, reduces: { sum_texts: { module: './tools/t.ts', rows: { of: 'SELECT root, value AS t FROM data__values' } } } }) });
    const refusal = await askAll(other, ['SELECT n FROM sum_texts__total']).catch((error: unknown) => error);
    expect([refusalCodeOf(refusal), (refusal as Error).message]).toEqual(['INPUT_UNREADABLE', expect.stringContaining('t` holds a NUL, which no reduce is given')]);
  });

  it('refuses where SQLite keeps a row, which is another with the store off', async () => {
    const files = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => [`docs/${name}.json`, `{"name": "${name}"}`]));
    const other = dirs.plantTree({ ...files, 'tools/first.ts': reduceOf("{ n: { type: 'integer' }, t: { type: 'text' } }", "{ first: { t: { type: 'text', max: 9 } } }", 'return { first: rows.of.slice(0, 1).map(({ t }) => ({ t })) };'),
      'vibe-agent-toolkit.config.yaml': configOf({ checks: {}, maps: {}, reduces: { sum_place: { module: './tools/first.ts', rows: { of: "SELECT rowid AS n, value AS t FROM data__nodes WHERE pointer = '/name'" } } } }) });
    const answer = (): Promise<unknown> => ask(other, 'SELECT t FROM sum_place__first').then(({ rows }) => rows, (error: unknown) => [refusalCodeOf(error), (error as Error).message]);
    const refused = ['CONFIG_INVALID', expect.stringContaining('resources.reduces.sum_place.rows.of: This statement reads `rowid`, ')];
    expect(await answer()).toEqual(refused);
    vi.stubEnv(PROJECTION_STORE_ENV, PROJECTION_STORE_OFF);
    try {
      expect(await answer()).toEqual(refused);
    } finally {
      vi.stubEnv(PROJECTION_STORE_ENV, undefined);
    }
  });

  it('names the file that broke what a check reads, through a reduce or not', async () => {
    const other = dirs.plantTree({ 'package.json': '{', 'tools/sum.ts': TREE['tools/sum.ts'], 'vibe-agent-toolkit.config.yaml': configOf({ checks: {}, maps: {}, reduces: { sum_links: sum('SELECT 1 AS n FROM workspace_dependencies') } }) });
    const { issues } = await checkRun(other, { direct: { description: 'direct', sql: 'SELECT path FROM workspace_dependencies' } as ResourceCheck, below: over('sum_links') }, shown);
    expect(issues.filter(({ check }) => check !== undefined).map(({ check, code, location, reason }) => ({ check, code, location, reason }))).toEqual(
      ['direct', 'below'].map((check) => ({ check, code: 'RESOURCE_CHECK_BROKEN', location: 'package.json', reason: { refusal: 'INPUT_UNREADABLE' } })),
    );
  });

  it('does nothing for the reduces when no statement names one', async () => {
    const { answer, counts } = await counted(() => checkRun(root, { paths: { description: 'paths', sql: 'SELECT path FROM raw_lines__lines WHERE 0' } as ResourceCheck }, shown));
    expect([counts, answer.reduces]).toEqual([{ 'reduce.modulesLoaded': 0, 'reduce.run': 0 }, {}]);
  });

  it('is refused when a reduce\'s module file is not there, though nothing reaches it', async () => {
    const other = dirs.plantTree({ 'a.txt': 'a', 'vibe-agent-toolkit.config.yaml': configOf({ checks: {}, maps: {}, reduces: { sum_gone: { module: './gone.ts', rows: { of: 'SELECT 1' } } } }) });
    const refusal = await checkRun(other, {}, shown).catch((error: unknown) => error);
    expect([refusalCodeOf(refusal), (refusal as Error).message]).toEqual(['CONFIG_INVALID', expect.stringContaining('resources.reduces.sum_gone.module names no file: ./gone.ts')]);
  });
});

describe('a query', () => {
  it('is given one row, of every type and of null, alike by a map, by a reduce and by the function that tests a reduce', async () => {
    const columns = Object.keys(TYPES).flatMap((name) => [name, `${name}0`]);
    const rows = [
      { i: 7, i0: null, r: 1.5, r0: null, b: 1, b0: null, t: 'x', t0: null, o: 'a', o0: null },
      { i: -1, i0: 0, r: 2, r0: 0.5, b: 0, b0: 1, t: '', t0: 'y', o: 'b', o0: 'a' },
    ];
    const asked = await askAll(root, ['raw_every__every', 'sum_every__every'].map((table) => `SELECT ${columns.join(', ')} FROM ${table} ORDER BY seq`));
    const config = pathToFileURL(safePath.join(root, 'vibe-agent-toolkit.config.yaml'));
    const tested = await runReduceOnRows({ config, reduce: 'sum_every', rows: { of: [] } });
    expect([...asked.rows, 'tables' in tested ? tested.tables['every'] : tested]).toEqual([rows, rows, rows]);
  });

  it('is given the rows of every table of a reduce', async () => {
    expect((await askAll(root, ['one', 'two'].map((table) => `SELECT seq, n FROM sum_two__${table}`))).rows).toEqual([[{ seq: 0, n: 1 }], [{ seq: 0, n: 2 }, { seq: 1, n: 3 }]]);
  });

  it('is given the rows of a file\'s own text a reduce names, from the store too', async () => {
    expect(await ask(root, 'SELECT n FROM sum_heads__total')).toMatchObject({ rows: [{ n: 3 }], population: 'store' });
  });

  it('names a reduce\'s tables, beside a map\'s, and gets the findings of the maps below', async () => {
    const { rows, findings } = await askAll(root, ['SELECT f.seq, f.path, f.n FROM sum_files__files f JOIN raw_lines__routes r USING (root, path) ORDER BY f.path', 'SELECT n FROM sum_halves__total']);
    expect(rows).toEqual([[{ seq: 0, path: 'docs/a.txt', n: 3 }, { seq: 1, path: 'docs/b.txt', n: 1 }], [{ n: 14 }]]);
    expect(findings).toMatchObject([{ code: 'MAP_FILE_NO_ROWS', location: 'docs/b.txt' }]);
  });

  it.each([
    ['a reduce whose rows are refused two below', 'SELECT n FROM sum_above__total', 'CONFIG_INVALID', 'tools/broken.ts:1'],
    ['a CTE in a reduce\'s name', 'WITH sum_files__files AS (SELECT 1 AS n) SELECT n FROM sum_files__files', 'USAGE_INVALID', 'rename the CTE'],
    ['a table the reduce has not', 'SELECT n FROM sum_files__file', 'USAGE_INVALID', '\n  sum_files__files\n'],
    ['a LIMIT that is no number', "SELECT 1 AS x LIMIT (SELECT 'x')", 'USAGE_INVALID', 'In this statement a LIMIT or an OFFSET is no whole number.'],
    ['a function VAT keeps for a reduce', "SELECT vat_date('2020-01-01') AS x", 'USAGE_INVALID', 'no such function: vat_date'],
    ['a reduce\'s name misspelt', 'SELECT n FROM sum_filse__files', 'USAGE_INVALID', '\n  sum_files__<table>\n'],
  ])('is refused over %s', async (_what, sql, code, words) => {
    const refusal = await ask(root, sql).catch((error: unknown) => error);
    expect([refusalCodeOf(refusal), (refusal as Error).message]).toEqual([code, expect.stringContaining(words)]);
  });

  it('gets the findings about what only a reduce it names reads', async () => {
    const { stdout, stderr } = await captureCommand(() => queryCommand('SELECT n FROM sum_data__total', root, { format: 'json' }));
    expect([stderr, stdout]).toEqual([expect.stringContaining('DATA_INCLUDE_GLOB_INERT'), expect.stringMatching(/"n": 1\b/u)]);
  });

  it('says in its report what each reduce read and gave', async () => {
    const { stdout } = await captureCommand(() => queryCommand('SELECT n FROM sum_top__total', root, { format: 'json' }));
    expect(stdout).toMatch(/"reduces":\s*\{\s*"sum_files":\s*\{\s*"state": "ran",\s*"rowsIn": 4,\s*"rowsOut": 2,\s*"secs": /u);
  });
});
