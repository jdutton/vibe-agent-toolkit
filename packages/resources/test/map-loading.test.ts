/**
 * How a run reaches the maps and reduces its config names, and what the helpers for an adopter's own tests answer, over
 * modules held in memory. Whether a `module` is a file is asked of the disk, about this file and one that is not there.
 */

import { pathToFileURL } from 'node:url';

import { safePath, VatError } from '@vibe-agent-toolkit/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CONFIG_LOAD_CODE } from '../src/config-issues.js';
import type { ModuleFiles } from '../src/modules/files.js';
import type { absentModule as AbsentModule, LoadingOne } from '../src/projection/map-loading.js';
import { loadMaps, reduceLoader, unwatched } from '../src/projection/map-loading.js';
import { runMapOnText } from '../src/projection/run-map-on-text.js';
import { runReduceOnRows } from '../src/projection/run-reduce-on-rows.js';
import type { MapConfig, ReduceConfig } from '../src/schemas/project-config.js';

import { answering, dataAnswering, filesOf, jobsHere } from './helpers/map-modules.js';
import { reducing } from './helpers/reduce-modules.js';

const TOP = safePath.resolve('/repository');
const CONFIG_DIR = safePath.join(TOP, 'project');
const ROWS = "{ input: { rows: { needs: { path: { type: 'text' } } } }, tables: { seen: { n: { type: 'integer' }, any: { type: 'boolean' } } } }";
const FILES: ModuleFiles = filesOf({
  'tools/size.ts': answering('return text.length;'),
  'tools/prints.ts': answering('console.log("read", text); return text;'),
  'tools/throws.ts': answering('throw new Error("no " + text);'),
  'tools/broken.ts': answering('return 1;', 'console.log("loading"); throw new Error("at the top");'),
  'tools/json.ts': dataAnswering('String(file.tree.documents[0].value.a)', ['json']),
  'tools/json-or-raw.ts': dataAnswering('file.kind', ['json', 'raw']),
  'tools/count.ts': reducing('console.log("counted"); return { seen: [{ n: rows.needs.length, any: rows.needs.length > 0 }] };', ROWS),
  'tools/fails.ts': reducing('throw new Error("no rows");', ROWS),
});

const config = vi.hoisted(() => ({ read: (): unknown => ({}), absent: undefined as string | undefined }));
vi.mock('../src/config-parser.js', () => ({ parseConfigFile: () => Promise.resolve().then(() => config.read()) }));
vi.mock('../src/parse-dispatcher.js', () => ({ withParseDispatcher: (work: (dispatcher: object) => unknown) => work({ moduleJob: jobsHere() }) }));
vi.mock('../src/projection/map-loading.js', async (original) => ({
  ...await original<object>(),
  absentModule: () => config.absent,
  filesOfModules: () => () => ({ top: TOP, files: FILES }),
}));

const mapOf = (module: string, more: Partial<MapConfig> = {}): MapConfig => ({ module, include: ['**'], ...more });
const SEARCH = mapOf('vat:text-search', { parameters: { patterns: { any_word: { match: 'x+' } } } });

