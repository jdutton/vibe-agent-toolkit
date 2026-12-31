import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { parseContentKey } from '../src/content-key.js';
import { mimeTypeForPath } from '../src/mime-type.js';
import { type LoadedMap, loadMap } from '../src/modules/load-map.js';
import { ParseLimitError, ParseWorkerDiedError, resolveDataOutputCaps } from '../src/parse-limits.js';
import { NO_INSTANCE_DEMANDED, runDataStage } from '../src/projection/data-stage.js';
import type { ReachedMap } from '../src/projection/map-loading.js';
import { mapsRoutingFor } from '../src/projection/map-routing.js';
import type { MapRowRow } from '../src/projection/map-row-sets.js';
import { MapStage, type MapStageInput, type MapStageResult, routeMaps, type StagedMap } from '../src/projection/map-stage.js';
import { decideFile, isWithheld } from '../src/projection/router.js';
import { type RowSetId, rowSetIdText } from '../src/projection/row-set-id.js';
import type { MapConfig } from '../src/schemas/project-config.js';
import { testKeyed } from '../src/testing/test-content-key.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { extractDataRows } from './helpers/data-rows.js';
import { EVERYTHING, type Realized, stageInput } from './helpers/data-stage-fixture.js';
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

const PRINTS = moduleOf('{ hits: { at: { type: \'integer\' } } }', 'console.log("read", text); return { hits: [] };');

/** The names at the top of each document, of data alone, and of data beside every other file. */
const NAMES = moduleOf('{ names: { name: { type: \'text\', max: 64 } } }', "return { names: tree.documents.flatMap(({ entries = [] }) => entries.map(({ key }) => ({ name: String(key.value) }))) };").replace("['raw']", "['json', 'jsonc', 'yaml']").replace('{ text, binary }', '{ tree }');
const ARRIVED = moduleOf('{ arrived: { kind: { type: \'text\', oneOf: [\'json\', \'raw\', \'binary\'] } } }', "return { arrived: [{ kind: binary ? 'binary' : kind }] };").replace("['raw']", "['json', 'raw']").replace('{ text, binary }', '{ kind, binary }');
const SCRIPTS_ARRIVED = ARRIVED.replaceAll("'json'", "'ts'");
/** One that reads data and fails on every other file. */
const DATA_ONLY = moduleOf('{ hits: { at: { type: \'integer\' } } }', "if (kind === 'raw') throw new Error('no data'); return { hits: [] };").replace("['raw']", "['json', 'raw']").replace('{ text, binary }', '{ kind }');

const MODULES = { data_names: NAMES, data_arrived: ARRIVED, ts_arrived: SCRIPTS_ARRIVED, data_only: DATA_ONLY, raw_prints: PRINTS, raw_lines: LINES, raw_fails: FAILS, raw_nuls: NULS, raw_kinds: KINDS, raw_marked: MARKED, raw_maybe: MAYBE };
type Name = keyof typeof MODULES;
const loaded = new Map<Name, LoadedMap>();
beforeAll(async () => {
  for (const [name, text] of Object.entries(MODULES)) {
    const load = await loadMap({ files: filesOf({ 'rule.ts': text }), runJob: jobsHere() }, { module: 'rule.ts', parameters: {} });
    if (!load.ok) throw new Error(load.refusal.message);
    loaded.set(name as Name, load.map);
  }
});

/** A map as a run reaches it: its module's name stands for its code. */
function reached(name: string, module: Name, load?: ReachedMap['load']): ReachedMap {
  const map = loaded.get(module) as LoadedMap;
  return { name, map, digests: { codeDigest: module, tablesDigest: '', parametersDigest: '', runtimeDigest: '', mapsBelowDigest: '' }, load: load ?? (() => Promise.resolve({ ok: true, map })) };
}

interface Run {
  readonly maps: Partial<Record<Name, Partial<MapConfig>>>;
  readonly files: Readonly<Record<string, string>>;
  readonly unmapped?: string[];
  readonly root?: string;
  /** Files the population filed as listed for where they lie, whatever they are called. */
  readonly leadToListed?: readonly string[];
  readonly over?: Partial<MapStageInput>;
  /** The store the run keeps its rows in; none unless given. */
  readonly store?: FakeFactStore;
  /** The most bytes of rows a run with no store holds. */
  readonly held?: number;
  /** Files of the `data` instance, which the run stages beside its maps. */
  readonly data?: readonly Realized[];
}

/** What a run gave, and the rows each map's relations are made from. */
type Staged = MapStageResult & { readonly rows: (name: Name) => readonly MapRowRow[]; readonly isPastCap: boolean };

