/**
 * `vibe-agent-toolkit/testing` as an adopter's test meets it: from a package linked to this one, by the names its config gives.
 * What a run refuses, word by word, is in `packages/resources/test/map-loading.test.ts` and `reduce-rows.test.ts`, which start nothing.
 *
 * Integration tier: it reads the build, starts parse threads and asks git what the repository holds.
 */

import { readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import type * as Testing from '../../src/testing.js';
import { memberNames } from '../compile-modules.js';
import { CAN_LINK, linkedAdopter } from '../linked-adopter.js';
import { CHECKS_EXAMPLE, CODES, EXAMPLE_PARTS, EXAMPLE_SERVICES, EXAMPLE_TESTS, README, README_EXAMPLE, README_MAPS, SKILL_EXAMPLE, TS_IMPORTS, TYPE_CHECK, WITHOUT_ASSETS } from '../readme-maps.js';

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
  { kind: 'js', parameters: {}, text: "var fetch = require('node-fetch');\nvar WebSocket = require('ws'), WebSocket = globalThis.WebSocket;\nfetch('/a');\nnew WebSocket('/b');\n", tables: { globals: [{ line: 4, name: 'WebSocket' }] } },
  { kind: 'markdown', parameters: {}, text: '# A\n\n- in a list:\n\n  ```yaml title="b.yml"\n  a: [1\n  ```\n\n```json\n{}\n```\n\n```yml\n```\n\n```sh\nls [\n```\n\n```JSON\n{\n```\n\n```json{1,3}\n{\n```\n\n```json-lines\n{}\n{}\n```\n', tables: { broken: [{ line: 6, language: 'yaml' }, { line: 21, language: 'json' }, { line: 25, language: 'json' }] } },
];
const FILES = {
  'vat.yaml': `resources:
  maps:
    raw_words: { module: ./tools/words.ts, include: ['nowhere/**'], parameters: { limit: 3 } }
    raw_broken: { module: ./tools/broken.ts, include: ['**'] }
    port_lines: { module: ./tools/ports.ts, include: ['**/*.yaml'] }
    ts_names: { module: ./tools/names.ts, include: ['**/*.ts'] }
    raw_stops: { module: ./tools/stops.ts, include: ['**'] }
`,
  'search.yaml': `resources:
  maps:
    repo_text: { module: vat:text-search, include: ['**'], parameters: { patterns: { home_path: { match: '/home/[a-z]' } } } }
`,
  // The README's rule, and after its rows those it gives with the condition the README adds to it.
  'imports.yaml': (TS_IMPORTS.readme[0] ?? '').replace('      examined:', `        UNION ALL
        SELECT path, line, specifier, target, 'conditioned ' || f.kind
        FROM site_imports__found f JOIN ts_imports USING (root, path, ordinal)
        ${WITHOUT_ASSETS}
      examined:`),
  'tools/site-imports.reduce.ts': README_EXAMPLE['tools/site-imports.reduce.ts'] ?? '',
  'reexports.yaml': JSON.stringify({ resources: { checks: {
    // The README's query, and after it the names a file imports and exports again, which that query leaves out.
    reexports: { description: 'd', sql: `SELECT * FROM (${TS_IMPORTS.readme[1] ?? ''}) UNION ALL
      SELECT path, NULL, local, 'imported' FROM ts__exports JOIN ts__import_names USING (blob, variant, local) JOIN ts__routes USING (blob, variant)` },
  } } }),
  'packages.yaml': JSON.stringify({ resources: {
    maps: { long_lines_raw: { module: './tools/words.ts', include: ['packages/a/**'], parameters: { limit: 3 } } },
    checks: { missed: { description: 'd', sql: TS_IMPORTS.readme[2] } },
  } }),
  'gone.yaml': 'resources: { maps: { raw_words: { module: ./tools/gone.ts, include: ["**"] } } }\n',
  'misspelled.yaml': 'resources: { maps: { raw_words: { modul: ./tools/words.ts, include: ["**"] } } }\n',
  'readme.yaml': JSON.stringify({ resources: { maps: Object.fromEntries(README_CASES.map(({ parameters }, at) => [`readme_${String(at)}`, { module: `./tools/readme-${String(at)}.ts`, include: ['**'], parameters }])) } }),
  ...Object.fromEntries(README_MAPS.map((code, at) => [`tools/readme-${String(at)}.ts`, code])),
  'tools/words.ts': MAP,
  'tools/ports.ts': PORTS,
  'tools/names.ts': `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['ts'] }, tables: { names: { name: { type: 'text', max: 60 } } }, map: ({ ts }) => ({ names: Object.keys(ts).filter((name) => ts[name] !== undefined).map((name) => ({ name })) }) });\n`,
  'tools/broken.ts': 'export default = ;\n',
  'tools/stops.ts': "console.log('loading'); throw new Error('no');\n",
};

