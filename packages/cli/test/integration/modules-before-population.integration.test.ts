/** What is wrong with an adopter's module is known before the tree is populated, which may take a minute; and what a run that loads one early must still do. */

import { writeFileSync } from 'node:fs';

import { type ResourceCheck, StoredRowsEvictedError } from '@vibe-agent-toolkit/resources';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runOutcome } from '../../src/commands/resources/check.js';
import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { withQueriedProjection } from '../../src/utils/projection-query.js';
import { askAll, NO_MODULES, queryLaneDirs } from '../helpers/query-lane-asks.js';

const LINES = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, tables: { lines: { size: { type: 'integer' } } }, map: ({ text }) => ({ lines: [{ size: text.length }] }) });\n`;
const SUM = `import { defineReduce } from 'vibe-agent-toolkit/authoring';
export default defineReduce({ input: { rows: { of: { n: { type: 'integer' } } } }, tables: { total: { n: { type: 'integer' } } }, reduce: ({ rows: { of } }) => ({ total: [{ n: of.length }] }) });\n`;
const over = (relation: string, module = './tools/sum.ts'): object => ({ module, rows: { of: `SELECT root, 1 AS n FROM ${relation}` } });
const RESOURCES = {
  maps: { raw_good: { module: './tools/lines.ts', include: ['docs/*.md'] }, raw_broken: { module: './tools/broken.ts', include: ['docs/*.md'] } },
  reduces: { sum_good: over('raw_good__lines'), sum_broken: over('raw_good__lines', './tools/broken.ts'), sum_above: over('raw_broken__lines'), sum_top: over('sum_above__total'), sum_changed: { module: './tools/sum.ts', rows: { of: 'SELECT root, 1 AS n FROM changed_files UNION ALL SELECT root, 1 FROM raw_broken__lines' } } },
};
const TREE = {
  'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: RESOURCES }),
  'tools/lines.ts': LINES, 'tools/sum.ts': SUM, 'tools/broken.ts': "throw new Error('as it loads');\n",
  'docs/a.md': '# A\n', 'docs/b.md': '# B\n',
};
const BROKEN = 'The map `raw_broken` cannot be used. tools/broken.ts:1: It threw an error: Error: as it loads';

const dirs = queryLaneDirs();
const noop = (): void => undefined;
let cache: string;
let root: string;
/** Each line the run logged, and how many documents had been parsed by then. */
let said: [string, number][];
/** How many runs got as far as a populated tree. */
let populated: number;
let start: ReturnType<typeof readWorkCounters>;

/** How far a counter has moved since the test began. */
const moved = (name: keyof ReturnType<typeof readWorkCounters>): number => readWorkCounters()[name] - start[name];
const say = (message: string): void => { said.push([message, moved('parse.dispatched')]); };
const logger = { info: say, warn: say, error: noop, debug: noop };

beforeEach(() => {
  cache = dirs.freshCache();
  root = dirs.plantTree(TREE);
  said = [];
  populated = 0;
  start = readWorkCounters();
});
afterAll(() => {
  vi.unstubAllEnvs();
  dirs.removeAll();
});

const check = (sql: string): ResourceCheck => ({ description: 'one', sql });
const run = (checks: Readonly<Record<string, ResourceCheck>>): ReturnType<typeof runOutcome> =>
  runOutcome({ root, checks, only: Object.keys(checks), base: undefined, logger, validation: undefined, onProgress: undefined, watched: undefined, observed: undefined });
/** What a query of one statement answers or ends with. */
const query = (sql: string): Promise<unknown> =>
  withQueriedProjection({ root, verb: 'resources query', perFileRows: 'as-named', logger, preflight: [{ sql, parameters: [] }], statements: [sql], base: undefined, watched: undefined, onPopulated: () => { populated += 1; }, modulesPrinted: undefined }, (ask) => ask(sql)).catch((error: unknown) => [refusalCodeOf(error), (error as Error).message]);

describe('a module that cannot be used', () => {
  it('is said before a document is parsed, and breaks the checks that reach it alone', async () => {
    const { issues, costs } = await run({ good: check('SELECT size FROM raw_good__lines WHERE 0'), bad: check('SELECT size FROM raw_broken__lines'), sum: check('SELECT n FROM sum_broken__total') });
    expect(said.filter(([line]) => line.includes('cannot be used'))).toEqual([[expect.stringContaining(BROKEN), 0], [expect.stringContaining('The reduce `sum_broken` cannot be used.'), 0]]);
    expect(moved('parse.dispatched')).toBeGreaterThan(0);
    expect(issues.map(({ check: name, code, reason }) => [name, code, reason])).toEqual(['bad', 'sum'].map((name) => [name, 'RESOURCE_CHECK_BROKEN', { refusal: 'CONFIG_INVALID' }]));
    expect(costs.map(({ name, examined }) => [name, examined])).toEqual([['good', 2], ['bad', undefined], ['sum', undefined]]);
  });

  it('is said before the next one loads, and is in the log of a supervised run', async () => {
    const seen: string[] = [];
    const see = (line: string): void => { seen.push(line); };
    const watched = { ...NO_MODULES, directory: cache, madeRows: noop, moduleStarts: (_of: string, name: string) => { see(name); }, moduleEnds: (refused: string | null) => { see(String(refused).slice(0, 40)); } };
    const checks = { good: check('SELECT n FROM sum_good__total'), bad: check('SELECT size FROM raw_broken__lines'), sum: check('SELECT n FROM sum_broken__total') };
    await runOutcome({ root, checks, only: Object.keys(checks), base: undefined, logger: { ...logger, warn: (line) => { if (line.includes('cannot be used')) see(`warned ${line.slice(0, 40)}`); } }, validation: undefined, onProgress: undefined, watched, observed: undefined });
    const warned = `warned ${'No statement that reaches this module is'}`;
    expect(seen).toEqual(['raw_good', 'null', 'raw_broken', BROKEN.slice(0, 40), warned, 'sum_good', 'null', 'sum_broken', 'The reduce `sum_broken` cannot be used. ', warned]);
  });

  it.each([
    ['a map', 'SELECT size FROM raw_broken__lines', BROKEN],
    ['a reduce', 'SELECT n FROM sum_broken__total', 'The reduce `sum_broken` cannot be used. tools/broken.ts:1'],
    ['a map two reduces below', 'SELECT n FROM sum_top__total', `resources.reduces.sum_top.rows.of: resources.reduces.sum_above.rows.of: ${BROKEN}`],
  ])('ends a query before the tree is populated: %s', async (_what, sql, words) => {
    expect(await query(sql)).toEqual(['CONFIG_INVALID', expect.stringContaining(words)]);
    expect([populated, said]).toEqual([0, []]);
  });

  it('leaves the refusal of a query to what only a populated run knows, where that comes first', async () => {
    expect(await query('SELECT n FROM sum_changed__total')).toEqual(['USAGE_INVALID', expect.stringContaining('changed_files')]);
    expect(populated).toBe(1);
    // The run ends all the same, so nothing it said may promise otherwise.
    expect(said.filter(([line]) => line.includes('raw_broken'))).toEqual([[`No statement that reaches this module is answered. ${BROKEN}`, 0]]);
  });
});

describe('a run whose modules can be used', () => {
  it('loads each once, and a map none when nothing changed', async () => {
    const loads = async (): Promise<unknown> => {
      const before = [moved('map.modulesLoaded'), moved('reduce.modulesLoaded')] as const;
      expect(await query('SELECT n FROM sum_good__total')).toEqual([{ n: 2 }]);
      return [moved('map.modulesLoaded') - before[0], moved('reduce.modulesLoaded') - before[1]];
    };
    expect([await loads(), await loads(), said]).toEqual([[1, 1], [0, 1], []]);
  });

  it('tells what watches it of each module as it loads, one loaded only for a changed file too', async () => {
    const load = async (): Promise<string[]> => {
      const seen: string[] = [];
      const loads = (): number => moved('map.modulesLoaded') + moved('reduce.modulesLoaded');
      const watched = { ...NO_MODULES, directory: cache, madeRows: noop, moduleStarts: (of: string, name: string) => { seen.push(`${of}.${name}`, String(-loads())); }, moduleEnds: () => { seen.push(String(loads())); } };
      await askAll(root, ['SELECT n FROM sum_good__total'], { watched });
      return seen;
    };
    expect(await load()).toEqual(['maps.raw_good', '0', '1', 'reduces.sum_good', '-1', '2']);
    writeFileSync(safePath.join(root, 'docs/a.md'), '# Other\n');
    expect(await load()).toEqual(['reduces.sum_good', '-2', '3', 'maps.raw_good', '-3', '4']);
  });

  it('loads a reduce once though the tree is populated again', async () => {
    let asked = 0;
    await askAll(root, ['SELECT n FROM sum_good__total'], { asking: () => { asked += 1; if (asked === 1) throw new StoredRowsEvictedError({ tier: 'blob', relation: 'blob_references', missing: 1 }); } });
    expect([asked, moved('reduce.modulesLoaded')]).toEqual([2, 1]);
  });

  it('counts the load of a reduce in its own time and not in that of the population', async () => {
    // A clock that a reduce's load moves, and nothing else.
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => readWorkCounters()['reduce.modulesLoaded']);
    try {
      const { populationMs, reduces } = await run({ good: check('SELECT n FROM sum_good__total') });
      expect([populationMs, reduces['sum_good']?.ms]).toEqual([0, 1]);
    } finally {
      clock.mockRestore();
    }
  });
});