async function staged({ maps, files, unmapped = [], root = '/repo', leadToListed = [], over = {}, store, held = 10_000, data = [] }: Run): Promise<Staged> {
  const config = Object.fromEntries(Object.entries(maps).map(([name, map]) => [name, { module: './rule.ts', include: ['**'], ...map }]));
  const isListed = (path: string): boolean => leadToListed.includes(path) || isWithheld(decideFile(`${root}/${path}`, null, rootAt(root), 'look'));
  const keyed = new Map(Object.entries(files).map(([path, text]) => [path, testKeyed(text, isListed(path) ? 'withheld' : 'none')]));
  const stage = new MapStage(await routeMaps({
    projection: {
      roots: [rootAt(root)],
      resolutionContexts: [],
      resourceRealizations: [...keyed].map(([path, { key }]) => ({ extentId: 'e', path, contentKey: key, contentState: 'keyed', contentFaultClass: null, mime: mimeTypeForPath(path) })),
    },
    maps: Object.keys(maps).map((name) => reached(name, name as Name)),
    routing: mapsRoutingFor({ resources: { maps: config, unmapped } }),
    gitContentPaths: () => undefined,
    content: { placeOf: () => 'look', read: ({ absolutePath }) => Promise.resolve(keyed.get(absolutePath.slice(root.length + 1)) ?? null), readUnkeyed: () => Promise.reject(new Error('every file is keyed')) },
    runJob: jobsHere(),
    keepsPrinted: false,
    ...over,
  }));
  await runDataStage(stageInput(data, { demand: data.length > 0 ? EVERYTHING : NO_INSTANCE_DEMANDED, rowBytesHeld: held, maps: stage, ...(store === undefined ? {} : { store }) }));
  const result = stage.result(store);
  const rows = (name: Name): readonly MapRowRow[] => {
    const { routes, rowSets } = mapOf(result, name).relations;
    if ('rows' in rowSets) return rowSets.rows;
    // As the backend finds them: by the instance, and what each route says of its file.
    const ids = routes.rows.flatMap(({ state, blob, variant }): RowSetId[] => {
      const contentKey = parseContentKey(String(blob));
      return state === 'facts' && contentKey !== undefined ? [{ ...rowSets.stored.instance, contentKey, variant: String(variant) }] : [];
    });
    return (store?.copyRowSets([...new Map(ids.map((id) => [rowSetIdText(id), id])).values()], 'mapRows') ?? []) as readonly MapRowRow[];
  };
  return { ...result, rows, isPastCap: stage.isPastCap };
}

function mapOf(result: MapStageResult, name: Name): StagedMap {
  const map = result.staged.get(name);
  if (map === undefined) throw new Error(`${name} was refused: ${result.refused.get(name)?.message ?? 'no reason'}`);
  return map;
}

/** The rows of a map's routes, or of one of its tables as the backend joins them. */
function rowsOf(result: Staged, name: Name, table: string): readonly unknown[] {
  const { routes, tables } = mapOf(result, name).relations;
  if (table === 'routes') return routes.rows;
  const at = tables.findIndex((spec) => spec.name === `${name}__${table}`);
  const columns = tables[at]?.columns.filter((column) => !['root', 'path', 'variant', 'seq'].includes(column)) ?? [];
  return routes.rows.filter(({ state }) => state === 'facts').flatMap(({ root, path, variant, blob }) => result.rows(name)
    .filter((row) => row.blob === blob && row.table === at)
    .map(({ seq, row }) => ({ root, path, variant, seq, ...Object.fromEntries((JSON.parse(row) as unknown[]).map((value, place) => [columns[place], value])) })));
}
const routesOf = (result: Staged, name: Name): unknown[] => rowsOf(result, name, 'routes').map((row) => { const { path, state, code } = row as Record<string, unknown>; return [path, state, code]; });
const said = (findings: readonly ValidationIssue[]): unknown[] => findings.map(({ code, severity, location }) => [code, severity, location]);