describe('the maps a run reaches', () => {
  const around = (): { top: string; files: ModuleFiles } => ({ top: TOP, files: FILES });
  const load = (maps: Record<string, MapConfig>, over: Partial<Parameters<typeof loadMaps>[0]> = {}): ReturnType<typeof loadMaps> =>
    loadMaps({ names: Object.keys(maps), maps, configDir: CONFIG_DIR, around, runJob: jobsHere(), store: undefined, loading: unwatched, ...over });

  it('are loaded from modules found from the folder of the config', async () => {
    const { loaded, refused } = await load({ sizes: mapOf('../tools/size.ts'), values: mapOf('../tools/json.ts') });
    expect(loaded.map(({ name, map }) => [name, Object.keys(map.kinds)])).toStrictEqual([['sizes', ['raw']], ['values', ['json']]]);
    expect(refused.size).toBe(0);
    await expect(loaded[0]?.load()).resolves.toMatchObject({ ok: true, map: loaded[0]?.map });
  });

  it('are told apart by their code and by their tables, and alike when only their names differ', async () => {
    const { loaded: [first, same, other, search] } = await load({ sizes: mapOf('../tools/size.ts'), again: mapOf('../tools/size.ts'), prints: mapOf('../tools/prints.ts'), words: SEARCH });
    expect(same?.digests).toStrictEqual(first?.digests);
    expect(other?.digests.codeDigest).not.toBe(first?.digests.codeDigest);
    expect(other?.digests.tablesDigest).toBe(first?.digests.tablesDigest);
    expect(search?.digests.tablesDigest).not.toBe(first?.digests.tablesDigest);
  });

  it('are refused one by one, each with the words and the prints of its own module', async () => {
    const { loaded, refused } = await load({ broken: mapOf('../tools/broken.ts'), sizes: mapOf('../tools/size.ts'), none: mapOf('none.ts') });
    expect(loaded.map(({ name }) => name)).toStrictEqual(['sizes']);
    expect(refused.get('broken')).toStrictEqual({ code: 'CONFIG_INVALID', message: expect.stringMatching(/^The map `broken` cannot be used\. .*: Error: at the top$/u) as string, printed: ['loading'] });
    expect(refused.get('none')?.message).toContain('The map `none` cannot be used.');
  });

  it('are none for a name that config has not', async () => {
    await expect(load({}, { names: ['sizes'] })).resolves.toStrictEqual({ loaded: [], refused: new Map() });
  });

  it('may be searches, for which git is asked nothing', async () => {
    const { loaded } = await load({ words: SEARCH }, { around: () => { throw new Error('git was asked'); } });
    expect(loaded.map(({ name }) => name)).toStrictEqual(['words']);
  });

  it('are watched as each loads', async () => {
    const seen: string[] = [];
    const loading: LoadingOne = async (name, work) => {
      seen.push(`${name} starts`);
      const answer = await work();
      seen.push(`${name} ${answer.ok ? 'loaded' : 'refused'}`);
      return answer;
    };
    await load({ broken: mapOf('../tools/broken.ts'), sizes: mapOf('../tools/size.ts') }, { loading });
    expect(seen).toStrictEqual(['broken starts', 'broken refused', 'sizes starts', 'sizes loaded']);
  });
});

describe('a reduce a run reaches', () => {
  const load = (name: string, reduce: Partial<ReduceConfig>): ReturnType<ReturnType<typeof reduceLoader>> =>
    reduceLoader({ reduces: { [name]: { module: '../tools/count.ts', rows: { needs: 'SELECT 1' }, ...reduce } }, configDir: CONFIG_DIR, around: () => ({ top: TOP, files: FILES }), runJob: jobsHere() })('sums');

  it('has the statements that config gives its lists', async () => {
    await expect(load('sums', {})).resolves.toMatchObject({ ok: true, reached: { name: 'sums', statements: { needs: 'SELECT 1' }, reduce: { rows: { needs: {} } } } });
  });

  it.each<readonly [string, Partial<ReduceConfig>, string]>([
    ['a list with no statement', { rows: {} }, 'resources.reduces.sums.rows has no statement for `needs`, which its module asks for'],
    ['a list nobody asks for', { rows: { needs: 'SELECT 1', more: 'SELECT 2' } }, 'resources.reduces.sums.rows gives `more`, which its module does not ask for: it asks for `needs`'],
  ])('is refused over %s', async (_what, change, problem) => {
    await expect(load('sums', change)).resolves.toStrictEqual({ ok: false, refusal: { code: 'CONFIG_INVALID', message: `The reduce \`sums\` cannot be used. ${problem}`, printed: [] } });
  });

  it('is refused over its module', async () => {
    await expect(load('sums', { module: 'none.ts' })).resolves.toMatchObject({ ok: false, refusal: { message: expect.stringContaining('The reduce `sums` cannot be used.') as string } });
  });

  it('is never asked for by a name config has not', async () => {
    await expect(load('others', {})).rejects.toThrow('No reduce is named sums');
  });
});

describe('a config whose `module` is no file', () => {
  it('is refused by the first place that names none, a search apart', async () => {
    const { absentModule } = await vi.importActual<{ absentModule: typeof AbsentModule }>('../src/projection/map-loading.js');
    const here = import.meta.dirname;
    const there = { module: './map-loading.test.ts', rows: {} };
    expect(absentModule({}, here)).toBeUndefined();
    expect(absentModule({ maps: { words: SEARCH, sizes: mapOf(there.module) }, reduces: { sums: there } }, here)).toBeUndefined();
    expect(absentModule({ maps: { sizes: mapOf(there.module) }, reduces: { sums: { ...there, module: './none.ts' } } }, here)).toBe('resources.reduces.sums.module names no file: ./none.ts');
  });
});

