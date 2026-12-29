import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { beforeAll, describe, expect, it } from 'vitest';

import { keyContent } from '../src/content-key.js';
import { type LoadedMap, loadMap } from '../src/modules/load-map.js';
import { mapsRoutingFor } from '../src/projection/map-routing.js';
import { type MapStageInput, type MapStageResult, runMapStage, type StagedMap } from '../src/projection/map-stage.js';
import type { MapConfig } from '../src/schemas/project-config.js';

import { filesOf, jobsHere } from './helpers/map-modules.js';
import { rootAt } from './helpers/run-root.js';

const TOKEN = 'made-up-token-41';

/** A map over `tables` whose `map` is `body`, given `text` and `binary`. */
function moduleOf(tables: string, body: string): string {
  return `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, tables: ${tables}, map: ({ text, binary }) => {${body}} });`;
}
const LINES = moduleOf('{ lines: { long: { type: \'boolean\' }, text: { type: \'text\', max: 1024 } } }', String.raw`return { lines: text.split("\n").map((line) => ({ long: line.length > 3, text: line })) };`);
const FAILS = moduleOf('{ hits: { at: { type: \'integer\' } } }', 'if (text.includes("made-up")) throw new Error("cannot read " + text); return { hits: [] };');
const NULS = moduleOf('{ hits: { at: { type: \'integer\' } } }', String.raw`return { hits: [...text].flatMap((unit, at) => (unit === "\0" ? [{ at }] : [])) };`);
const MARKED = moduleOf('{ marks: { at: { type: \'integer\' } }, notes: { note: { type: \'text\', max: 1024 } } }', 'return { marks: [], notes: [{ note: text }] };');
const MAYBE = moduleOf('{ notes: { note: { type: \'text\', max: 1024, nullable: true } } }', 'return { notes: [{ note: text }] };');
const KINDS = moduleOf('{ hits: { kind: { type: \'text\', oneOf: [\'a\', \'b\'] } } }', 'return { hits: [{ kind: text }] };');

const MODULES = { raw_lines: LINES, raw_fails: FAILS, raw_nuls: NULS, raw_kinds: KINDS, raw_marked: MARKED, raw_maybe: MAYBE };
type Name = keyof typeof MODULES;
const loaded = new Map<Name, LoadedMap>();
beforeAll(async () => {
  for (const [name, text] of Object.entries(MODULES)) {
    const load = await loadMap({ files: filesOf({ 'rule.ts': text }), runJob: jobsHere() }, { module: 'rule.ts', parameters: {} });
    if (!load.ok) throw new Error(load.refusal.message);
    loaded.set(name as Name, load.map);
  }
});

interface Run {
  readonly maps: Partial<Record<Name, Partial<MapConfig>>>;
  readonly files: Readonly<Record<string, string>>;
  readonly unmapped?: string[];
  readonly root?: string;
  readonly over?: Partial<MapStageInput>;
}

function staged({ maps, files, unmapped = [], root = '/repo', over = {} }: Run): Promise<MapStageResult> {
  const config = Object.fromEntries(Object.entries(maps).map(([name, map]) => [name, { module: './rule.ts', include: ['**'], ...map }]));
  const keyed = new Map(Object.entries(files).map(([path, text]) => [path, keyContent(text, 'none')]));
  return runMapStage({
    projection: {
      roots: [rootAt(root)],
      resolutionContexts: [],
      resourceRealizations: [...keyed].map(([path, { key }]) => ({ extentId: 'e', path, contentKey: key, contentState: 'keyed', contentFaultClass: null, mime: null })),
    },
    maps: Object.keys(maps).map((name) => ({ name, map: loaded.get(name as Name) as LoadedMap })),
    routing: mapsRoutingFor({ resources: { maps: config, unmapped } }),
    gitContentPaths: () => undefined,
    content: { read: ({ absolutePath }) => Promise.resolve(keyed.get(absolutePath.slice(root.length + 1)) ?? null), readUnkeyed: () => Promise.reject(new Error('every file is keyed')) },
    runJob: jobsHere(),
    rowBytesHeld: 10_000,
    ...over,
  });
}