describe('the rows of a run', () => {
  it('say whose they are, and count up from 0 in each file', async () => {
    const result = await staged({ maps: { raw_lines: {} }, files: { 'a.txt': 'one\ntwo!', 'b.txt': 'one\ntwo!' } });
    expect(rowsOf(result, 'raw_lines', 'lines')).toEqual(['a.txt', 'b.txt'].flatMap((path) => [
      { root: 'r', path, variant: 'raw', seq: 0, long: false, text: 'one' }, { root: 'r', path, variant: 'raw', seq: 1, long: true, text: 'two!' },
    ]));
    expect(mapOf(result, 'raw_lines').examined).toBe(2);
    expect(rowsOf(result, 'raw_lines', 'routes')).toMatchObject([{ blob: testKeyed('one\ntwo!', 'none').key }, { blob: testKeyed('one\ntwo!', 'none').key }]);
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
    const result = await staged({ maps: { raw_lines: {} }, files: { 'a.txt': 'some text' }, held: 10 });
    expect(routesOf(result, 'raw_lines')).toEqual([['a.txt', 'refused', 'PARSE_LIMIT_EXCEEDED']]);
  });

  it('says what each map it stopped needs, each remedy once', async () => {
    const { noRows: [finding] } = await staged({ maps: { raw_fails: {}, raw_kinds: {} }, files: { 'a.txt': 'made-up' } });
    expect(finding?.fix).toMatch(/^fix the map or the file, or keep it from the map with the map's `exclude`, or from every map with resources\.unmapped$/u);
    // Free text past half of the file for one map, rows past the run's cap for the other: one code, two remedies.
    const { noRows: both } = await staged({ maps: { raw_lines: {}, raw_nuls: {} }, files: { 'a.txt': 'x'.repeat(600) }, held: 10 });
    expect(both.map(({ fix }) => fix)).toEqual([expect.stringMatching(/^fix the map or the file, .*; or have the run's maps give fewer rows/su)]);
  });

  it('is refused by the rows of the files before it, though its own would fit', async () => {
    const result = await staged({ maps: { raw_nuls: {} }, files: { 'a.txt': 'a\0', 'b.txt': 'b\0' }, held: ONE_HIT + 5 });
    expect(routesOf(result, 'raw_nuls').map((route) => (route as unknown[]).slice(1))).toEqual([KEPT, NO_ROOM]);
  });

  it('is the same one whichever file finishes first: the later in the order of the files', async () => {
    const run = jobsHere();
    // Enough files that three are mapped at once.
    const others = Object.fromEntries(Array.from({ length: 16 }, (_, at) => [`d${String(at)}.txt`, `no hit ${String(at)}`]));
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
        if (at < order.length) finished.push(at);
        holds[order[order.indexOf(at) + 1] ?? at]?.resolve(undefined);
        return done;
      }) as typeof run;
      const files = { 'a.txt': 'a\0', 'b.txt': 'b\0\0\0', 'c.txt': 'c\0', ...others };
      const result = await staged({ maps: { raw_nuls: {} }, files, over: { runJob }, held: 2 * ONE_HIT + 5 });
      expect(finished).toEqual(order);
      expect(routesOf(result, 'raw_nuls').slice(0, 3)).toEqual([['a.txt', ...KEPT], ['b.txt', ...NO_ROOM], ['c.txt', ...NO_ROOM]]);
    }
  });

  it('is counted once for its content, however many files hold it', async () => {
    const files = { 'a.txt': 'same\0', 'b.txt': 'same\0', 'c.txt': 'same\0', 'd.txt': 'other\0', 'e.txt': 'same\0' };
    const result = await staged({ maps: { raw_nuls: {} }, files, held: ONE_HIT + 5 });
    expect(routesOf(result, 'raw_nuls')).toEqual([['a.txt', ...KEPT], ['b.txt', ...KEPT], ['c.txt', ...KEPT], ['d.txt', ...NO_ROOM], ['e.txt', ...KEPT]]);
    expect([rowsOf(result, 'raw_nuls', 'hits').length, mapOf(result, 'raw_nuls').examined, result.isPastCap]).toEqual([4, 4, true]);
    expect(result.noRows.map(({ location }) => location)).toEqual(['d.txt']);
    expect(result.noRows[0]?.message).toContain(`had ${String(ONE_HIT)} bytes of rows before it`);
  });

  it('is counted after the rows of the other instances, which the same room holds', async () => {
    const text = '{"name":"a"}';
    const manifest = extractDataRows({ text, variant: 'json', bom: false }, resolveDataOutputCaps(undefined));
    const run: Run = { maps: { raw_nuls: {} }, files: { 'a.txt': 'a\0' }, held: (manifest.outcome === 'rows' ? manifest.bytes : 0) + ONE_HIT - 1 };
    expect(routesOf(await staged(run), 'raw_nuls')).toEqual([['a.txt', ...KEPT]]);
    const beside = await staged({ ...run, data: [{ path: 'package.json', text }] });
    expect(routesOf(beside, 'raw_nuls')).toEqual([['a.txt', ...NO_ROOM]]);
  });

  it('is counted file by file, and in each file map by map', async () => {
    const result = await staged({ maps: { raw_nuls: {}, raw_kinds: {} }, files: { 'a.txt': 'a', 'b.txt': 'b' }, held: bytesOf([]) + bytesOf([{ kind: 'a' }]) + bytesOf([]) });
    expect([routesOf(result, 'raw_nuls'), routesOf(result, 'raw_kinds')]).toEqual([[['a.txt', ...KEPT], ['b.txt', ...KEPT]], [['a.txt', ...KEPT], ['b.txt', ...NO_ROOM]]]);
    // The first map gets only the later file, which is still counted after the earlier one.
    const later = await staged({ maps: { raw_nuls: { include: ['b.txt'] }, raw_kinds: {} }, files: { 'a.txt': 'a', 'b.txt': 'b' }, held: bytesOf([{ kind: 'a' }]) });
    expect([routesOf(later, 'raw_nuls'), routesOf(later, 'raw_kinds')]).toEqual([[['b.txt', ...NO_ROOM]], [['a.txt', ...KEPT], ['b.txt', ...NO_ROOM]]]);
  });

  it('is counted where the first file that holds it comes, though the first map to ask gets a later one', async () => {
    const result = await staged({
      maps: { raw_lines: { include: ['z.txt'] }, raw_nuls: {} }, files: { 'a.txt': 'same\0', 'm.txt': 'other\0', 'z.txt': 'same\0' }, held: ONE_HIT + 5,
      over: { maps: [reached('raw_lines', 'raw_nuls'), reached('raw_nuls', 'raw_nuls')] },
    });
    expect([routesOf(result, 'raw_lines'), routesOf(result, 'raw_nuls')]).toEqual([[['z.txt', ...KEPT]], [['a.txt', ...KEPT], ['m.txt', ...NO_ROOM], ['z.txt', ...KEPT]]]);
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
    const keyed = testKeyed('a', 'none');
    const result = await staged({ maps: { raw_lines: {} }, files: {}, over: {
      projection: { roots: [rootAt('/repo')], resolutionContexts: [], resourceRealizations: realizations.map((each) => ({ ...each, extentId: 'e', contentKey: null, mime: null })) },
      content: { placeOf: () => 'look', read: () => Promise.resolve(keyed), readUnkeyed: ({ path }) => (path === '/repo/later' ? Promise.resolve(keyed) : Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))) },
    } });
    expect(rowsOf(result, 'raw_lines', 'routes')).toMatchObject([
      { path: 'big', blob: null, state: 'defective', code: 'PARSE_LIMIT_EXCEEDED' }, { path: 'later', blob: keyed.key, state: 'facts', code: null },
      { path: 'locked', blob: null, state: 'defective' }, { path: 'gone', blob: null, state: 'refused' },
    ]);
  });

  it('is refused to every map when it is gone or has changed since the run keyed it', async () => {
    const read = (text: string | null) => ({ placeOf: () => 'look' as const, readUnkeyed: () => Promise.reject(new Error('unasked')), read: () => Promise.resolve(text === null ? null : testKeyed(text, 'none')) });
    const codes = await Promise.all([null, 'other'].map(async (text) => {
      const result = await staged({ maps: { raw_lines: {}, raw_nuls: {} }, files: { 'a.txt': 'x' }, over: { content: read(text) } });
      return [...routesOf(result, 'raw_lines'), ...routesOf(result, 'raw_nuls')];
    }));
    expect(codes).toEqual(['BLOB_UNREADABLE', 'BLOB_CONTENT_CHANGED'].map((code) => [['a.txt', 'refused', code], ['a.txt', 'refused', code]]));
  });
});

