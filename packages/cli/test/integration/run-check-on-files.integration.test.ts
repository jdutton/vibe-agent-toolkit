/**
 * `runCheckOnFiles` beside `vat resources check`: one check over a few files, from the config of a project that holds none
 * of them. Integration tier: each run is over a real repository.
 */

import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { type CheckResult, runCheckOnFiles } from '../../src/testing.js';
import { checkRun, queryLaneDirs } from '../helpers/query-lane-asks.js';

const CONFIG = 'vibe-agent-toolkit.config.yaml';
const TOKEN = 'made-up-token-41';
const README = 'packages/notes/README.md';

const moduleOf = (tables: string, body: string): string => `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, tables: ${tables}, map: ({ text }) => {${body}} });\n`;
const search = (match: string, over: object = {}): object => ({ module: 'vat:text-search', include: ['**'], exclude: [CONFIG, 'tools/**'], parameters: { patterns: { any_match: { match } } }, ...over });
const own = (module: string, over: object = {}): object => ({ module: `./tools/${module}.ts`, include: ['**/*.txt', '**/.*'], exclude: ['tools/**', '.gitignore'], ...over });
const EVERY = 'SELECT path, line AS finding_line FROM';

const MAPS = {
  repo_text: search('', { include: ['**', 'nowhere/**'], parameters: { patterns: { option_name: { match: 'ownNotesOnly|own-notes', flags: 'i' }, home_path: { match: '/(Users|home)/[a-z]' } } } }),
  text_token: search('made-up'),
  text_perhaps: search('a', { include: ['nowhere/**'], allowEmpty: true }),
  raw_lines: own('lines'),
  raw_throws: own('throws', { include: ['**/*.txt', '**/.*', 'nowhere/**'] }),
  raw_broken: own('broken'),
  setting_names: own('settings', { include: ['**/*.json', '**/*.yml'] }),
  import_names: own('imports', { include: ['**/*.ts', '**/*.mjs', '**/.env'] }),
};
const count = (sql: string): object => ({ module: './tools/count.ts', rows: { of: sql } });
const REDUCES = {
  line_count: count('SELECT root, path FROM raw_lines__lines'),
  // It reads a map with rows of credential files, so what it prints is withheld.
  place_count: count('SELECT root, path FROM raw_lines__lines UNION ALL SELECT root, path FROM text_token__any_match'),
  broken_count: count('SELECT root, path FROM raw_broken__lines'),
  above_count: count('SELECT root, path FROM broken_count__counts'),
  target_count: count('SELECT root, path FROM ts_import_targets'),
};
const CHECKS = Object.fromEntries(Object.entries({
  'option-name-home': { sql: `SELECT path, line AS finding_line, 'named outside its home' AS problem FROM repo_text__option_name
    WHERE path NOT GLOB 'packages/notes/*'
    UNION ALL
    SELECT '${README}', NULL, 'the search no longer finds the option'
    WHERE NOT EXISTS (SELECT 1 FROM repo_text__option_name WHERE path = '${README}')` },
  'no-home-paths': { sql: `${EVERY} repo_text__home_path` },
  // Four maps and a reduce in one run: a search, one that may be empty and is, one that keeps text, and one that prints and throws it. `line` is no column VAT reads.
  everything: { sql: `SELECT path, line AS finding_line, line FROM text_token__any_match
    UNION ALL SELECT path, line, line FROM text_perhaps__any_match
    UNION ALL SELECT path, NULL, NULL FROM raw_lines__lines
    UNION ALL SELECT path, line, line FROM raw_throws__places
    UNION ALL SELECT path, n, n FROM place_count__counts` },
  counted: { sql: 'SELECT path, n FROM line_count__counts' },
  above: { sql: 'SELECT path FROM above_count__counts' },
  settings: { sql: 'SELECT path, name FROM setting_names__settings ORDER BY path' },
  imports: { sql: 'SELECT path, name FROM import_names__imports ORDER BY path' },
  misspelt: { sql: `${EVERY} repo_text__home_paths` },
  anything: { sql: 'SELECT path FROM git_content' },
  targets: { sql: 'SELECT path FROM ts_import_targets' },
  'targets-reduced': { sql: 'SELECT path FROM target_count__counts' },
  broken: { sql: 'SELECT path FROM raw_broken__lines' },
}).map(([name, check]) => [name, { description: name, ...check } as ResourceCheck]));