function mapOf(result: MapStageResult, name: Name): StagedMap {
  const map = result.staged.get(name);
  if (map === undefined) throw new Error(`${name} was refused: ${result.refused.get(name)?.message ?? 'no reason'}`);
  return map;
}
const rowsOf = (result: MapStageResult, name: Name, table: string): readonly unknown[] => mapOf(result, name).relations.find(({ spec }) => spec.name === `${name}__${table}`)?.rows ?? [];
const routesOf = (result: MapStageResult, name: Name): unknown[] => rowsOf(result, name, 'routes').map((row) => { const { path, state, code } = row as Record<string, unknown>; return [path, state, code]; });
const said = (findings: readonly ValidationIssue[]): unknown[] => findings.map(({ code, severity, location }) => [code, severity, location]);

describe('the rows of a run', () => {
  it('say whose they are, and count up from 0 in each file', async () => {
    const result = await staged({ maps: { raw_lines: {} }, files: { 'a.txt': 'one\ntwo!', 'b.txt': 'one\ntwo!' } });
    expect(rowsOf(result, 'raw_lines', 'lines')).toEqual(['a.txt', 'b.txt'].flatMap((path) => [
      { root: 'r', path, variant: 'raw', seq: 0, long: false, text: 'one' }, { root: 'r', path, variant: 'raw', seq: 1, long: true, text: 'two!' },
    ]));
    expect(mapOf(result, 'raw_lines').examined).toBe(2);
    expect(rowsOf(result, 'raw_lines', 'routes')).toMatchObject([{ blob: keyContent('one\ntwo!', 'none').key }, { blob: keyContent('one\ntwo!', 'none').key }]);
    expect(result.noRows).toEqual([]);
  });

  it('map one content once, whichever maps and paths ask for it', async () => {
    const jobs: number[] = [];
    await staged({ maps: { raw_lines: {}, raw_nuls: { include: ['b.txt'] } }, files: { 'a.txt': 'same', 'b.txt': 'same' }, over: { runJob: jobsHere((job) => jobs.push(job.task === 'raw' ? job.programs.length : 0)) } });
    expect(jobs).toEqual([2]);
  });
});

/** What the run counts for rows of the table `hits`. */
const bytesOf = (hits: readonly unknown[]): number => JSON.stringify({ hits }).length;
const ONE_HIT = bytesOf([{ at: 1 }]);
const KEPT = ['facts', null];
const NO_ROOM = ['refused', 'PARSE_LIMIT_EXCEEDED'];

