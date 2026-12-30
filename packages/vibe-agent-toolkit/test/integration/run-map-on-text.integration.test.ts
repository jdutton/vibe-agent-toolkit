/**
 * `runMapOnText` as an adopter's test meets it: from a package linked to this one, by the name its config gives a map.
 *
 * Integration tier: it reads the build, starts parse threads and asks git what the repository holds.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, resolveFromImportMeta, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type * as Testing from '../../src/testing.js';
import { memberNames } from '../compile-modules.js';
import { README_MAPS } from '../readme-maps.js';

const PACKAGE = resolveFromImportMeta(import.meta.url, '../..');
const linking = symlinkCapability();

const MAP = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({
  input: { kinds: ['raw'] },
  tables: { words: { at: { type: 'integer' }, long: { type: 'boolean' }, word: { type: 'text', max: 40, nullable: true } }, none: { at: { type: 'integer' } } },
  parameters: { limit: { type: 'integer' } },
  map: ({ text, parameters }) => {
    console.log('mapping', text.length);
    if (text.startsWith('throw')) throw new Error('no ' + text);
    return { none: [], words: text.split(' ').map((word, at) => ({ word: word === '-' ? null : word, long: word.length > parameters.limit, at })) };
  },
});
`;
/** Each port, by its value and by where it is written. */
const PORTS = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({
  input: { kinds: ['json', 'yaml'] },
  tables: { ports: { port: { type: 'integer' }, line: { type: 'integer' }, column: { type: 'integer' } } },
  map: ({ tree, nodeAt, positionAt }) => ({
    ports: tree.documents.flatMap(({ value }) => (value as { ports: number[] }).ports.map((port, at) => ({ port, ...positionAt(nodeAt(tree.documents[0]!, 'ports', at)!.start) }))),
  }),
});
`;
const COMPOSE = `x-shared: &shared
  ports: &web ["80:80", 443]
services:
  site:
    ports:
      - "8080:80"
      - 9000
      - target: 5432
  same: { ports: *web }
  other: *shared
  none: { image: none }
`;
/** What each of the README's maps is asked, in its order, and what it answers. */
const README_CASES = [
  { kind: 'raw', parameters: { limit: 4 }, text: 'four\nfives\n', tables: { long_lines: [{ line: 2, length: 5 }] } },
  { kind: 'yaml', parameters: {}, text: COMPOSE, tables: { ports: [{ line: 6, port: '8080:80' }, { line: 7, port: '9000' }, ...[1, 2].flatMap(() => [{ line: 2, port: '80:80' }, { line: 2, port: '443' }])] } },
  { kind: 'ts', parameters: {}, text: "const { env } = process;\nexport const home = process.env.HOME ?? process.env['HOME'];\n", tables: { reads: [{ line: 2, name: 'HOME' }] } },
];
const FILES = {
  '.gitignore': 'node_modules\n',
  'vat.yaml': `resources:
  maps:
    raw_words: { module: ./tools/words.ts, include: ['nowhere/**'], parameters: { limit: 3 } }
    raw_broken: { module: ./tools/broken.ts, include: ['**'] }
    port_lines: { module: ./tools/ports.ts, include: ['**/*.yaml'] }
    yaml_or_raw: { module: ./tools/kinds.ts, include: ['**/*.yaml'] }
    ts_names: { module: ./tools/names.ts, include: ['**/*.ts'] }
    raw_stops: { module: ./tools/stops.ts, include: ['**'] }
`,
  'search.yaml': `resources:
  maps:
    repo_text: { module: vat:text-search, include: ['**'], parameters: { patterns: { home_path: { match: '/home/[a-z]' } } } }
  checks:
    no-home-paths: { description: d, sql: 'SELECT path, line AS finding_line FROM repo_text__home_path' }