describe('a map of parsed data', () => {
  const NUL = 'a\0';

  it('gets each file as its kind, and counts what it takes no kind of', async () => {
    const result = await staged({ maps: { data_names: {} }, files: { 'a.json': '{"a": 1}', 'tsconfig.json': '{ // why\n "b": 1 }', 'c.yaml': 'c: 1\n---\nd: 1\n', 'd.md': 'x', '.env': 'x', 'e.md': 'x' } });
    expect(rowsOf(result, 'data_names', 'names').map((row) => { const { path, variant, name } = row as Record<string, unknown>; return [path, variant, name]; }))
      .toEqual([['a.json', 'json', 'a'], ['tsconfig.json', 'jsonc', 'b'], ['c.yaml', 'yaml', 'c'], ['c.yaml', 'yaml', 'd']]);
    expect(mapOf(result, 'data_names')).toMatchObject({ examined: 3, dropped: { '.env': 1, '.md': 2 } });
    expect(result.noRows).toEqual([]);
  });

  it('is one job for all the maps of a kind, and another for the same text as another kind', async () => {
    const jobs: string[] = [];
    await staged({
      maps: { data_names: {}, data_arrived: {}, raw_nuls: {} }, files: { 'a.json': '{}', 'b.json': '{}', 'c.yaml': '{}' },
      over: { runJob: jobsHere((job) => jobs.push(`${job.task} ${'kind' in job ? job.kind : ''} ${'programs' in job ? String(job.programs.length) : ''}`)) },
    });
    expect(jobs.toSorted((a, b) => (a < b ? -1 : 1))).toEqual(['data json 2', 'data yaml 1', 'raw  2']);
  });

  it('has no rows of a file that does not parse, or whose name is on the list of credential files', async () => {
    const result = await staged({ maps: { data_names: {} }, files: { 'a.json': '{', '.yarnrc.yml': `npmAuthToken: ${TOKEN}`, 'b.json': '{}' } });
    expect(routesOf(result, 'data_names')).toEqual([['a.json', 'defective', 'DATA_PARSE_ERROR'], ['.yarnrc.yml', 'refused', 'MAP_CREDENTIAL_FILE'], ['b.json', 'facts', null]]);
    expect(result.noRows.map(({ message }) => message).join('\n')).toContain('its name is on the list of credential files, whose files reach a map only as `raw`, and the map does not list it');
    expect(JSON.stringify(result.noRows)).not.toContain(TOKEN);
  });

  it('gets bytes that are no text as `raw` where it lists that, and else has no rows of them', async () => {
    const result = await staged({ maps: { data_names: {}, data_arrived: {} }, files: { 'a.json': NUL, 'b.md': 'x', 'c.json': '1' } });
    expect(routesOf(result, 'data_names')).toEqual([['a.json', 'defective', 'BLOB_NOT_TEXT'], ['c.json', 'facts', null]]);
    expect(rowsOf(result, 'data_arrived', 'arrived')).toMatchObject([{ path: 'a.json', variant: 'raw', kind: 'binary' }, { path: 'b.md', variant: 'raw', kind: 'raw' }, { path: 'c.json', variant: 'json', kind: 'json' }]);
    // A video is named `.ts` too.
    expect(rowsOf(await staged({ maps: { ts_arrived: {} }, files: { 'a.ts': NUL, 'b.ts': 'b;' } }), 'ts_arrived', 'arrived')).toMatchObject([{ path: 'a.ts', variant: 'raw', kind: 'binary' }, { path: 'b.ts', variant: 'ts', kind: 'ts' }]);
  });

  it('has each file under the kind its module was given, on a first run and from the store alike', async () => {
    // `c.txt` holds the bytes of `a.json`: as `raw` they are one content, mapped once.
    const files = { 'a.json': NUL, 'b.json': NUL, 'c.txt': NUL, 'd.json': '1' };
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const jobs: string[] = [];
    const run: Run = { maps: { data_arrived: {} }, files, store, over: { runJob: jobsHere((job) => jobs.push(job.task)) } };
    const kinds = (result: Staged, table: string): unknown[] => rowsOf(result, 'data_arrived', table).map((row) => { const { path, variant, kind } = row as Record<string, unknown>; return [path, variant, kind]; });
    const AS_RAW = ['a.json', 'b.json', 'c.txt'];
    for (const result of [await staged(run), await staged({ ...run, over: { runJob: () => Promise.reject(new Error('nothing is left to map')) } }), await staged({ maps: run.maps, files })]) {
      expect(kinds(result, 'arrived')).toEqual([...AS_RAW.map((path) => [path, 'raw', 'binary']), ['d.json', 'json', 'json']]);
      expect(kinds(result, 'routes')).toEqual([...AS_RAW.map((path) => [path, 'raw', undefined]), ['d.json', 'json', undefined]]);
      expect([result.noRows, mapOf(result, 'data_arrived').examined]).toEqual([[], 4]);
    }
    expect(jobs.toSorted((a, b) => (a < b ? -1 : 1))).toEqual(['data', 'raw']);
  });

  it('asks nothing of the `raw` rows of a file that is text', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const run: Run = { maps: { data_arrived: {} }, files: { 'a.json': '1' }, store };
    await staged(run);
    const before = readWorkCounters();
    const again = await staged(run);
    const after = readWorkCounters();
    expect([after['rowSet.storeServed'] - before['rowSet.storeServed'], after['map.filesMapped'] - before['map.filesMapped']]).toEqual([1, 0]);
    expect(rowsOf(again, 'data_arrived', 'arrived')).toMatchObject([{ variant: 'json', kind: 'json' }]);
  });

  it('a failure kept for the same bytes as `raw` is not served to a file that arrives as data', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await staged({ maps: { data_only: {} }, files: { 'a.txt': '{"a":1}' }, store });
    const before = readWorkCounters()['rowSet.storeServed'];
    const result = await staged({ maps: { data_only: {} }, files: { 'a.json': '{"a":1}' }, store });
    expect([routesOf(result, 'data_only'), readWorkCounters()['rowSet.storeServed'] - before]).toEqual([[['a.json', 'facts', null]], 0]);
  });

  it('that a run stopped may be too much to read, so leaving the file out comes first', async () => {
    const stopped = (task: string): Partial<MapStageInput> => ({ runJob: ((job: { task: string }) => (job.task === task ? Promise.reject(new ParseLimitError('heapMb', 5)) : Promise.reject(new Error('unasked')))) as never });
    const { noRows: [data] } = await staged({ maps: { data_names: {} }, files: { 'a.json': '1' }, over: stopped('data') });
    expect([data?.fix, data?.message]).toEqual([expect.stringMatching(/^run again; if it is refused on every run, keep it from the map .*, split the file, or have the map do less$/u), expect.stringContaining('Reading the file or mapping it used more than 5 MiB')]);
    const { noRows: [raw] } = await staged({ maps: { raw_nuls: {} }, files: { 'a.txt': '1' }, over: stopped('raw') });
    expect(raw?.fix).toMatch(/^run again; if it is refused on every run, have the map do less, or keep it/u);
  });

  it('is served by the store, each kind of the same text apart', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const run: Run = { maps: { data_names: {} }, files: { 'a.json': '{"a": 1}', 'b.yaml': '{"a": 1}', 'c.json': '{' }, store };
    const first = await staged(run);
    const again = await staged({ ...run, over: { runJob: () => Promise.reject(new Error('nothing is left to map')) } });
    expect(rowsOf(again, 'data_names', 'names')).toEqual(rowsOf(first, 'data_names', 'names'));
    expect(routesOf(again, 'data_names')).toEqual([['a.json', 'facts', null], ['b.yaml', 'facts', null], ['c.json', 'defective', 'DATA_PARSE_ERROR']]);
  });

  it('that gets only files of no kind it takes is refused as one no file reaches', async () => {
    const { refused } = await staged({ maps: { data_names: {} }, files: { 'a.md': 'x' } });
    expect(refused.get('data_names')).toMatchObject({ code: 'CONFIG_INVALID', message: expect.stringContaining('.md (1)') as string });
  });
});