describe('a file that gives no rows', () => {
  it('is one finding for each code, which names every map it stopped, and stays in their routes', async () => {
    const result = await staged({ maps: { raw_fails: {}, raw_kinds: {}, raw_lines: {} }, files: { 'a.txt': 'made-up', 'b.txt': 'a' } });
    expect(said(result.noRows)).toEqual([['MAP_FILE_NO_ROWS', 'error', 'a.txt']]);
    expect(result.noRows[0]?.message).toMatch(/raw_fails.*MAP_FAILED.*rule\.ts:2.*cannot read made-up.*raw_kinds/s);
    expect(result.noRows[0]?.message).not.toContain('raw_lines');
    expect(routesOf(result, 'raw_fails')).toEqual([['a.txt', 'defective', 'MAP_FAILED'], ['b.txt', 'facts', null]]);
    expect(mapOf(result, 'raw_fails').examined).toBe(1);
  });

  it('is reported in the order of the files, whichever map it stopped', async () => {
    const files = { 'a.txt': 'neither', 'b.txt': 'made-up' };
    const { noRows: findings } = await staged({ maps: { raw_fails: {}, raw_kinds: { include: ['a.txt'] } }, files });
    expect(findings.map(({ location }) => location)).toEqual(['a.txt', 'b.txt']);
  });

  it('is refused by the rows a run holds, not by the file', async () => {
    const result = await staged({ maps: { raw_lines: {} }, files: { 'a.txt': 'some text' }, over: { rowBytesHeld: 10 } });
    expect(routesOf(result, 'raw_lines')).toEqual([['a.txt', 'refused', 'PARSE_LIMIT_EXCEEDED']]);
  });

  it('says what each map it stopped needs, each remedy once', async () => {
    const { noRows: [finding] } = await staged({ maps: { raw_fails: {}, raw_kinds: {} }, files: { 'a.txt': 'made-up' } });
    expect(finding?.fix).toMatch(/^fix the map or the file, or keep it from the map with the map's `exclude`, or from every map with resources\.unmapped$/u);
    // Free text past half of the file for one map, rows past the run's cap for the other: one code, two remedies.
    const { noRows: both } = await staged({ maps: { raw_lines: {}, raw_nuls: {} }, files: { 'a.txt': 'x'.repeat(600) }, over: { rowBytesHeld: 10 } });
    expect(both.map(({ fix }) => fix)).toEqual([expect.stringMatching(/^fix the map or the file, .*; or have the run's maps give fewer rows/su)]);
  });

  it('is refused by the rows of the files before it, though its own would fit', async () => {
    const result = await staged({ maps: { raw_nuls: {} }, files: { 'a.txt': 'a\0', 'b.txt': 'b\0' }, over: { rowBytesHeld: ONE_HIT + 5 } });
    expect(routesOf(result, 'raw_nuls').map((route) => (route as unknown[]).slice(1))).toEqual([KEPT, NO_ROOM]);
  });

  it('is the same one whichever file finishes first: the later in the order of the files', async () => {
    const run = jobsHere();
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const holds = order.map(() => Promise.withResolvers<undefined>());
      const finished: number[] = [];
      let started = 0;
      // The three start in the order of the files. Each finishes once the one before it in `order` has.
      const runJob = (async (...job: Parameters<typeof run>) => {
        const at = started++;
        if (started === order.length) holds[order[0] ?? 0]?.resolve(undefined);
        await holds[at]?.promise;
        const done = await run(...job);
        finished.push(at);
        holds[order[order.indexOf(at) + 1] ?? at]?.resolve(undefined);
        return done;
      }) as typeof run;
      const files = { 'a.txt': 'a\0', 'b.txt': 'b\0\0\0', 'c.txt': 'c\0' };
      const result = await staged({ maps: { raw_nuls: {} }, files, over: { runJob, rowBytesHeld: 2 * ONE_HIT + 5 } });
      expect(finished).toEqual(order);
      expect(routesOf(result, 'raw_nuls')).toEqual([['a.txt', ...KEPT], ['b.txt', ...NO_ROOM], ['c.txt', ...NO_ROOM]]);
      expect(mapOf(result, 'raw_nuls').examined).toBe(1);
    }
  });

  it('counts for its rows as every file does, though another file has the same text', async () => {
    const files = Object.fromEntries(['a', 'b', 'c', 'd'].map((name) => [`${name}.txt`, 'same\0']));
    const result = await staged({ maps: { raw_nuls: {} }, files, over: { rowBytesHeld: 2 * ONE_HIT + 5 } });
    expect(routesOf(result, 'raw_nuls')).toEqual([['a.txt', ...KEPT], ['b.txt', ...KEPT], ['c.txt', ...NO_ROOM], ['d.txt', ...NO_ROOM]]);
    expect([rowsOf(result, 'raw_nuls', 'hits').length, mapOf(result, 'raw_nuls').examined]).toEqual([2, 2]);
    expect(result.noRows.map(({ location }) => location)).toEqual(['c.txt', 'd.txt']);
    expect(result.noRows[0]?.message).toContain(`made ${String(2 * ONE_HIT)} bytes of rows before it`);
  });

  it('is counted file by file, and in each file map by map', async () => {
    const result = await staged({ maps: { raw_nuls: {}, raw_kinds: {} }, files: { 'a.txt': 'a', 'b.txt': 'b' }, over: { rowBytesHeld: bytesOf([]) + bytesOf([{ kind: 'a' }]) + bytesOf([]) } });
    expect([routesOf(result, 'raw_nuls'), routesOf(result, 'raw_kinds')]).toEqual([[['a.txt', ...KEPT], ['b.txt', ...KEPT]], [['a.txt', ...KEPT], ['b.txt', ...NO_ROOM]]]);
    // The first map gets only the later file, which is still counted after the earlier one.
    const later = await staged({ maps: { raw_nuls: { include: ['b.txt'] }, raw_kinds: {} }, files: { 'a.txt': 'a', 'b.txt': 'b' }, over: { rowBytesHeld: bytesOf([{ kind: 'a' }]) } });
    expect([routesOf(later, 'raw_nuls'), routesOf(later, 'raw_kinds')]).toEqual([[['b.txt', ...NO_ROOM]], [['a.txt', ...KEPT], ['b.txt', ...NO_ROOM]]]);
  });

  it('is never a submodule, which has no content', async () => {
    const result = await staged({ maps: { raw_lines: { allowEmpty: true } }, files: {}, over: {
      projection: { roots: [rootAt('/repo')], resolutionContexts: [], resourceRealizations: [{ extentId: 'e', path: 'sub', contentKey: null, contentState: 'none', contentFaultClass: null, mime: null }] },
    } });
    expect([routesOf(result, 'raw_lines'), result.noRows]).toEqual([[], []]);
  });

  it('is one the run could not key: too large, unreadable, or gone when it is read at last', async () => {
    const realizations = [
      { path: 'big', contentState: 'oversize', contentFaultClass: null }, { path: 'later', contentState: 'deferred', contentFaultClass: null },
      { path: 'locked', contentState: 'unreadable', contentFaultClass: 'refused' }, { path: 'gone', contentState: 'deferred', contentFaultClass: null },
    ] as const;
    const keyed = keyContent('a', 'none');
    const result = await staged({ maps: { raw_lines: {} }, files: {}, over: {
      projection: { roots: [rootAt('/repo')], resolutionContexts: [], resourceRealizations: realizations.map((each) => ({ ...each, extentId: 'e', contentKey: null, mime: null })) },
      content: { read: () => Promise.resolve(keyed), readUnkeyed: (path) => (path === '/repo/later' ? Promise.resolve(keyed) : Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))) },
    } });
    expect(rowsOf(result, 'raw_lines', 'routes')).toMatchObject([
      { path: 'big', blob: null, state: 'defective', code: 'PARSE_LIMIT_EXCEEDED' }, { path: 'later', blob: keyed.key, state: 'facts', code: null },
      { path: 'locked', blob: null, state: 'defective' }, { path: 'gone', blob: null, state: 'refused' },
    ]);
  });

  it('is refused to every map when it is gone or has changed since the run keyed it', async () => {
    const read = (text: string | null) => ({ readUnkeyed: () => Promise.reject(new Error('unasked')), read: () => Promise.resolve(text === null ? null : keyContent(text, 'none')) });
    const codes = await Promise.all([null, 'other'].map(async (text) => {
      const result = await staged({ maps: { raw_lines: {}, raw_nuls: {} }, files: { 'a.txt': 'x' }, over: { content: read(text) } });
      return [...routesOf(result, 'raw_lines'), ...routesOf(result, 'raw_nuls')];
    }));
    expect(codes).toEqual(['BLOB_UNREADABLE', 'BLOB_CONTENT_CHANGED'].map((code) => [['a.txt', 'refused', code], ['a.txt', 'refused', code]]));
  });
});

describe('a credential file', () => {
  it('gives its positions to a map that keeps no text, and its token to nothing', async () => {
    const result = await staged({ maps: { raw_nuls: {} }, files: { 'prod.tfvars': `key = "${TOKEN}\0"` } });
    expect(rowsOf(result, 'raw_nuls', 'hits')).toEqual([{ root: 'r', path: 'prod.tfvars', variant: 'raw', seq: 0, at: 7 + TOKEN.length }]);
    expect(JSON.stringify([...result.staged.values(), result.noRows])).not.toContain(TOKEN);
  });

  it('never reaches a map that keeps text, which fails for it until it is excluded', async () => {
    const jobs: string[] = [];
    const run: Run = { maps: { raw_lines: {} }, files: { '.env': TOKEN }, over: { runJob: jobsHere((job) => jobs.push(job.task)) } };
    const result = await staged(run);
    expect([jobs, routesOf(result, 'raw_lines'), said(result.noRows)]).toEqual([[], [['.env', 'refused', 'MAP_CREDENTIAL_FILE']], [['MAP_FILE_NO_ROWS', 'error', '.env']]]);
    expect(rowsOf(result, 'raw_lines', 'routes')).toMatchObject([{ blob: keyContent(TOKEN, 'none').key }]);
    // Running again never helps.
    expect(result.noRows[0]?.fix).toMatch(/^keep it from the map/u);
    expect(JSON.stringify(result.noRows)).not.toContain(TOKEN);
    expect((await staged({ ...run, maps: { raw_lines: { allowEmpty: true } }, unmapped: ['.env'] })).noRows).toEqual([]);
  });

  it.each(['raw_marked', 'raw_maybe'] as const)('never reaches a map when one of its columns keeps text, though the others keep none or it may be null: %s', async (name) => {
    expect(routesOf(await staged({ maps: { [name]: {} }, files: { '.env': TOKEN } }), name)).toEqual([['.env', 'refused', 'MAP_CREDENTIAL_FILE']]);
  });

  it('reaches a map whose text is one of the words it lists', async () => {
    expect(rowsOf(await staged({ maps: { raw_kinds: {} }, files: { '.env': 'a' } }), 'raw_kinds', 'hits')).toMatchObject([{ path: '.env', kind: 'a' }]);
  });

  it('is judged by the folders above the project too, for its rows and for what a module says of it', async () => {
    const { noRows: findings } = await staged({ root: '/home/u/.config', maps: { raw_lines: {}, raw_fails: {} }, files: { 'gh/hosts.yml': TOKEN, 'app.yml': TOKEN } });
    expect(findings.map(({ location, message }) => [location, message.includes('raw_lines'), message.includes(TOKEN)])).toEqual([['gh/hosts.yml', true, false], ['gh/hosts.yml', false, false], ['app.yml', false, true]]);
  });

  it('is one finding for a map it is kept from and one for a map it stopped', async () => {
    const { noRows: findings } = await staged({ maps: { raw_lines: {}, raw_fails: {} }, files: { '.env': TOKEN } });
    expect(findings.map(({ location, message }) => [location, /raw_\w+/.exec(message)?.[0], /MAP_[A-Z_]+/.exec(message)?.[0]])).toEqual([['.env', 'raw_lines', 'MAP_CREDENTIAL_FILE'], ['.env', 'raw_fails', 'MAP_FAILED']]);
  });

  it.each(['.env', '.npmrc', '.yarnrc.yml'].flatMap((name) => [[name, 'a.txt'], ['a.txt', name]]))('has its module\'s error withheld, and a file of the same text beside it shows its own: %s, then %s', async (...paths) => {
    const secret = paths.find((path) => path !== 'a.txt') ?? '';
    const text = `${TOKEN}\nsecond`;
    const { noRows: findings } = await staged({ maps: { raw_fails: {}, raw_kinds: {} }, files: Object.fromEntries(paths.map((path) => [path, text])) });
    const messageOf = (path: string): string => findings.find(({ location }) => location === path)?.message ?? '';
    expect(messageOf(secret)).toContain('withheld');
    expect([messageOf(secret).includes(TOKEN), messageOf('a.txt').includes(TOKEN)]).toEqual([false, true]);
  });
});

describe('a map no file reaches', () => {
  it('is refused by its own name, and only its own `allowEmpty` excuses it', async () => {
    const files = { 'a.txt': 'a' };
    const result = await staged({ maps: { raw_nuls: { include: ['lib/**'] }, raw_lines: {} }, files });
    expect(result.refused.get('raw_nuls')).toMatchObject({ code: 'CONFIG_INVALID', message: expect.stringMatching(/^No file reaches the map `raw_nuls`: .*for a folder write `src\/\*\*`.*Fix resources\.maps\.raw_nuls, or set allowEmpty: true/su) as string });
    expect(mapOf(result, 'raw_lines').examined).toBe(1);
    const excused = await staged({ maps: { raw_nuls: { include: ['lib/**'], allowEmpty: true } }, files });
    expect([excused.refused.size, mapOf(excused, 'raw_nuls').examined, rowsOf(excused, 'raw_nuls', 'hits')]).toEqual([0, 0, []]);
  });

  it('is one whose files were all of kinds its module does not take, and they are counted by extension', async () => {
    const none = { ...loaded.get('raw_nuls') as LoadedMap, kinds: {} };
    const files = { 'a.tsx': '', 'b/c.tsx': '', '.env': '', 'Makefile': '' };
    const refused = await staged({ maps: { raw_nuls: {} }, files, over: { maps: [{ name: 'raw_nuls', map: none }] } });
    expect(refused.refused.get('raw_nuls')?.message).toContain('.tsx (2)');
    const allowed = await staged({ maps: { raw_nuls: { allowEmpty: true } }, files, over: { maps: [{ name: 'raw_nuls', map: none }] } });
    expect(mapOf(allowed, 'raw_nuls').dropped).toEqual({ '.env': 1, '.tsx': 2, 'Makefile': 1 });
  });

  it('is one whose only files git ignores', async () => {
    const result = await staged({ maps: { raw_lines: {} }, files: { 'ignored.txt': 'x' }, over: { gitContentPaths: () => new Set() } });
    expect([...result.refused.keys()]).toEqual(['raw_lines']);
  });
});