/** Words of one length, and how many there are: `long` is 0 or 1 in a test's rows, and true or false in the module. */
const COUNTS = `import { defineReduce } from 'vibe-agent-toolkit/authoring';
export default defineReduce({
  input: { rows: { words: { word: { type: 'text' }, long: { type: 'boolean' } }, marks: { mark: { type: 'text', nullable: true } } } },
  tables: { counts: { n: { type: 'integer' }, loud: { type: 'boolean' } }, seen: { word: { type: 'text', max: 40 } } },
  parameters: { most: { type: 'integer' } },
  reduce: ({ rows, parameters }) => {
    console.log('reducing', rows.words.length);
    if (rows.words.length > parameters.most) throw new Error('no ' + rows.words[0].word);
    return { seen: rows.words.map(({ word }) => ({ word })), counts: [{ loud: rows.marks.some(({ mark }) => mark === '!'), n: rows.words.filter(({ long }) => long === true).length }] };
  },
});
`;
const REDUCES = {
  'reduces.yaml': `resources:
  reduces:
    word_counts:
      module: ./tools/counts.ts
      rows: { words: SELECT word FROM nowhere, marks: SELECT mark FROM nowhere }
      parameters: { most: 2 }
    word_stops: { module: ./tools/stops.ts, rows: { words: SELECT 1 } }
`,
  'gone-reduce.yaml': 'resources: { reduces: { word_counts: { module: ./tools/gone.ts, rows: { words: SELECT 1 } } } }\n',
  'tools/counts.ts': COUNTS,
};

/** Every module the README shows, one that imports another, and one that no erasing makes JavaScript. */
const TYPED = {
  'typed/tsconfig.json': TYPE_CHECK,
  ...Object.fromEntries(README_MAPS.map((code, at) => [`typed/readme-${String(at)}.ts`, code])),
  ...Object.fromEntries(Object.entries(README_EXAMPLE).filter(([path]) => /\.(?:map|reduce)\.ts$/.test(path)).map(([path, code]) => [`typed/${path}`, code])),
  'typed/env-reads.map.ts': CHECKS_EXAMPLE['tools/env-reads.map.ts'] ?? '',
  'typed/shared.ts': 'export const LIMIT = 80;\n',
  'typed/importer.ts': "import { LIMIT } from './shared.ts';\nexport const twice = LIMIT * 2;\n",
  'typed/property.ts': 'export class Seen {\n  constructor(readonly name: string) {}\n}\n',
};

const EXAMPLE = Object.fromEntries(Object.entries(README_EXAMPLE).map(([path, text]) => [`example/${path}`, text]));
const CHECKS = Object.fromEntries(Object.entries(CHECKS_EXAMPLE).map(([path, text]) => [`checks/${path}`, text]));
const adopter = linkedAdopter({ ...FILES, ...REDUCES, ...EXAMPLE, ...CHECKS, ...TYPED });

const run = (text: string, map = 'raw_words', config = 'vat.yaml', kind = 'raw'): ReturnType<typeof Testing.runMapOnText> =>
  adopter().testing.runMapOnText({ config: adopter().urlOf(config), map, kind: kind as 'raw', text });

describe.skipIf(!CAN_LINK)('runMapOnText', () => {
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

  it.each([
    ['raw_broken', 'vat.yaml', 'tools/broken.ts:1'],
    ['raw_other', 'vat.yaml', 'resources.maps has no `raw_other`'],
    ['raw_words', 'misspelled.yaml', 'modul'],
    ['raw_words', 'gone.yaml', 'resources.maps.raw_words.module names no file: ./tools/gone.ts'],
  ])('fails when a run could not use the map: %s in %s', async (map, config, words) => {
    expect(await run('a', map, config)).toMatchObject({ outcome: 'failed', code: 'CONFIG_INVALID', message: expect.stringContaining(words) as unknown, printed: [] });
  });
});

