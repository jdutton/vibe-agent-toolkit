/**
 * The maps an adopter wrote, in a run of `vat resources check` and of a query, over one committed tree: which files
 * reach each map, what a broken or unreached one breaks, and what a run that names none does for them: nothing.
 */

import { rmSync, writeFileSync } from 'node:fs';

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runResourcesCheckPhase } from '../../src/commands/resources/check.js';
import { queryCommand } from '../../src/commands/resources/query.js';
import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { ask, askAll, checkRun, queryLaneDirs } from '../helpers/query-lane-asks.js';
import { captureCommand } from '../helpers/stdout-capture.js';

const TOKEN = 'made-up-token-41';
const LINKS = symlinkCapability();

const moduleOf = (tables: string, body: string): string => `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, tables: ${tables}, map: ({ text }) => {${body}} });\n`;
const HITS = "{ hits: { at: { type: 'integer' } } }";

/** Each map's config, beside which `ONE` is a file it gets. */
const ONE = { include: ['docs/a.txt'] };
const MAPS = {
  raw_lines: { module: './tools/lines.ts', include: ['**/*.txt', 'none/**'], exclude: ['docs/kept-out.txt'] },
  raw_nuls: { module: './tools/nuls.ts', include: ['**/*.tfvars'] },
  raw_broken: { module: './tools/broken.ts', ...ONE },
  raw_unread: { module: './tools/broken.ts', ...ONE },
  raw_nowhere: { module: './tools/nuls.ts', include: ['nowhere/**'] },
  raw_perhaps: { module: './tools/nuls.ts', include: ['nowhere/**'], allowEmpty: true },
  raw_throws: { module: './tools/throws.ts', include: ['docs/b.txt'] },
};
const EMPTY_SQL = 'SELECT at FROM raw_nowhere__hits';
const CHECKS: Readonly<Record<string, ResourceCheck>> = Object.fromEntries(Object.entries({
  lines: { sql: 'SELECT path, text FROM raw_lines__lines WHERE long' },
  stated: { sql: 'SELECT path FROM raw_lines__lines WHERE 0', examined: 'SELECT COUNT(*) + 3 FROM raw_lines__routes' },
  nuls: { sql: 'SELECT path, at FROM raw_nuls__hits' },
  broken: { sql: 'SELECT 1 AS x FROM raw_broken__hits' },
  nowhere: { sql: EMPTY_SQL },
  'nowhere-stated': { sql: EMPTY_SQL, examined: 'SELECT 1' },
  'nowhere-excused': { sql: EMPTY_SQL, examined: 'SELECT 1', allowEmpty: true },
  perhaps: { sql: 'SELECT at FROM raw_perhaps__hits' },
  throws: { sql: 'SELECT at FROM raw_throws__hits UNION SELECT at FROM raw_nuls__hits UNION SELECT seq FROM raw_lines__lines WHERE 0' },
  unchosen: { sql: "SELECT path FROM git_content WHERE path LIKE 'docs/%' EXCEPT SELECT path FROM raw_lines__routes", examined: 'SELECT 1' },
}).map(([name, check]) => [name, { description: name, ...check } as ResourceCheck]));

const configOf = (over: object = {}): string => JSON.stringify({ resources: { maps: MAPS, unmapped: ['docs/unmapped.*'], checks: CHECKS, extractors: { data: { include: ['docs/*.json'], exclude: ['docs/a.json'] } }, ...over } });