const LINES = "{ lines: { text: { type: 'text', max: 200 } } }";
const PROJECT = {
  [CONFIG]: JSON.stringify({ resources: { maps: MAPS, reduces: REDUCES, checks: CHECKS, unmapped: ['vendor/**'] } }),
  'tools/bad.yaml': 'resources: { maps: { repo_text: { module: vat:text-search, include: ["**"] } } }\n',
  'tools/lines.ts': moduleOf(LINES, "console.log('read', text.length, text); return { lines: [{ text }] };"),
  'tools/count.ts': `import { defineReduce } from 'vibe-agent-toolkit/authoring';
export default defineReduce({
  input: { rows: { of: { path: { type: 'text' } } } }, tables: { counts: { path: { type: 'text', max: 200 }, n: { type: 'integer' } } },
  reduce: ({ rows: { of } }) => { console.log('counting', of.length); return { counts: of.slice(-1).map(({ path }) => ({ path, n: of.length })) }; },
});\n`,
  'tools/settings.ts': moduleOf("{ settings: { name: { type: 'text', max: 40 } } }", 'return { settings: tree.documents.flatMap(({ value }) => Object.keys(value as object).map((name) => ({ name }))) };').replace("['raw']", "['jsonc', 'yaml']").replace('{ text }', '{ tree }'),
  'tools/imports.ts': moduleOf("{ imports: { name: { type: 'text', max: 40 } } }", 'return { imports: tree.statements.filter(ts.isImportDeclaration).map(({ moduleSpecifier }) => ({ name: ts.isStringLiteral(moduleSpecifier) ? moduleSpecifier.text : null })) };').replace("['raw']", "['ts', 'js']").replace('{ text }', '{ tree, ts }'),
  'tools/throws.ts': moduleOf("{ places: { line: { type: 'integer' } } }", 'console.log(text); throw new Error(text);'),
  'tools/gitconfig': '[core]\n\tautocrlf = true\n\tsafecrlf = true\n',
  'tools/broken.ts': "console.log('loading'); throw new Error('no');\n",
};
const NOTES = { [README]: 'Set own-notes.\n', 'a.txt': 'one\n', 'b.txt': 'two\n' };
/** Each kind of credential file, with a made-up token. */
const CREDENTIALS = Object.fromEntries(['.npmrc', '.yarnrc.yml', '.yarnrc.yaml', '.env.example'].map((path) => [path, `key: ${TOKEN}\n`]));