describe.skipIf(!CAN_LINK)('runReduceOnRows', () => {
  const WORDS = { words: [{ word: 'b', long: 1 }, { word: 'a', long: 0 }], marks: [{ mark: null }, { mark: '!' }] };
  const reduce = (rows: Testing.SqlRows, name = 'word_counts', config = 'reduces.yaml'): ReturnType<typeof Testing.runReduceOnRows> =>
    adopter().testing.runReduceOnRows({ config: adopter().urlOf(config), reduce: name, rows });

  it('gives the rows of its tables, from rows in any order, with the parameters of config, and what the module printed', async () => {
    // The module gets each list sorted, a run's order. Its statements name relations that are not there, and are not run.
    expect(await reduce(WORDS)).toStrictEqual({ outcome: 'rows', tables: { counts: [{ n: 1, loud: 1 }], seen: [{ word: 'a' }, { word: 'b' }] }, printed: ['reducing 2'] });
  });

  it('gives what the module\'s own error said, and what it printed before it', async () => {
    expect(await reduce({ ...WORDS, words: [...WORDS.words, { word: 'c', long: 0 }] })).toStrictEqual({
      outcome: 'failed', code: 'INPUT_UNREADABLE', message: 'REDUCE_FAILED: tools/counts.ts:8: It threw an error: Error: no a', printed: ['reducing 3'],
    });
  });

  it('fails for a row a run could not give it', async () => {
    expect(await reduce({ words: [{ word: 'a' }], marks: [] })).toStrictEqual({ outcome: 'failed', code: 'INPUT_UNREADABLE', message: 'REDUCE_FAILED: `words[0]` has no column `long`', printed: [] });
  });

  it.each([
    ['word_stops', 'reduces.yaml', 'tools/stops.ts:1: It threw an error: Error: no', ['loading']],
    ['toString', 'reduces.yaml', 'resources.reduces has no `toString`', []],
    ['raw_words', 'vat.yaml', 'resources.reduces has no `raw_words`', []],
    ['word_counts', 'gone-reduce.yaml', 'resources.reduces.word_counts.module names no file: ./tools/gone.ts', []],
    ['raw_words', 'misspelled.yaml', 'modul', []],
  ])('fails when a run could not use the reduce: %s in %s', async (name, config, words, printed) => {
    expect(await reduce(WORDS, name, config)).toStrictEqual({ outcome: 'failed', code: 'CONFIG_INVALID', message: expect.stringContaining(words) as unknown, printed });
  });

  it('leaves nothing of what it was given in a cache of VAT\'s, as a map on a text does not', async () => {
    // This file's own, which the setup of every test makes empty.
    const cache = process.env[VAT_CACHE_DIR_ENV] ?? '';
    expect([(await run('a long -')).outcome, (await reduce(WORDS)).outcome]).toEqual(['rows', 'rows']);
    expect(readdirSync(cache)).toEqual([]);
  });
});

describe.skipIf(!CAN_LINK)('the worked example of the skill for checks', () => {
  it('passes the test the skill writes for it', async () => {
    expect(Object.keys(CHECKS_EXAMPLE)).toEqual(['tools/env-reads.map.ts', 'vibe-agent-toolkit.config.yaml', 'test/env-reads.test.mjs']);
    await expect(import(adopter().urlOf('checks/test/env-reads.test.mjs').href)).resolves.toBeDefined();
  });
});