const TREE = {
  'vibe-agent-toolkit.config.yaml': configOf(),
  '.gitignore': 'docs/ignored.txt\n',
  'tools/lines.ts': moduleOf("{ lines: { long: { type: 'boolean' }, over: { type: 'integer', nullable: true }, size: { type: 'real' }, text: { type: 'text', max: 1024 } } }", String.raw`console.log('PRINTED'); return { lines: text.split('\n').map((line) => ({ long: line.length > 5, over: line.length > 5 ? line.length - 5 : null, size: line.length, text: line })) };`),
  'tools/nuls.ts': moduleOf(HITS, String.raw`return { hits: [...text].flatMap((unit, at) => (unit === '\0' ? [{ at }] : [])) };`),
  'tools/throws.ts': moduleOf(HITS, "throw new Error('no ' + text);"),
  'tools/broken.ts': 'export default = ;\n',
  'docs/a.txt': 'a\n',
  'docs/b.txt': 'longer\n',
  'docs/kept-out.txt': 'longer\n',
  'docs/ignored.txt': 'longer\n',
  'docs/unmapped.txt': 'longer\n',
  'docs/unmapped.json': '{"name":"seen"}\n',
  'docs/a.json': '{"name":"hidden"}\n',
  'prod.tfvars': `key = "${TOKEN}\0"\n`,
};

const dirs = queryLaneDirs();
let root: string;
type Run = Awaited<ReturnType<typeof checkRun>>;
let full: Run;
/** What the runs wrote to their logger, and the full one to stdout. */
const shown: string[] = [];

const run = (at: string, checks = CHECKS, only?: readonly string[]): Promise<Run> => checkRun(at, checks, shown, only);

/** One check's findings, as code and refusal or path, and what it examined. */
function outcomeOf(name: string): unknown {
  const issues = full.issues.filter(({ check }) => check === name).map(({ code, reason, location }) => [code, reason === undefined ? location : (reason as { refusal: string }).refusal]);
  return [issues, full.costs.find((cost) => cost.name === name)?.examined];
}
const unownedOf = ({ issues }: Pick<Run, 'issues'>): string[] => issues.filter(({ check }) => check === undefined).map(({ code, location, field }) => `${code} ${location ?? field ?? ''}`);

beforeAll(async () => {
  dirs.freshCache();
  root = dirs.plantTree(TREE);
  writeFileSync(safePath.join(root, 'docs/ignored.txt'), 'longer\n');
  if (LINKS !== null) createSymlink(LINKS, 'b.txt', safePath.join(root, 'docs/link.txt'), 'file');
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text) => shown.push(String(text)) > 0);
  full = await run(root).finally(() => { stdout.mockRestore(); });
});
afterAll(() => {
  vi.unstubAllEnvs();
  dirs.removeAll();
});

describe('a check that reaches a map', () => {
  it('answers from the files the map was given, and counts them when it states no count', () => {
    expect(outcomeOf('lines')).toEqual([[['CUSTOM:lines', 'docs/b.txt']], 2]);
    expect(outcomeOf('nuls')).toEqual([[['CUSTOM:nuls', 'prod.tfvars']], 1]);
  });

  it('counts the files of every map it reaches', () => {
    expect(outcomeOf('throws')).toEqual([[['CUSTOM:throws', undefined]], 3]);
  });

  it('keeps the count it states', () => {
    expect(outcomeOf('stated')).toEqual([[], 5]);
    expect(outcomeOf('unchosen')).toEqual([expect.arrayContaining([['CUSTOM:unchosen', 'docs/kept-out.txt'], ['CUSTOM:unchosen', 'docs/unmapped.txt']]), 1]);
  });

  it('breaks alone when the module cannot be used', () => {
    expect(outcomeOf('broken')).toEqual([[['RESOURCE_CHECK_BROKEN', 'CONFIG_INVALID']], undefined]);
    expect(full.issues.find(({ check }) => check === 'broken')?.message).toContain('tools/broken.ts:1');
  });

  it.each(['nowhere', 'nowhere-stated', 'nowhere-excused'])('breaks when no file reaches the map, whatever it says it examined: %s', (name) => {
    expect(outcomeOf(name)).toEqual([[['RESOURCE_CHECK_BROKEN', 'CONFIG_INVALID']], undefined]);
  });

  it('passes with a count of 0 when the map may be empty', () => {
    expect(outcomeOf('perhaps')).toEqual([[], 0]);
  });
});