describe('what the maps of a run print', () => {
  const files = { '.env': TOKEN, 'b.txt': 'two', 'a.txt': 'one', 'same.txt': 'two' };

  it('is kept for a caller that asks, once for each text, in the order of the files', async () => {
    expect((await staged({ maps: { raw_prints: { exclude: ['.env'] } }, files, over: { keepsPrinted: true } })).printed).toEqual(['read two', 'read one']);
    expect((await staged({ maps: { raw_prints: {} }, files })).printed).toEqual([]);
  });

  it('is withheld for a credential file, though not that it printed', async () => {
    const { printed } = await staged({ maps: { raw_prints: {} }, files, over: { keepsPrinted: true } });
    expect(printed).toEqual(['(withheld: the file is on the list of credential files)', 'read two', 'read one']);
  });

  it('holds what a module printed as it failed to load', async () => {
    const load = (): ReturnType<ReachedMap['load']> => Promise.resolve({ ok: false, refusal: { code: 'CONFIG_INVALID', message: 'no', printed: ['loading'] } });
    expect((await staged({ maps: { raw_prints: {} }, files, over: { keepsPrinted: true, maps: [reached('raw_prints', 'raw_prints', load)] } })).printed).toEqual(['loading']);
  });
});

describe('a file that the population filed as a credential file, under an ordinary name', () => {
  const run: Run = { maps: {}, files: { 'settings.txt': TOKEN }, leadToListed: ['settings.txt'], over: { keepsPrinted: true } };

  it('is given to no map that keeps free text', async () => {
    expect(routesOf(await staged({ ...run, maps: { raw_lines: {} } }), 'raw_lines')).toEqual([['settings.txt', 'refused', 'MAP_CREDENTIAL_FILE']]);
  });

  it('has what a module says and prints of it withheld, and is told to a reduce above', async () => {
    const result = await staged({ ...run, maps: { raw_fails: {}, raw_prints: {} } });
    expect(result.noRows.map(({ message }) => message.includes('(withheld'))).toEqual([true]);
    expect(result.printed).toEqual(['(withheld: the file is on the list of credential files)']);
    expect(mapOf(result, 'raw_prints').readsCredentials()).toBe(true);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('is so before the run has keyed it', async () => {
    const realization = { extentId: 'e', path: '.env', contentKey: null, contentState: 'deferred', contentFaultClass: null, mime: null } as const;
    const result = await staged({ maps: { raw_lines: {} }, files: {}, over: { projection: { roots: [rootAt('/repo')], resolutionContexts: [], resourceRealizations: [realization] } } });
    expect(routesOf(result, 'raw_lines')).toEqual([['.env', 'refused', 'MAP_CREDENTIAL_FILE']]);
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
    expect(rowsOf(result, 'raw_lines', 'routes')).toMatchObject([{ blob: testKeyed(TOKEN, 'withheld').key }]);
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

/** Each finding of a map of `kinds` over empty files at `paths`: its field, and what its message quotes. */
async function mismatches(include: string[], kinds: LoadedMap['kinds'], paths: readonly string[], over: Partial<MapConfig> = {}, unmapped: string[] = [], module: Parameters<typeof reached>[1] = 'raw_nuls'): Promise<unknown[]> {
  const own = reached('raw_nuls', module);
  const result = await staged({
    maps: { raw_nuls: { include, ...over } }, unmapped, files: Object.fromEntries(paths.map((path) => [path, ''])), over: { maps: [{ ...own, map: { ...own.map, kinds } }] },
  });
  return result.globFindings.filter(({ code }) => code === 'MAP_GLOB_KIND_MISMATCH').map(({ severity, field, message }) => [severity, field, message]);
}

describe('an `include` glob whose files are of kinds the map\'s module does not take', () => {
  const TS = { ts: true } as const;
  const FIELD = 'resources.maps.raw_nuls.include';

  it('is a warning that names the map, the glob, how many files it leaves out and the kinds that take them', async () => {
    expect(await mismatches(['src/*.ts', 'src/*.tsx'], TS, ['src/a.ts', 'src/b.tsx', 'src/c.tsx'])).toEqual([
      ['warning', FIELD, expect.stringMatching(/^resources\.maps\.raw_nuls\.include glob "src\/\*\.tsx" finds 2 files that `exclude` and resources\.unmapped leave, and the map `raw_nuls` takes none of them.*tsx \(2\)/su)],
    ]);
    // A file of no kind of its own is taken as `raw` alone.
    expect(await mismatches(['*.ts', 'bin/**', 'x/**'], TS, ['a.ts', 'bin/b.sh', 'bin/c.json', 'x/a.ts'])).toEqual([['warning', FIELD, expect.stringMatching(/"bin\/\*\*" finds 2 files.*json \(1\), raw \(1\)/su)]]);
  });

  it('judges a glob in braces whole: it is said when the map takes no file of it, and not when it takes one', async () => {
    expect(await mismatches(['*.ts', 'src/*.{tsx,js}'], TS, ['a.ts', 'src/b.tsx', 'src/c.js'])).toEqual([['warning', FIELD, expect.stringMatching(/glob "src\/\*\.\{tsx,js\}" finds 2 files .*js \(1\), tsx \(1\)/su)]]);
    expect(await mismatches(['src/*.{ts,tsx}'], TS, ['src/a.ts', 'src/b.tsx'])).toEqual([]);
  });

  // Red: split at its commas, the glob had an empty alternative, which does not compile, and the run stopped.
  it('does not stop the run for a glob with an empty alternative', async () => {
    expect(await mismatches(['src/*.ts', '{README.md,LICENSE,}'], TS, ['src/a.ts', 'README.md'])).toEqual([['warning', FIELD, expect.stringMatching(/glob "\{README\.md,LICENSE,\}" finds 1 file .*markdown \(1\)/su)]]);
  });

  // Red: split inside its negation, the first glob was said to find the two files it leaves out.
  it('counts no file a negated list leaves out', async () => {
    expect(await mismatches(['src/!(*.{test,spec}).tsx', 'src/**'], TS, ['src/a.ts', 'src/b.tsx', 'src/c.test.tsx', 'src/d.spec.tsx'])).toEqual([['warning', FIELD, expect.stringContaining('finds 1 file that')]]);
  });

  it('is not said of a glob the map takes a file of, or one it is given none of', async () => {
    const paths = ['src/a.ts', 'src/b.tsx', 'src/c.css', 'README.md', 'gen/d.tsx'];
    expect(await mismatches(['**/*', 'src/**'], TS, paths)).toEqual([]);
    expect(await mismatches(['**/*.ts', 'gen/**'], TS, paths, { exclude: ['gen/**'] })).toEqual([]);
    expect(await mismatches(['**/*.ts', 'gen/**'], TS, paths, {}, ['gen/**'])).toEqual([]);
    expect(await mismatches(['**/*.{ts,tsx}'], { ...TS, raw: true }, paths)).toEqual([]);
  });

  it('counts what `exclude` leaves of a glob, though the glob also matches a file the map would take', async () => {
    expect(await mismatches(['*.ts', 'src/{a.ts,b.tsx}'], TS, ['z.ts', 'src/a.ts', 'src/b.tsx'], { exclude: ['src/a.ts'] })).toEqual([['warning', FIELD, expect.stringContaining('finds 1 file that `exclude` and resources.unmapped leave')]]);
  });

  // Red: the kind of its name was given, and a map with that kind has no rows of the file and fails the run.
  it('names `raw` for a credential file, the one kind that gives it to a map, and only `exclude` for a map that keeps text', async () => {
    const [listed, paths] = [['*.ts', 'cfg/*'], ['a.ts', 'cfg/credentials.json', 'cfg/b.json']];
    expect(await mismatches(listed, TS, paths)).toEqual([['warning', FIELD, expect.stringMatching(/would: json \(1\), raw \(1\)\. Add the kind/su)]]);
    expect(await mismatches(listed, TS, paths, {}, [], 'raw_lines')).toEqual([['warning', FIELD, expect.stringMatching(/would: json \(1\)\. Add the kind.*1 of them is on the list of credential files, which a map that keeps text is not given: use `exclude`\.$/su)]]);
    expect(await mismatches(listed, TS, paths.slice(0, 2), {}, [], 'raw_lines')).toEqual([['warning', FIELD, expect.not.stringContaining('Add the kind')]]);
  });

  it('is not said beside the refusal of a map that takes no file at all, nor of one that may be empty', async () => {
    expect(await mismatches(['src/*.tsx'], TS, ['src/b.tsx'])).toEqual([]);
    expect(await mismatches(['src/*.ts', 'src/*.tsx'], TS, ['src/a.ts', 'src/b.tsx'], { allowEmpty: true })).toEqual([]);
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
    const own = reached('raw_nuls', 'raw_nuls');
    const none = { ...own, map: { ...own.map, kinds: {} } };
    const files = { 'a.tsx': '', 'b/c.tsx': '', '.env': '', 'Makefile': '' };
    const refused = await staged({ maps: { raw_nuls: {} }, files, over: { maps: [none] } });
    expect(refused.refused.get('raw_nuls')?.message).toContain('.tsx (2)');
    const allowed = await staged({ maps: { raw_nuls: { allowEmpty: true } }, files, over: { maps: [none] } });
    expect(mapOf(allowed, 'raw_nuls').dropped).toEqual({ '.env': 1, '.tsx': 2, 'Makefile': 1 });
  });

  it('is one whose only files git ignores', async () => {
    const result = await staged({ maps: { raw_lines: {} }, files: { 'ignored.txt': 'x' }, over: { gitContentPaths: () => new Set() } });
    expect([...result.refused.keys()]).toEqual(['raw_lines']);
  });
});

/** A run of `run` with its jobs counted: what it answered, and the maps of each job. */
async function counted(run: Run): Promise<{ readonly result: Staged; readonly jobs: readonly number[] }> {
  const jobs: number[] = [];
  const runJob = jobsHere((job) => jobs.push(job.task === 'raw' ? job.programs.length : 0));
  return { result: await staged({ ...run, over: { runJob, ...run.over } }), jobs };
}

describe('the rows a store keeps', () => {
  const files = { 'a.txt': 'one\ntwo!', 'b.txt': 'made-up', 'c.txt': '', '.env': 'made-up' };
  const maps = { raw_lines: { exclude: ['.env'] }, raw_nuls: {}, raw_fails: {} };
  let store: FakeFactStore;
  beforeEach(() => { store = new FakeFactStore(WIDE_STORE_BUDGETS); });
  /** All a statement or a report has of a run. */
  const answerOf = (result: Staged): unknown => [
    Object.fromEntries((['raw_lines', 'raw_nuls', 'raw_fails'] as const).map((name) => [name, [rowsOf(result, name, 'routes'), rowsOf(result, name, name === 'raw_lines' ? 'lines' : 'hits'), mapOf(result, name).examined]])),
    result.noRows,
  ];
  it('answer as those in hand do, and an unchanged file is not mapped again', async () => {
    const off = await staged({ maps, files });
    const cold = await counted({ maps, files, store });
    const warm = await counted({ maps, files, store });
    expect([answerOf(cold.result), answerOf(warm.result)]).toEqual([answerOf(off), answerOf(off)]);
    expect([cold.jobs, warm.jobs]).toEqual([[3, 3, 3, 2], []]);
    const edited = await counted({ maps, files: { ...files, 'c.txt': 'new' }, store });
    expect(edited.jobs).toEqual([3]);
  });

  it('are kept from the eviction of the run\'s own write once they are served, and counted as served', async () => {
    await staged({ maps: { raw_nuls: {} }, files: { 'a.txt': 'a' }, store });
    const covered: number[] = [];
    const write = store.writeRowSets.bind(store);
    store.writeRowSets = (sets) => {
      covered.push(sets.coveredAtRead.length);
      return write(sets);
    };
    const before = readWorkCounters()['rowSet.storeServed'];
    await staged({ maps: { raw_nuls: {} }, files: { 'a.txt': 'a', 'b.txt': 'b' }, store });
    expect([covered, readWorkCounters()['rowSet.storeServed'] - before]).toEqual([[1], 1]);
  });

  it('are re-stamped once a run, by its first write, though every write keeps all the run holds', async () => {
    await staged({ maps: { raw_nuls: {} }, files: { 'a.txt': 'a', 'b.txt': 'b' }, store });
    const writes: unknown[] = [];
    const write = store.writeRowSets.bind(store);
    store.writeRowSets = (sets) => {
      writes.push([sets.coveredAtRead.length, sets.restampsCovered]);
      return write(sets);
    };
    await staged({ maps: { raw_nuls: {} }, files: { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c', 'd.txt': 'd', 'e.txt': 'e' }, store, held: 1 });
    expect(writes).toEqual([[2, true], [3, false], [4, false]]);
  });

  it.each([['rows', 'raw_nuls'], ['failures', 'raw_fails']] as const)('are written as soon as their bytes pass what a run holds: %s', async (_name, name) => {
    await staged({ maps: { [name]: {} }, files: { 'a.txt': 'made-up a', 'b.txt': 'made-up b', 'c.txt': 'made-up c' }, store, held: 1 });
    expect(store.writeRowSetsCalls).toBe(3);
  });

  it('need no code of a map loaded, but for a file they lack: then a map that will not load is refused, whatever they hold of it', async () => {
    const loads: string[] = [];
    const load = (): ReturnType<ReachedMap['load']> => {
      loads.push('raw_nuls');
      return Promise.resolve({ ok: false, refusal: { code: 'CONFIG_INVALID', message: 'made-up refusal', printed: [] } });
    };
    const two = { raw_nuls: {}, raw_lines: { exclude: ['.env'] } };
    await staged({ maps: two, files, store });
    const over = { maps: [reached('raw_nuls', 'raw_nuls', load), reached('raw_lines', 'raw_lines')] };
    expect((await staged({ maps: two, files, store, over })).refused.size).toBe(0);
    // A file only the other map lacks loads the other alone.
    const others = await counted({ maps: { ...two, raw_nuls: { exclude: ['e.txt'] } }, files: { ...files, 'e.txt': 'other' }, store, over });
    expect([others.jobs, others.result.refused.size, loads]).toEqual([[1], 0, []]);
    const more = { ...files, 'd.txt': 'new' };
    const refused = await staged({ maps: two, files: more, store, over });
    expect([[...refused.refused], mapOf(refused, 'raw_lines').examined, refused.noRows]).toEqual([[['raw_nuls', { code: 'CONFIG_INVALID', message: 'made-up refusal' }]], 4, []]);
    // Nothing was kept of the refusal.
    expect((await counted({ maps: two, files: more, store })).jobs).toEqual([1]);
  });

  it('have the code of the maps loaded one map at a time, and few files mapped one at a time, so one thread does it all', async () => {
    let [running, most] = [0, 0];
    const alone = async <Answer>(work: () => Promise<Answer>): Promise<Answer> => {
      most = Math.max(most, ++running);
      await Promise.resolve();
      return await work().finally(() => { running -= 1; });
    };
    const names = ['raw_lines', 'raw_nuls', 'raw_fails', 'raw_kinds'] as const;
    const loadOf = (name: Name) => (): ReturnType<ReachedMap['load']> => alone(() => Promise.resolve({ ok: true, map: loaded.get(name) as LoadedMap }));
    const run = jobsHere();
    const runJob = ((...job: Parameters<typeof run>) => alone(() => run(...job))) as typeof run;
    await staged({ maps: { raw_lines: {}, raw_nuls: {}, raw_fails: {}, raw_kinds: {} }, files, store, over: { maps: names.map((name) => reached(name, name, loadOf(name))), runJob } });
    expect(most).toBe(1);
  });

  it('are one set for two maps with the same code, tables and parameters', async () => {
    const over = { maps: [reached('raw_lines', 'raw_nuls'), reached('raw_nuls', 'raw_nuls')] };
    const { jobs } = await counted({ maps: { raw_lines: {}, raw_nuls: {} }, files: { 'a.txt': '\0' }, store, over });
    expect([jobs, Object.keys(store.rowSetLedgerBytes()).length]).toEqual([[1], 1]);
  });

  it.each<readonly [string, () => Error]>([
    ['time', () => new ParseLimitError('timeMs', 1, 2)],
    ['memory', () => new ParseLimitError('heapMb', 1, 2)],
    ['thread', () => new ParseWorkerDiedError({ exitCode: 1 })],
  ])('never hold a failure of this run\'s %s', async (_name, error) => {
    const run: Run = { maps: { raw_nuls: {} }, files: { 'a.txt': 'a' }, store };
    const stopped = await staged({ ...run, over: { runJob: () => Promise.reject(error()) } });
    expect([routesOf(stopped, 'raw_nuls')[0], store.rowSetLedgerBytes()]).toEqual([['a.txt', 'refused', expect.any(String)], {}]);
    expect(routesOf(await staged(run), 'raw_nuls')).toEqual([['a.txt', ...KEPT]]);
  });

  it('never hold a file that could not be read', async () => {
    const run: Run = { maps: { raw_nuls: {} }, files: { 'a.txt': 'a' }, store };
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    const stopped = await staged({ ...run, over: { content: { placeOf: () => 'look', read: () => Promise.reject(denied), readUnkeyed: () => Promise.reject(denied) } } });
    expect([routesOf(stopped, 'raw_nuls'), store.rowSetLedgerBytes()]).toEqual([[['a.txt', 'defective', 'BLOB_UNREADABLE']], {}]);
  });

  it('hold no message for a credential file, and a file of the same text still gets its own', async () => {
    const keptText = (): string => JSON.stringify(store.copyRowSets(ids, 'mapFailures'));
    const ids = [{ contentKey: testKeyed(TOKEN, 'withheld').key, instance: 'map', variant: 'raw', ...reached('raw_fails', 'raw_fails').digests }];
    const said = async (paths: readonly string[]): Promise<{ readonly messages: Record<string, readonly boolean[]>; readonly jobs: number }> => {
      const { result, jobs } = await counted({ maps: { raw_fails: {} }, files: Object.fromEntries(paths.map((path) => [path, TOKEN])), store });
      return { messages: Object.fromEntries(result.noRows.map(({ location, message }) => [location, [message.includes('withheld'), message.includes(TOKEN)]])), jobs: jobs.length };
    };
    const [withheld, shown] = [[true, false], [false, true]];
    expect(await said(['.env'])).toEqual({ messages: { '.env': withheld }, jobs: 1 });
    expect([keptText().includes('MAP_FAILED'), keptText().includes(TOKEN)]).toEqual([true, false]);
    expect(await said(['.env'])).toEqual({ messages: { '.env': withheld }, jobs: 0 });
    expect(await said(['.env', 'a.txt'])).toEqual({ messages: { '.env': withheld, 'a.txt': shown }, jobs: 1 });
    // Each is served what is kept under its own key.
    expect(await said(['.env', 'a.txt'])).toEqual({ messages: { '.env': withheld, 'a.txt': shown }, jobs: 0 });
  });
});
