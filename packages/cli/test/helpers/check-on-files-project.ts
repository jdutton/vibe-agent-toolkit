/** The project whose checks the suites of `runCheckOnFiles` run: its maps, reduces and checks, and none of the files they are run over. */

import { pathToFileURL } from 'node:url';

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { afterAll, afterEach, beforeAll, vi } from 'vitest';

import { type CheckResult, runCheckOnFiles } from '../../src/testing.js';

import { queryLaneDirs } from './query-lane-asks.js';

export const CONFIG = 'vibe-agent-toolkit.config.yaml';
/** The same project, with blocks declared. */
const OTHER_CONFIGS = ['declared.yaml', 'data-declared.yaml'];
export const TOKEN = 'made-up-token-41';
export const README = 'packages/notes/README.md';

const moduleOf = (tables: string, body: string): string => `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, tables: ${tables}, map: ({ text }) => {${body}} });\n`;
const search = (match: string, over: object = {}): object => ({ module: 'vat:text-search', include: ['**'], exclude: [CONFIG, ...OTHER_CONFIGS, 'tools/**'], parameters: { patterns: { any_match: { match } } }, ...over });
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
  import_count: count('SELECT root, path FROM ts_imports'),
  target_count: count('SELECT root, path FROM ts_import_targets'),
};
export const CHECKS = Object.fromEntries(Object.entries({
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
  names: { sql: 'SELECT path, name FROM setting_names__settings UNION ALL SELECT path, name FROM import_names__imports ORDER BY path' },
  anything: { sql: 'SELECT path FROM git_content' },
  targets: { sql: 'SELECT path FROM ts_import_targets' },
  'targets-reduced': { sql: 'SELECT path FROM target_count__counts' },
  'data-paths': { sql: 'SELECT path FROM data__routes' },
  'import-paths': { sql: 'SELECT path FROM ts_imports' },
  'imports-reduced': { sql: 'SELECT path FROM import_count__counts' },
}).map(([name, check]) => [name, { description: name, ...check } as ResourceCheck]));

const LINES = "{ lines: { text: { type: 'text', max: 200 } } }";
const configOf = (over: object): string => JSON.stringify({ resources: { maps: MAPS, reduces: REDUCES, checks: CHECKS, unmapped: ['vendor/**'], ...over } });
export const PROJECT = {
  [CONFIG]: configOf({}),
  'declared.yaml': configOf({ extractors: { data: { include: ['settings/*.json'] }, ts: { exclude: ['dist/**'] } } }),
  'data-declared.yaml': configOf({ extractors: { data: { include: ['settings/*.json'] } }, validation: { severity: { DATA_INCLUDE_GLOB_INERT: 'error', MAP_GLOB_INERT: 'error' } } }),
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
export const NOTES = { [README]: 'Set own-notes.\n', 'a.txt': 'one\n', 'b.txt': 'two\n' };

/** The project, planted for a whole suite, and one of its checks run over a few files. */
export function suiteProject(): { readonly dirs: ReturnType<typeof queryLaneDirs>; readonly path: (name: string) => string; readonly run: (check: string, files: Readonly<Record<string, string>>, config?: string) => Promise<CheckResult> } {
  const dirs = queryLaneDirs();
  let project = '';
  beforeAll(() => { project = dirs.plantTree(PROJECT); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(() => { dirs.removeAll(); });
  const path = (name: string): string => safePath.join(project, name);
  return { dirs, path, run: (check, files, config = CONFIG) => runCheckOnFiles({ config: pathToFileURL(path(config)), check, files }) };
}