describe('the run', () => {
  it('says once what stopped a file, which glob matches nothing, and which map no check reaches', () => {
    expect(unownedOf(full)).toEqual(['MAP_FILE_NO_ROWS docs/b.txt', 'MAP_GLOB_INERT resources.maps.raw_lines.include', 'MAP_UNUSED resources.maps.raw_unread']);
  });

  it('shows neither what a module prints nor a credential file\'s text', () => {
    expect(JSON.stringify([full, shown])).not.toMatch(new RegExp(`PRINTED|${TOKEN}`, 'u'));
  });

  it('reports how many files each map read and dropped', () => {
    expect(full.maps).toEqual({ raw_lines: { files: 2, dropped: {} }, raw_nuls: { files: 1, dropped: {} }, raw_perhaps: { files: 0, dropped: {} }, raw_throws: { files: 0, dropped: {} } });
  });

  it('does nothing for the maps when no statement names one, and still says that no check does', async () => {
    const before = readWorkCounters();
    const { maps, issues } = await run(root, { paths: { description: 'paths', sql: 'SELECT path FROM resource_realizations WHERE 0' } as ResourceCheck });
    const after = readWorkCounters();
    expect(after['map.modulesLoaded'] - before['map.modulesLoaded']).toBe(0);
    expect(after['map.filesMapped'] - before['map.filesMapped']).toBe(0);
    expect(maps).toEqual({});
    expect(unownedOf({ issues })).toEqual(['MAP_UNUSED resources.maps.raw_unread']);
  });

  it('asks which maps no check reaches only of every check', async () => {
    expect(unownedOf(await run(root, CHECKS, ['nuls']))).toEqual([]);
  });

  it('warns of a glob whose files are of kinds the map does not take, at the severity config gives it, and fails nothing by itself', async () => {
    const maps = { data_text: { module: './tools/data.ts', include: ['docs/*.json', 'docs/*.txt'] } };
    const checks = { data: { description: 'data', sql: 'SELECT at FROM data_text__hits' } } as Readonly<Record<string, ResourceCheck>>;
    const over = (validation: object): object => ({ ...TREE, 'tools/data.ts': moduleOf(HITS, 'return { hits: [] };').replace("['raw']", "['json']"), 'vibe-agent-toolkit.config.yaml': configOf({ maps, unmapped: [], checks, validation }) });
    const { issues } = await run(dirs.plantTree(over({}) as typeof TREE), checks);
    expect(issues.map(({ code, severity, field }) => [code, severity, field])).toEqual([['MAP_GLOB_KIND_MISMATCH', 'warning', 'resources.maps.data_text.include']]);
    expect((await run(dirs.plantTree(over({ severity: { MAP_GLOB_KIND_MISMATCH: 'ignore' } }) as typeof TREE), checks)).issues).toEqual([]);
  });

  it('is refused when a module file is not there, though nothing reaches its map', async () => {
    const other = dirs.plantTree({ 'a.txt': 'a', 'vibe-agent-toolkit.config.yaml': configOf({ checks: {}, maps: { raw_gone: { module: './tools/gone.ts', include: ['**'] } } }) });
    const refusal = await run(other, {}).catch((error: unknown) => error);
    expect(refusalCodeOf(refusal)).toBe('CONFIG_INVALID');
    expect((refusal as Error).message).toContain('resources.maps.raw_gone.module names no file: ./tools/gone.ts');
  });

  it('fails nothing in `vat validate` over a module that cannot be used and no check reaches, and holds `severity` for a map apart from the one for `data`, in a query too', async () => {
    const checks = { quiet: { description: 'quiet', sql: 'SELECT path FROM raw_lines__lines WHERE 0' } };
    const severity = { DATA_INCLUDE_GLOB_INERT: 'error', MAP_GLOB_INERT: 'ignore' };
    const other = dirs.plantTree({ ...TREE, 'vibe-agent-toolkit.config.yaml': configOf({ checks, validation: { severity } }) });
    const decision = Promise.resolve({ mode: 'sequential', declinedBy: { condition: 'not-settled' } } as const);
    const { report } = await runResourcesCheckPhase({ root: other, debug: false, verbose: false, base: undefined, decision });
    expect([report.summary.errors, [...new Set(report.findings.map(({ code }) => code))]]).toEqual([0, ['MAP_UNUSED']]);
    const { stdout, stderr } = await captureCommand(() => queryCommand('SELECT path FROM raw_lines__routes', other, { format: 'json' }));
    expect(stdout).toContain('docs/a.txt');
    expect(stderr).not.toContain('GLOB_INERT');
  });
});