describe("one module run for an adopter's own test", () => {
  const url = pathToFileURL(safePath.join(CONFIG_DIR, 'vat.yaml'));
  const failed = (message: string, printed: string[] = [], code = 'CONFIG_INVALID'): object => ({ outcome: 'failed', code, message, printed });
  beforeEach(() => {
    config.absent = undefined;
    config.read = () => ({ resources: {
      maps: Object.fromEntries(['size', 'prints', 'throws', 'broken', 'json', 'json-or-raw'].map((name) => [name, mapOf(`../tools/${name}.ts`)])),
      reduces: Object.fromEntries(['count', 'fails'].map((name) => [name, { module: `../tools/${name}.ts`, rows: { needs: 'never run' } }])),
    } });
  });

  describe('a map', () => {
    const run = (map: string, text: string, kind: 'raw' | 'json' = 'raw'): ReturnType<typeof runMapOnText> => runMapOnText({ config: url, map, kind, text });
    const answered = (value: string, printed: string[] = []): object => ({ outcome: 'rows', tables: { answers: [{ value }] }, printed });

    it('gives its rows and its prints', async () => {
      await expect(run('prints', 'a')).resolves.toStrictEqual(answered('a', ['read a']));
    });

    it('is given no byte-order mark, as in a run', async () => {
      await expect(run('size', '\uFEFFab')).resolves.toStrictEqual(answered('2'));
    });

    it('is given a data file that is no text as raw, if it reads that', async () => {
      await expect(run('json-or-raw', '{}', 'json')).resolves.toStrictEqual(answered('json'));
      await expect(run('json-or-raw', '{}\0', 'json')).resolves.toStrictEqual(answered('raw'));
      await expect(run('json', '{}\0', 'json')).resolves.toStrictEqual(failed('Its bytes are not text', [], 'BLOB_NOT_TEXT'));
    });

    it('that throws has failed with its own words', async () => {
      await expect(run('throws', 'b')).resolves.toMatchObject({ outcome: 'failed', message: expect.stringMatching(/: Error: no b$/u) as string });
    });

    it('that cannot be loaded has failed, with what it printed', async () => {
      await expect(run('broken', '')).resolves.toMatchObject({ outcome: 'failed', code: 'CONFIG_INVALID', printed: ['loading'] });
    });

    it('takes no kind of file but its own', async () => {
      await expect(run('size', '{}', 'json')).resolves.toStrictEqual(failed('The map `size` takes no file as `json`: it reads raw.'));
    });

    it.each(['gone', 'toString'])('that config does not name has failed: %s', async (name) => {
      await expect(run(name, '')).resolves.toMatchObject({ outcome: 'failed', message: expect.stringContaining(`resources.maps has no \`${name}\` in `) as string });
    });

    it('has failed as a run would over a config it cannot use, or a module that is no file', async () => {
      config.absent = 'resources.maps.size.module names no file: x';
      await expect(run('size', '')).resolves.toStrictEqual(failed(config.absent));
      config.read = () => { throw new VatError(CONFIG_LOAD_CODE, 'the config is not valid'); };
      await expect(run('size', '')).resolves.toStrictEqual(failed('the config is not valid'));
    });

    it('throws what is no fault of the config', async () => {
      config.read = () => { throw new Error('the disk is gone'); };
      await expect(run('size', '')).rejects.toThrow('the disk is gone');
    });
  });

  describe('a reduce', () => {
    const run = (reduce: string, rows: Parameters<typeof runReduceOnRows>[0]['rows']): ReturnType<typeof runReduceOnRows> => runReduceOnRows({ config: url, reduce, rows });

    it('gives its rows as a statement reads them, and its prints', async () => {
      await expect(run('count', { needs: [{ path: 'a' }, { path: 'b' }] })).resolves.toStrictEqual({ outcome: 'rows', tables: { seen: [{ n: 2, any: 1 }] }, printed: ['counted'] });
    });

    it.each<readonly [string, Parameters<typeof run>[1], string]>([
      ['a list is missing', {}, 'The reduce `count` asks for the rows `needs`, and the test gives none.'],
      ['a list is one too many', { needs: [], more: [] }, 'The reduce `count` does not ask for the rows `more`: it asks for needs.'],
      ['a row names a root', { needs: [{ path: 'a' }, { path: 'b', root: 'r' }] }, '`needs[1]` has a `root`. Leave it out: the rows are those of one root.'],
    ])('is not run when %s', async (_what, rows, message) => {
      await expect(run('count', rows)).resolves.toStrictEqual(failed(message));
    });

    it('has failed over a row that is not what it declares, or its own error', async () => {
      await expect(run('count', { needs: [{ path: 1 }] })).resolves.toStrictEqual(failed('REDUCE_FAILED: `needs[0].path` must be text', [], 'INPUT_UNREADABLE'));
      await expect(run('fails', { needs: [] })).resolves.toMatchObject({ outcome: 'failed', message: expect.stringMatching(/: Error: no rows$/u) as string });
    });

    it('that config does not name has failed', async () => {
      await expect(run('gone', {})).resolves.toMatchObject({ outcome: 'failed', message: expect.stringContaining('resources.reduces has no `gone`') as string });
    });
  });
});