`,
  'gone.yaml': 'resources: { maps: { raw_words: { module: ./tools/gone.ts, include: ["**"] } } }\n',
  'misspelled.yaml': 'resources: { maps: { raw_words: { modul: ./tools/words.ts, include: ["**"] } } }\n',
  'readme.yaml': JSON.stringify({ resources: { maps: Object.fromEntries(README_CASES.map(({ parameters }, at) => [`readme_${String(at)}`, { module: `./tools/readme-${String(at)}.ts`, include: ['**'], parameters }])) } }),
  ...Object.fromEntries(README_MAPS.map((code, at) => [`tools/readme-${String(at)}.ts`, code])),
  'tools/words.ts': MAP,
  'tools/ports.ts': PORTS,
  'tools/kinds.ts': `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['yaml', 'raw'] }, tables: { given: { kind: { type: 'text', oneOf: ['yaml', 'raw'] } } }, map: ({ kind }) => ({ given: [{ kind }] }) });\n`,
  'tools/names.ts': `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['ts'] }, tables: { names: { name: { type: 'text', max: 60 } } }, map: ({ ts }) => ({ names: Object.keys(ts).filter((name) => ts[name] !== undefined).map((name) => ({ name })) }) });\n`,
  'tools/broken.ts': 'export default = ;\n',
  'tools/stops.ts': "console.log('loading'); throw new Error('no');\n",
};

let adopter = '';
let testing: typeof Testing;

beforeAll(async () => {
  adopter = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-testing-'));
  for (const name of ['node_modules', 'tools']) mkdirSyncReal(safePath.join(adopter, name));
  for (const [name, text] of Object.entries(FILES)) writeFileSync(safePath.join(adopter, name), text);
  spawnSync(gitExecutable(), ['init', '-q', adopter], { stdio: 'ignore' });
  if (linking === null) return;
  createSymlink(linking, PACKAGE, safePath.join(adopter, 'node_modules/vibe-agent-toolkit'), 'junction');
  const require = createRequire(safePath.join(adopter, 'package.json'));
  testing = await import(pathToFileURL(require.resolve('vibe-agent-toolkit/testing')).href) as typeof Testing;
});

afterAll(() => {
  rmSync(adopter, { recursive: true, force: true });
});

const run = (text: string, map = 'raw_words', config = 'vat.yaml', kind = 'raw'): ReturnType<typeof Testing.runMapOnText> =>
  testing.runMapOnText({ config: pathToFileURL(safePath.join(adopter, config)), map, kind: kind as 'raw', text });

describe.skipIf(linking === null)('runMapOnText', () => {
  it('gives the rows a run would store, with the parameters of config, and what the module printed', async () => {
    const result = await run('a long -');

    expect(result).toStrictEqual({
      outcome: 'rows',
      printed: ['mapping 8'],
      tables: { words: [{ at: 0, long: 0, word: 'a' }, { at: 1, long: 1, word: 'long' }, { at: 2, long: 0, word: null }], none: [] },
    });
    // The declared order, not the module's.
    expect(result.outcome === 'rows' && Object.keys(result.tables['words']?.[0] ?? {})).toStrictEqual(['at', 'long', 'word']);
  });

  it('gives what the module\'s own error said, and what it printed before it', async () => {
    expect(await run('throw it')).toStrictEqual({ outcome: 'failed', code: 'MAP_FAILED', message: 'tools/words.ts:8: It threw an error: Error: no throw it', printed: ['mapping 8'] });
  });

  it('gives what a module printed as it loaded, before it stopped', async () => {
    expect(await run('a', 'raw_stops')).toStrictEqual({ outcome: 'failed', code: 'CONFIG_INVALID', message: 'The map `raw_stops` cannot be used. tools/stops.ts:1: It threw an error: Error: no', printed: ['loading'] });
  });

  it('runs VAT\'s own search too', async () => {
    expect(await run('a\n/home/b', 'repo_text', 'search.yaml')).toStrictEqual({ outcome: 'rows', tables: { home_path: [{ line: 2, column: 1 }] }, printed: [] });
  });

  it('removes a byte-order mark, as a run does', async () => {
    expect(await run('\uFEFFlong')).toMatchObject({ tables: { words: [{ word: 'long' }] }, printed: ['mapping 4'] });
  });

  it('gives a map of data the file as the kind the test names, and fails for a text that does not parse', async () => {
    const ports = (text: string, kind: string): ReturnType<typeof run> => run(text, 'port_lines', 'vat.yaml', kind);
    const rows = { outcome: 'rows', tables: { ports: [{ port: 80, line: 1, column: 9 }, { port: 443, line: 1, column: 13 }] }, printed: [] };
    expect(await ports('ports: [80, 443]\n', 'yaml')).toStrictEqual(rows);
    expect(await ports('{"ports":[80, 443]}', 'json')).toMatchObject({ outcome: 'rows', tables: { ports: [{ port: 80, column: 11 }, { port: 443, column: 15 }] } });
    expect(await ports('ports: [80\n', 'json')).toMatchObject({ outcome: 'failed', code: 'DATA_PARSE_ERROR', printed: [] });
  });

  it('gives a map of a script exactly the functions the types name', async () => {
    // A file long enough for a map to answer with that much text.
    const result = await run(`/*${' '.repeat(20_000)}*/`, 'ts_names', 'vat.yaml', 'ts');
    expect(result.outcome === 'rows' ? new Set(result.tables['names']?.map(({ name }) => name)) : result).toStrictEqual(new Set(memberNames('TsApi')));
  });

  it('fails for a script that does not parse, at the place that stops it', async () => {
    expect(await run('let a;\nlet b = = 1;', 'ts_names', 'vat.yaml', 'ts')).toStrictEqual({ outcome: 'failed', code: 'TS_PARSE_ERROR', message: 'TS1109 at line 2, column 9', printed: [] });
  });

  it('answers for each map the README shows as the README says', async () => {
    expect(README_MAPS).toHaveLength(README_CASES.length);
    for (const [at, { kind, text, tables }] of README_CASES.entries()) {
      expect(await run(text, `readme_${String(at)}`, 'readme.yaml', kind)).toStrictEqual({ outcome: 'rows', tables, printed: [] });
    }
  });

  it('gives a map that lists `raw` a text that holds a NUL as that, whatever kind the test names', async () => {
    const kinds = async (text: string): Promise<unknown> => (await run(text, 'yaml_or_raw', 'vat.yaml', 'yaml') as { tables?: unknown }).tables;
    expect([await kinds('a: 1'), await kinds('a: \0')]).toStrictEqual([{ given: [{ kind: 'yaml' }] }, { given: [{ kind: 'raw' }] }]);
    expect(await run('a: \0', 'port_lines', 'vat.yaml', 'yaml')).toMatchObject({ outcome: 'failed', code: 'BLOB_NOT_TEXT' });
  });

  it('fails for a kind the map does not list', async () => {
    expect(await run('a', 'raw_words', 'vat.yaml', 'data')).toMatchObject({ outcome: 'failed', code: 'CONFIG_INVALID', message: 'The map `raw_words` takes no file as `data`: it reads raw.' });
  });

  it.each([
    ['raw_broken', 'vat.yaml', 'tools/broken.ts:1'],
    ['raw_other', 'vat.yaml', 'resources.maps has no `raw_other`'],
    ['raw_words', 'misspelled.yaml', 'modul'],
    ['raw_words', 'gone.yaml', 'resources.maps.raw_words.module names no file: ./tools/gone.ts'],
  ])('fails when a run could not use the map: %s in %s', async (map, config, words) => {
    expect(await run('a', map, config)).toMatchObject({ outcome: 'failed', code: 'CONFIG_INVALID', message: expect.stringContaining(words) as unknown, printed: [] });
  });
});

describe.skipIf(linking === null)('runCheckOnFiles', () => {
  it('gives the check over the files, by the name a package that links this one imports', async () => {
    const files = { 'docs/a.md': '/home/someone\n' };
    expect(await testing.runCheckOnFiles({ config: pathToFileURL(safePath.join(adopter, 'search.yaml')), check: 'no-home-paths', files }))
      .toStrictEqual({ outcome: 'failed', rows: [{ path: 'docs/a.md', finding_line: 1 }], findings: [], examined: 1, printed: [] });
  });
});