describe('a query', () => {
  it('names a map\'s tables, and still gives the other files\' rows when one file has none', async () => {
    const { rows, findings } = await askAll(root, ['SELECT path, seq, long, over FROM raw_lines__lines ORDER BY path, seq', 'SELECT path, state, code FROM raw_throws__routes']);
    expect(rows[0]).toEqual([['docs/a.txt', 0, 0, null], ['docs/a.txt', 1, 0, null], ['docs/b.txt', 0, 1, 1], ['docs/b.txt', 1, 0, null]].map(([path, seq, long, over]) => ({ path, seq, long, over })));
    expect(rows[1]).toEqual([{ path: 'docs/b.txt', state: 'defective', code: 'MAP_FAILED' }]);
    expect(findings).toMatchObject([{ code: 'MAP_FILE_NO_ROWS', location: 'docs/b.txt' }]);
  });

  it('divides a whole number of a `real` column as the real number it is', async () => {
    expect((await ask(root, "SELECT typeof(size) AS type, size / 4 AS part FROM raw_lines__lines WHERE text = 'longer'")).rows).toEqual([{ type: 'real', part: 1.5 }]);
  });

  it.each([
    ['a module that cannot be used', 'SELECT * FROM raw_broken__hits', 'CONFIG_INVALID', 'tools/broken.ts:1'],
    ['a map no file reaches', EMPTY_SQL, 'CONFIG_INVALID', 'raw_nowhere'],
    ['a CTE in a map\'s name', 'WITH raw_nuls__hits AS (SELECT 1 AS at) SELECT at FROM raw_nuls__hits', 'USAGE_INVALID', 'rename the CTE'],
    ['a table of a map in single quotes', "SELECT at FROM 'raw_nuls__hits'", 'USAGE_INVALID', "A single-quoted 'raw_nuls__hits' is a string, not a name"],
    ['a CTE in the name of a table of a map that cannot be used', 'WITH raw_broken__hits AS (SELECT 1 AS at) SELECT at FROM raw_broken__hits', 'USAGE_INVALID', 'rename the CTE'],
    ['a map\'s name misspelt', 'SELECT at FROM raw_nulls__hits', 'USAGE_INVALID', '\n  raw_lines__routes\n  raw_lines__<table>\n  raw_nuls__routes\n  raw_nuls__<table>\n'],
    ['a table the map has not', 'SELECT at FROM raw_nuls__hit', 'USAGE_INVALID', '\n  raw_nuls__hits\n  raw_nuls__routes\n  raw_lines__routes\n  raw_lines__<table>\n'],
  ])('is refused over %s', async (_what, sql, code, words) => {
    const refusal = await ask(root, sql).catch((error: unknown) => error);
    expect(refusalCodeOf(refusal)).toBe(code);
    expect((refusal as Error).message).toContain(words);
  });

  it('names on stderr each glob that matches nothing, and in its report how many files each map read', async () => {
    const { stdout, stderr } = await captureCommand(() => queryCommand('SELECT path FROM raw_lines__routes', root, { format: 'json' }));
    expect(stderr).toMatch(/none\/\*\*.*MAP_GLOB_INERT/u);
    expect(stdout).toMatch(/"maps":\s*\{\s*"raw_lines":\s*\{\s*"files":\s*2,/u);
  });

  it('is refused with git\'s reason over a tree that is no repository', async () => {
    const other = dirs.plantTree({ ...TREE });
    rmSync(safePath.join(other, '.git'), { recursive: true });
    const refusal = await ask(other, 'SELECT path FROM raw_lines__routes').catch((error: unknown) => error);
    expect(refusalCodeOf(refusal)).toBe('INPUT_UNREADABLE');
    expect((refusal as Error).message).toMatch(/not a git repository|git gave no answer/u);
  });

  it('keeps a file\'s `data` rows apart from its maps', async () => {
    const { rows } = await askAll(root, ["SELECT path FROM data__routes WHERE path LIKE 'docs/%'"]);
    expect(rows[0]).toEqual([{ path: 'docs/unmapped.json' }]);
    const other = dirs.plantTree({ ...TREE, 'vibe-agent-toolkit.config.yaml': configOf({ checks: {}, maps: { raw_json: { module: './tools/nuls.ts', include: ['docs/*.json'] } } }) });
    writeFileSync(safePath.join(other, 'docs/untracked.json'), '1');
    expect((await ask(other, 'SELECT path, state FROM raw_json__routes')).rows).toEqual([{ path: 'docs/a.json', state: 'facts' }, { path: 'docs/untracked.json', state: 'facts' }]);
  });
});

describe('a project that lies in a folder whose files hold credentials', () => {
  const globs = ['**/*.yml', '**/*.json'];
  const maps = { raw_text: { module: './tools/lines.ts', include: globs }, raw_stops: { module: './tools/throws.ts', include: globs }, raw_words: { module: './tools/words.ts', include: globs } };
  const checks = {
    text: { description: 'text', sql: 'SELECT text FROM raw_text__lines UNION SELECT CAST(at AS TEXT) FROM raw_stops__hits' },
    data: { description: 'data', sql: 'SELECT path, scalarText FROM data__nodes JOIN data__routes USING (blob)' },
  } as Readonly<Record<string, ResourceCheck>>;

  it('keeps the credential file\'s text from its maps, its rows and its errors, and judges the file beside it as ever', async () => {
    const secret = 'gh/hosts.yml';
    const files = {
      'vibe-agent-toolkit.config.yaml': configOf({ maps, checks, unmapped: [], extractors: { data: { include: globs } } }),
      'tools/lines.ts': TREE['tools/lines.ts'], 'tools/throws.ts': TREE['tools/throws.ts'],
      'tools/words.ts': moduleOf("{ words: { word: { type: 'text', oneOf: ['token', 'none'] } } }", "return { words: [{ word: text.includes('token') ? 'token' : 'none' }] };"),
      [secret]: `{"token":"${TOKEN}"}\n`, 'app.yml': 'a: 1\n',
    };
    const at = dirs.plantTree(files, '.config');
    const { rows, findings } = await askAll(at, ['SELECT path, state, code FROM raw_text__routes ORDER BY path', 'SELECT path FROM data__routes', 'SELECT path, word FROM raw_words__words ORDER BY path']);
    expect(rows).toEqual([
      [{ path: 'app.yml', state: 'facts', code: null }, { path: secret, state: 'refused', code: 'MAP_CREDENTIAL_FILE' }],
      [{ path: 'app.yml' }],
      // A map that keeps no free text is given it, and its rows are stored: a word is one its own module lists.
      [{ path: 'app.yml', word: 'none' }, { path: secret, word: 'token' }],
    ]);
    const said = await run(at, checks);
    expect(unownedOf(said)).toEqual(expect.arrayContaining([`DATA_CREDENTIAL_FILE_NOT_ROUTED ${secret}`, `MAP_FILE_NO_ROWS ${secret}`]));
    expect(JSON.stringify([rows, findings, said])).not.toContain(TOKEN);
  });
});