const dirs = queryLaneDirs();
let project = '';
beforeAll(() => { project = dirs.plantTree(PROJECT); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { dirs.removeAll(); });

const run = (check: string, files: Readonly<Record<string, string>>, config = CONFIG): Promise<CheckResult> =>
  runCheckOnFiles({ config: pathToFileURL(safePath.join(project, config)), check, files });

describe('a check over a few files', () => {
  it('passes while the search finds the option at its home, and fails once it is renamed', async () => {
    const snapshots = (): number => readWorkCounters()['git.snapshots'] ?? 0;
    const before = snapshots();
    // With these settings of the machine's, git refuses to add a file whose lines end as these do.
    vi.stubEnv('GIT_CONFIG_GLOBAL', safePath.join(project, 'tools/gitconfig'));
    // Every file counts, one `.gitignore` names too. An `include` and the `unmapped` glob of config meet none of them, and no finding says so.
    expect(await run('option-name-home', { ...NOTES, '.gitignore': '*.log\n', 'a.log': 'one\n' })).toEqual({ outcome: 'passed', rows: [], findings: [], examined: 5, printed: [] });
    // The project the config is in is not listed: its search is no file.
    expect(snapshots() - before).toBe(1);
    const renamed = await run('option-name-home', { ...NOTES, [README]: 'Set my-notes.\n' });
    expect(renamed).toEqual({ outcome: 'failed', rows: [{ path: README, finding_line: null, problem: 'the search no longer finds the option' }], findings: [], examined: 3, printed: [] });
  });

  it('is broken by no file at all, whatever its SQL selects, and by a map that no file reaches', async () => {
    expect(await run('anything', {})).toMatchObject({ outcome: 'broken', findings: [{ code: 'RESOURCE_CHECK_BROKEN' }] });
    // A map that no file reaches, and that does not say it may be empty.
    expect(await run('no-home-paths', { [CONFIG]: '' })).toMatchObject({ outcome: 'broken', findings: [{ code: 'CONFIG_INVALID', message: expect.stringContaining('repo_text') }] });
  });

  describe('over files that `extractors.data` or `extractors.ts` may be for', () => {
    const sql = {
      data: 'SELECT r.path FROM data__documents JOIN data__routes r USING (blob, variant)', ts: 'SELECT path FROM ts_imports', none: 'SELECT path FROM git_content WHERE 0',
      reduced: 'SELECT path FROM ts_count__counts', 'data-routes': 'SELECT path FROM data__routes', 'ts-routes': 'SELECT path FROM ts__routes',
    };
    const checks = Object.fromEntries(Object.entries(sql).map(([name, each]) => [name, { description: name, sql: each }]));
    const reduces = { ts_count: { module: './tools/count.ts', rows: { of: 'SELECT root, path FROM ts_imports' } } };
    const over = (extractors: object | undefined, check: string, files: Readonly<Record<string, string>>, validation: object = {}): Promise<CheckResult> => {
      const other = dirs.plantTree({ ...PROJECT, [CONFIG]: JSON.stringify({ resources: { ...(extractors && { extractors }), reduces, checks, validation } }) });
      return runCheckOnFiles({ config: pathToFileURL(safePath.join(other, CONFIG)), check, files });
    };
    const DECLARED = { data: { include: ['settings/*.json'] }, ts: { exclude: ['dist/**'] } };
    const MISSPELT = { 'setings/a.json': '{}', 'src/a.tss': 'export {};\n' };

    it.each([['data', 'data'], ['ts', 'ts'], ['reduced', 'ts']])('is broken where %s reads a declared block that is for none of them: a path misspelt is no answer', async (check, block) => {
      expect(await over(DECLARED, check, MISSPELT)).toMatchObject({ outcome: 'broken', findings: [{ code: 'CONFIG_INVALID', message: expect.stringContaining(`resources.extractors.${block} is declared, but it routed no file`) }] });
    });

    it('says nothing of a block that the check does not read, or that says itself that it may be empty', async () => {
      expect(await over(DECLARED, 'none', MISSPELT)).toMatchObject({ outcome: 'passed', printed: [] });
      // The other block is still for none of them.
      expect(await over(DECLARED, 'ts', { 'src/a.ts': 'export {};\n' })).toMatchObject({ outcome: 'passed', printed: [] });
      const empty = { data: { ...DECLARED.data, allowEmpty: true }, ts: { ...DECLARED.ts, allowEmpty: true } };
      for (const check of ['data', 'reduced']) expect((await over(empty, check, MISSPELT)).printed.filter((line) => !line.startsWith('counting'))).toEqual([]);
    });

    it('prints which `include` globs of a block it reads meet none of them, whatever severity config gives that', async () => {
      const globs = { data: { include: ['package.json', 'settings/*.json'] } };
      const files = { ...MISSPELT, 'package.json': '{}' };
      const severity = { severity: { DATA_INCLUDE_GLOB_INERT: 'error', MAP_GLOB_INERT: 'error' } };
      expect(await over(globs, 'data-routes', files, severity)).toMatchObject({ outcome: 'failed', rows: [{ path: 'package.json' }], findings: [], printed: [expect.stringContaining('include glob "settings/*.json" matches no')] });
      expect((await over(globs, 'data-routes', { ...files, 'settings/a.json': '{}' }, severity)).printed).toEqual([]);
      expect((await over(globs, 'none', files, severity)).printed).toEqual([]);
    });

    it.each(['data', 'ts'])('prints that none of them has rows of `%s`, where the check reads those and config declares no such block', async (block) => {
      expect(await over(undefined, block, MISSPELT)).toMatchObject({ outcome: 'passed', printed: [expect.stringContaining(`\`${block}\``)] });
      expect((await over(undefined, block, { 'package.json': '{}', 'src/a.ts': 'export {};\n' })).printed).toEqual([]);
    });
  });

  it('is broken by a misspelt pattern name in its SQL', async () => {
    const { outcome, findings } = await run('misspelt', { 'a.txt': 'one' });
    expect([outcome, JSON.stringify(findings)]).toEqual(['broken', expect.stringContaining('repo_text__home_paths')]);
  });

  it('warns that no config compiles the files, where the check or its reduce reads what imports lead to', async () => {
    const source = { 'a.ts': "import './b.js';\n", 'b.ts': 'export {};\n', 'tsconfig.json': '{ "include": ["*.ts"] }', '.env.ts': `import './${TOKEN}.js';\n` };
    const compiled = { ...source, 'package.json': '{ "scripts": { "build": "tsc -p ." } }' };
    const warning = expect.stringContaining('`ts_import_targets`') as unknown;
    const unread = expect.objectContaining({ severity: 'warning', code: 'TS_CREDENTIAL_FILE_NOT_ROUTED', path: '.env.ts' }) as unknown;
    expect(await run('targets', source)).toEqual({ outcome: 'passed', rows: [], findings: [unread], examined: null, printed: [warning] });
    const reduced = await run('targets-reduced', source);
    expect(reduced.printed).toEqual(['counting 0', warning]);
    expect(JSON.stringify(reduced)).not.toContain(TOKEN);
    expect(await run('targets', compiled)).toMatchObject({ outcome: 'failed', rows: [{ path: 'a.ts' }], printed: [] });
    // A file that imports nothing has no rows for a good reason.
    expect((await run('targets', { ...compiled, 'a.ts': 'export {};\n' })).printed.join('')).not.toContain('ts_import_targets');
    // The refusal says more than the warning would.
    const refused = await run('targets', { ...compiled, 'tsconfig.json': '{' });
    expect([refused.outcome, refused.printed.join('').includes('ts_import_targets')]).toEqual(['broken', false]);
  });

  it('is broken by a map that cannot be used, and gives what its module printed first', async () => {
    expect(await run('broken', { 'a.txt': 'one' })).toMatchObject({ outcome: 'broken', findings: [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message: expect.stringContaining('raw_broken') }], examined: null, printed: ['loading'] });
  });

  it('gives a check over a reduce its rows, what the reduce prints, and the files the map below it read as its count', async () => {
    const { printed, ...result } = await run('counted', { '.a': 'one', 'b.txt': 'two', 'c.md': 'three' });
    expect(result).toEqual({ outcome: 'failed', rows: [{ path: 'b.txt', n: 2 }], findings: [], examined: 2 });
    expect(printed.at(-1)).toBe('counting 2');
  });

  it('is broken by a map that cannot be used two reduces below, and says the way to it', async () => {
    const { outcome, findings } = await run('above', { 'a.txt': 'one' });
    expect([outcome, findings]).toEqual(['broken', [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message: expect.stringMatching(/above_count\.rows\.of: .*broken_count\.rows\.of: The map `raw_broken` cannot be used/) }]]);
  });

  it('gives a map of data its files by the kind a run gives them, a credential file and one that does not parse among them', async () => {
    const files = { 'tsconfig.json': '{ // a comment\n  "files": [], }', 'a.yml': 'one: 1\n---\ntwo: 2\n', 'package.json': '{}', 'b.yml': '[', '.yarnrc.yml': `npmAuthToken: ${TOKEN}\n` };
    const result = await run('settings', files);
    expect(result.rows).toEqual([{ path: 'a.yml', name: 'one' }, { path: 'a.yml', name: 'two' }, { path: 'tsconfig.json', name: 'files' }]);
    expect(result.findings.map(({ code, path }) => [code, path])).toEqual([['MAP_FILE_NO_ROWS', '.yarnrc.yml'], ['MAP_FILE_NO_ROWS', 'b.yml']]);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('gives a map of scripts its files, and one that does not parse is a file with no rows', async () => {
    const result = await run('imports', { 'a.ts': "import type { A } from './a-type.js';", 'b.mjs': "import './b.js';", 'c.ts': "import './c.js'; const c = ;", 'd.d.ts': "import './d.js';", '.env': TOKEN });
    expect(result.rows).toEqual([{ path: 'a.ts', name: './a-type.js' }, { path: 'b.mjs', name: './b.js' }]);
    expect(result.findings.map(({ code, path }) => [code, path])).toEqual([['MAP_FILE_NO_ROWS', 'c.ts']]);
  });

  it('is broken by a mistake in config, and by a name config has no check by', async () => {
    for (const [check, config, says] of [['toString', CONFIG, 'toString'], ['everything', 'tools/bad.yaml', 'patterns'], ['everything', 'tools/none.yaml', 'none.yaml']] as const) {
      const result = await run(check, NOTES, config);
      expect(result).toEqual({ outcome: 'broken', rows: [], findings: [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message: expect.stringContaining(says) }], examined: null, printed: [] });
    }
  });

  it.each([
    [['/etc/a']], [['C:/a']], [['../a']], [['a/../b']], [['./a']], [['a//b']], [[String.raw`a\b`]], [['.git/config']], [['a/.GIT/config']], [['']], [['a.txt', 'A.txt']], [['Docs/a', 'docs/b']],
    [['a', 'a/b']], [['caf\u00E9', 'cafe\u0301']],
  ])('throws for a path no repository on every machine has: %j', async (paths) => {
    await expect(run('no-home-paths', Object.fromEntries(paths.map((path) => [path, 'x'])))).rejects.toThrow(JSON.stringify(paths.at(-1)));
  });
});