describe.skipIf(!CAN_LINK)('the worked example of the README', () => {
  it('passes the test the README writes for it', async () => {
    const [test = ''] = EXAMPLE_TESTS;
    await expect(import(adopter().urlOf(`example/${test}`).href)).resolves.toBeDefined();
  });

  it('gives the findings the README says its two files have', async () => {
    const files = Object.fromEntries(EXAMPLE_SERVICES.map((path) => [path, README_EXAMPLE[path] ?? '']));
    const result = await adopter().testing.runCheckOnFiles({ config: adopter().urlOf('example/vibe-agent-toolkit.config.yaml'), check: 'no-service-loops', files });
    const rows = [{ path: 'services/a.yaml', finding_line: 3, loop: 'a > b > a' }, { path: 'services/b.yaml', finding_line: 4, loop: 'b > a > b' }];
    expect(result).toStrictEqual({ outcome: 'failed', rows, findings: [], examined: 2, printed: [] });
    expect(README).toContain('now reports `services/a.yaml` line 3,');
    expect(README).toContain('`services/b.yaml` line 4.');
  });

  it('compiles with every module it shows by its own `tsconfig.json`, which refuses the TypeScript a run refuses', () => {
    const config = fileURLToPath(adopter().urlOf('typed/tsconfig.json'));
    const { options, fileNames, errors } = ts.parseJsonConfigFileContent(ts.readConfigFile(config, (path) => ts.sys.readFile(path)).config, ts.sys, dirname(config));
    const refused = ts.getPreEmitDiagnostics(ts.createProgram(fileNames, options)).map(({ file, messageText }) => [basename(file?.fileName ?? ''), ts.flattenDiagnosticMessageText(messageText, ' ')]);
    expect([errors, fileNames.length]).toEqual([[], README_MAPS.length + 7]);
    expect(refused).toEqual([['property.ts', expect.stringContaining('erasableSyntaxOnly')]]);
  });

  it('finds each re-export, by the query that joins a file\'s rows to its path, once for each file with that text', async () => {
    const [text, other] = ["import a from './a.js';\nexport { b, c as d } from './b.js';\nexport * from './c.js';\nexport { a };\n", "export * as e from 'e';\n"];
    const { rows } = await adopter().testing.runCheckOnFiles({ config: adopter().urlOf('reexports.yaml'), check: 'reexports', files: { 'one.ts': text, 'two.ts': text, 'three.mjs': other } });
    const found = (path: string): unknown[] => [['b', './b.js', 2], ['d', './b.js', 2], [null, './c.js', 3]].map(([name, specifier, line]) => ({ path, finding_line: line, name, specifier }));
    const passedOn = ['one.ts', 'two.ts'].map((path) => ({ path, finding_line: null, name: 'a', specifier: 'imported' }));
    expect(rows).toStrictEqual([...found('one.ts'), { path: 'three.mjs', finding_line: 1, name: 'e', specifier: 'e' }, ...found('two.ts'), ...passedOn]);
    expect(TS_IMPORTS.skill).toStrictEqual(TS_IMPORTS.readme);
  });

  it('reports what `site/` reaches of `server/`, by the rule on imports it shows, and each import it cannot follow', async () => {
    const compiler = { compilerOptions: { module: 'nodenext', noEmit: true, paths: { '#b': ['./shared/b.ts'] } }, include: ['site'], exclude: ['site/page.ts'] };
    const member = (name: string): string => JSON.stringify({ name, exports: './dist/index.js' });
    const files = {
      'package.json': JSON.stringify({ name: 'made-up', workspaces: ['packages/*'], dependencies: { 'made-bundled': '*' }, scripts: { build: 'tsc -p .', check: 'tsc -p tsconfig.check.json' } }),
      'tsconfig.json': JSON.stringify(compiler), 'tsconfig.check.json': JSON.stringify(compiler),
      'packages/undeclared/package.json': member('made-undeclared'), 'packages/bundled/package.json': member('made-bundled'), 'packages/bundled/src/index.ts': 'export {};\n',
      'site/a.ts': "import 'node:fs';\nimport 'left-pad';\nimport 'made-undeclared';\nimport 'made-bundled';\nimport '#b';\nimport './a.css';\n",
      'site/page.ts': "import 'node:fs';\nimport '../server/db.js';\nawait import(String(Date.now()));\n",
      'shared/b.ts': "import '../site/a.js';\nimport '../server/db.js';\n", 'shared/unused.ts': "import '../server/db.js';\n", 'server/db.ts': 'export {};\n',
      'site/a.css': '',
    };
    const { rows, findings, printed, examined } = await adopter().testing.runCheckOnFiles({ config: adopter().urlOf('imports.yaml'), check: 'site-without-server', files });
    expect([findings, printed, examined]).toEqual([[], [], 9]);
    const unresolved = [
      ['shared/b.ts', 2, '../server/db.js', 'server/db.ts', 'file'],
      ['site/a.ts', 4, 'made-bundled', null, 'unresolved'],
      ['site/a.ts', 3, 'made-undeclared', null, 'memberUndeclared'],
      ['site/page.ts', 2, '../server/db.js', null, 'unanswered'],
      // It names no file as it is written, and the condition below must not drop it.
      ['site/page.ts', 3, null, null, 'unanswered'],
    ];
    const conditioned = unresolved.map(([path, line, specifier, target, kind]) => [path, line, specifier, target, `conditioned ${String(kind)}`]);
    expect(new Set(rows.map(({ path, finding_line: line, specifier, target, kind }) => [path, line, specifier, target, kind])))
      .toEqual(new Set([...unresolved, ['site/a.ts', 6, './a.css', null, 'unresolved'], ...conditioned]));
  });

  it('finds a new package that no other depends on and an `include` leaves out, by the relation it names', async () => {
    const { rows } = await adopter().testing.runCheckOnFiles({ config: adopter().urlOf('packages.yaml'), check: 'missed', files: {
      'package.json': '{ "name": "made-up", "workspaces": ["packages/*"] }', 'packages/a/package.json': '{ "name": "made-a" }', 'packages/new/package.json': '{ "name": "made-new" }',
    } });
    expect(rows).toStrictEqual([{ path: 'packages/new/package.json' }]);
  });

  it('is the example of the skill too, with the same table of what each code asks', () => {
    expect(new Set(Object.keys(EXAMPLE_PARTS))).toEqual(new Set(['tools/site-imports.reduce.ts', 'tools/service-needs.map.ts', 'tools/service-loops.reduce.ts', 'vibe-agent-toolkit.config.yaml', 'test/service-loops.test.mjs']));
    expect(SKILL_EXAMPLE).toMatchObject(EXAMPLE_PARTS);
    expect(CODES.readme.length).toBeGreaterThan(3);
    expect(CODES.skill).toStrictEqual(CODES.readme);
  });
});
