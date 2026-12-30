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
const FILES = {
  '.gitignore': 'node_modules\n',
  'vat.yaml': `resources:
  maps:
    raw_words: { module: ./tools/words.ts, include: ['nowhere/**'], parameters: { limit: 3 } }
    raw_broken: { module: ./tools/broken.ts, include: ['**'] }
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
  'tools/words.ts': MAP,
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