describe('the same check from `vat resources check`', () => {
  const FILES = { ...NOTES, ...CREDENTIALS, 'vendor/v.txt': 'made-up', 'home.md': '/home/a\n' };
  let helped: CheckResult;
  let ran: Awaited<ReturnType<typeof checkRun>>;
  let left: { readonly cached: readonly string[]; readonly temporary: readonly string[] };

  beforeAll(async () => {
    const root = dirs.plantTree({ ...PROJECT, ...FILES }, 'project');
    const temporary = safePath.join(root, '../temporary');
    mkdirSyncReal(temporary);
    const cache = dirs.freshCache();
    const usual = normalizedTmpdir();
    const useTemporary = (folder: string): void => { for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, folder); };
    useTemporary(temporary);
    helped = await run('everything', FILES);
    left = { cached: readdirSync(cache), temporary: readdirSync(temporary) };
    useTemporary(usual);
    ran = await checkRun(root, CHECKS, [], ['everything']);
    expect(readdirSync(cache), 'a run that keeps what it makes').not.toEqual([]);
  });

  it('is a run that keeps nothing: no cache of VAT\'s, and no temporary folder', () => {
    expect(left).toEqual({ cached: [], temporary: [] });
  });

  it('selects the same rows and finds the same beside them, but for the globs that match nothing', () => {
    const isOwn = ({ code }: { readonly code: string }): boolean => code === 'CUSTOM:everything';
    const isGlob = ({ code }: { readonly code: string }): boolean => code === 'MAP_GLOB_INERT';
    expect(ran.issues.filter(isGlob).map(({ message }) => message)).toEqual([expect.stringContaining('raw_throws')]);
    expect(helped.rows.map(({ path, finding_line: line }) => [path, line ?? undefined])).toEqual(ran.issues.filter(isOwn).map(({ location, line }) => [location, line]));
    expect(helped.findings).toEqual(ran.issues.filter((issue) => !isOwn(issue) && !isGlob(issue)).map(({ severity, code, location, message }) => ({ severity, code, path: location ?? null, message })));
    expect([helped.rows.length, helped.findings.length, helped.examined, helped.outcome]).toEqual([7, 10, ran.costs[0]?.examined, 'failed']);
  });

  it('withholds the same: a search reads credential files, and nothing a module keeps, prints or throws of one is told', () => {
    const paths = Object.keys(CREDENTIALS).toSorted((a, b) => a.localeCompare(b));
    const findingsWith = (words: string): unknown[] => helped.findings.filter(({ message }) => message.includes(words)).map(({ path }) => path);
    expect(helped.rows.map(({ path }) => String(path)).filter((path) => path in CREDENTIALS).toSorted((a, b) => a.localeCompare(b))).toEqual(paths);
    expect([findingsWith('MAP_CREDENTIAL_FILE'), findingsWith('(withheld')]).toEqual([paths, paths]);
    expect(helped.printed.filter((line) => line.includes('(withheld'))).toHaveLength(1);
    // The reduce's own print, over rows of a map that has some of one.
    expect(helped.printed.join()).not.toContain('counting');
    expect(JSON.stringify([helped, ran])).not.toContain(TOKEN);
  });

  it('gives what the modules print, and the warning of a column that nearly has a name VAT reads', () => {
    expect(helped.printed).toEqual(expect.arrayContaining([expect.stringContaining('read 4 one'), expect.stringMatching(/^one/u), expect.stringContaining('"line" (reserved: "finding_line")')]));
  });
});
