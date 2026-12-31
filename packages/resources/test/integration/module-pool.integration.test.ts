/**
 * Maps on the real parse pool and its built worker: what one map does to its thread leaves another map's rows
 * alone, and nothing it does shows a path of the host.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Worker } from 'node:worker_threads';

import type { MapKind } from '@vibe-agent-toolkit/schema/module-types';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { repositoryFiles } from '../../src/modules/files.js';
import type { RunModuleJob } from '../../src/modules/jobs.js';
import { loadMap, type LoadedMap, type MapLoad, reads } from '../../src/modules/load-map.js';
import { mapFile, type MapOutcome } from '../../src/modules/map-file.js';
import { textSearchModule } from '../../src/modules/text-search.js';
import { createParsePool, type ParsePool } from '../../src/parse-pool.js';
import { answering, dataAnswering, ENTRY, factsOf as facts, filesOf } from '../helpers/map-modules.js';
import { limitedPools, sharedPool } from '../parse-limit-fixtures.js';

const TEXT = 'the text';
const LENGTH = answering('return text.length;');
const shared = sharedPool();
const tight = limitedPools();

const load = (pool: ParsePool, source: string): Promise<MapLoad> => loadMap({ files: filesOf({ [ENTRY]: source }), runJob: pool.runModuleJob }, { module: ENTRY, parameters: {} });
async function loadedFor<Kind extends MapKind>(kind: Kind, pool: ParsePool, source: string): Promise<LoadedMap<Kind>> {
  const answer = await load(pool, source);
  if (!answer.ok || !reads(answer.map, kind)) throw new Error(answer.ok ? `It reads no ${kind}` : answer.refusal.message);
  return answer.map;
}
const loaded = (pool: ParsePool, source: string): Promise<LoadedMap<'raw'>> => loadedFor('raw', pool, source);
/** Maps `texts` one after the other with a map from each source; `from` compiles them, where `pool`'s limits would not let it. */
async function mapped(pool: ParsePool, sources: readonly string[], texts = [TEXT], from = pool): Promise<MapOutcome[]> {
  const maps = await Promise.all(sources.map((source) => loaded(from, source)));
  const outcomes: MapOutcome[] = [];
  for (const text of texts) outcomes.push(...await mapFile(pool.runModuleJob, maps, { kind: 'raw', text, byteLength: text.length }, { keepPrinted: false }));
  return outcomes;
}
const refused = (message: string): object => ({ state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message, at: null, thrown: null, printed: [] });

describe('a map on a parse thread', () => {
  it('is mapped, and starts afresh for each file', async () => {
    const counts = answering("seen += text; return seen;", "let seen = '';");
    expect(await mapped(shared(), [counts, LENGTH], ['a', 'b'])).toStrictEqual([facts('a'), facts('1'), facts('b'), facts('1')]);
  });

  it('gets no more of the engine than it does off one', async () => {
    const names = answering("return [typeof process, typeof require, typeof Date, typeof Intl, typeof setTimeout, typeof fetch, typeof parentPort, typeof SharedArrayBuffer].join();");
    expect(await mapped(shared(), [names])).toStrictEqual([facts(Array(8).fill('undefined').join())]);
  });

  it('of data is given the parsed file, and a file that does not parse fails every map of it', async () => {
    const maps = await Promise.all(['value.a[1]', 'type'].map((body) => loadedFor('yaml', shared(), dataAnswering(`String(file.tree.documents[0].${body})`, ['yaml']))));
    const outcomes = (text: string): Promise<readonly MapOutcome[]> => mapFile(shared().runModuleJob, maps, { kind: 'yaml', text, byteLength: text.length }, { keepPrinted: false });
    expect(await outcomes('a: [1, two]')).toStrictEqual([facts('two'), facts('object')]);
    expect(await outcomes('a: [')).toMatchObject(maps.map(() => ({ state: 'defective', code: 'DATA_PARSE_ERROR' })));
  });

  it('that never returns is stopped at the time limit, and the maps beside it have their rows', async () => {
    expect(await mapped(tight({ timeMs: 300 }), [LENGTH, answering('for (;;);'), LENGTH], [TEXT], shared())).toStrictEqual([facts('8'), refused('The map ran longer than 0.3 s'), facts('8')]);
  });

  it('that never returns is stopped there for a parsed file too, which the maps beside it are given parsed again', async () => {
    const maps = await Promise.all(['file.tree.statements[0].expression.text', '(() => { for (;;); })()'].map((body) => loadedFor('ts', shared(), dataAnswering(body, ['ts']))));
    expect(await mapFile(tight({ timeMs: 300 }).runModuleJob, maps, { kind: 'ts', text: 'two;', byteLength: 4 }, { keepPrinted: false }))
      .toStrictEqual([facts('two'), refused('Reading the file or mapping it ran longer than 0.3 s')]);
  });

  it('is stopped there too when a search\'s pattern backtracks without end', async () => {
    const search = textSearchModule({ any_a: { match: 'a' }, never_ends: { match: '^(a+)+$' } });
    expect(await mapped(tight({ timeMs: 300 }), [search, LENGTH], [`${'a'.repeat(60)}!`], shared())).toStrictEqual([refused('The map ran longer than 0.3 s'), facts('61')]);
  });

  it('is held to the limits of its pool: its rows, its file and its module', async () => {
    const rows = answering('return 1;').replace('[{ value: String(answer(text)) }]', "Array(1001).fill({ value: '' })");
    expect(await mapped(shared(), [rows, LENGTH])).toStrictEqual([{ ...refused('The map returned 1001 rows, and may return at most 1000: return fewer, or give one of its tables (a search has one for each pattern) a map of its own'), state: 'defective' }, facts('8')]);
    expect(await mapped(tight({ inputBytes: 2000 }), [LENGTH], ['x'.repeat(2001)])).toStrictEqual([{ ...refused('The file is larger than the 2000 bytes VAT reads'), state: 'defective' }]);
    expect(await load(tight({ inputBytes: 10 }), LENGTH)).toMatchObject({ ok: false, refusal: { message: `${ENTRY}: It could not be loaded: it is larger than the 10 bytes VAT reads` } });
  });

  it.each([
    ['throws', "const scan = async () => { for (const line of text.split(',')) seen.push(JSON.parse(line)); }; scan(); return seen;", 'const seen = [];', { state: 'defective', code: 'MAP_FAILED', message: 'tools/rule.ts:2: It threw an error', at: { path: ENTRY, line: 2 } }],
    ['throws after it waited', "(async () => { await null; throw new Error('late'); })(); return 1;", '', { state: 'defective', code: 'MAP_FAILED', thrown: 'Error: late' }],
    ['runs out of stack', "const f = () => f() + 1; (async () => { f(); })(); return 'hidden';", '', { state: 'refused', message: 'The map ran out of its 1 MiB of stack: it called itself too deep, or passed too many arguments at once' }],
  ])('has no rows when an async helper it does not wait for %s', async (_what, body, head, outcome) => {
    expect(await mapped(shared(), [LENGTH, answering(body, head), LENGTH], ['1,2,x'])).toMatchObject([facts('5'), outcome, facts('5')]);
  });

  it('that is stopped leaves no thread to a later pool, where one that answered does', async () => {
    const started: Worker[] = [];
    const starts = (worker: Worker): void => { started.push(worker); };
    const run = async (body: string): Promise<MapOutcome[]> => {
      const pool = createParsePool({ size: 1, limits: { timeMs: 700 } });
      try {
        return await mapped(pool, [answering(body)], [TEXT], shared());
      } finally {
        await pool.shutdown();
      }
    };
    // Loaded first, so that every thread started below is of the pools below.
    await mapped(shared(), [LENGTH]);
    process.on('worker', starts);
    try {
      expect(await run('return text.length;')).toStrictEqual([facts('8')]);
      expect(await run('for (;;);')).toStrictEqual([refused('The map ran longer than 0.7 s')]);
      expect([started.length, started.map(({ threadId }) => threadId)]).toStrictEqual([1, [-1]]);
      expect(await run('return text.length;')).toStrictEqual([facts('8')]);
      expect(started).toHaveLength(2);
    } finally {
      process.off('worker', starts);
    }
  });

  it("leaves a thread that no later pool's module answers for", async () => {
    const odd = answering("class Odd extends Error { get message() { note(); return 'odd'; } } const note = async () => { throw new Error('about ' + text); }; (async () => { throw new Odd(); })(); return 1;");
    const first = tight();
    expect(await mapped(first, [odd])).toMatchObject([{ thrown: 'Error: odd' }]);
    await first.shutdown();
    expect(await load(tight(), answering('return 1;', '(async () => 1)();'))).toMatchObject({ ok: true });
  });

  it('that gives a promise a prototype that throws ends its thread, and is refused alone', async () => {
    const trap = answering("const p = (async () => { throw 1; })(); Object.setPrototypeOf(p, new Proxy({}, { get() { throw 1; }, getPrototypeOf() { throw 1; } })); return 1;");
    expect(await mapped(shared(), [LENGTH, trap, LENGTH])).toMatchObject([facts('8'), { state: 'refused', code: 'PARSE_WORKER_DIED' }, facts('8')]);
  });

  it('has its rows when it catches what an async helper throws', async () => {
    const caught = answering('(async () => { try { await (async () => { throw 1; })(); } catch {} })(); return 1;');
    expect(await mapped(shared(), [caught])).toStrictEqual([facts('1')]);
  });

  it('that never returns as it loads is refused', async () => {
    const [compiles, runs] = [shared(), tight({ timeMs: 300 })];
    const runJob: RunModuleJob = (job, byteLength) => (job.task === 'compile' ? compiles : runs).runModuleJob(job, byteLength);
    expect(await loadMap({ files: filesOf({ [ENTRY]: `for (;;); ${LENGTH}` }), runJob }, { module: ENTRY, parameters: {} })).toMatchObject({ ok: false, refusal: { code: 'CONFIG_INVALID', message: `${ENTRY}: It could not be loaded: it ran longer than 0.3 s` } });
  });

  it('waits for TypeScript to compile it, and names that when it does not load', async () => {
    await expect(load(tight({ loadMs: 1 }), LENGTH)).rejects.toThrow("Cannot load VAT's typescript parser module");
  });

  it('that is nested too deep to compile is refused', async () => {
    expect(await load(shared(), `const a = ${'['.repeat(100_000)}${']'.repeat(100_000)};`)).toMatchObject({ ok: false, refusal: { message: `${ENTRY}: It is nested too deep to compile` } });
  });

  it('that writes to what it is given throws, and changes nothing for the next', async () => {
    const writes = LENGTH.replace('({ text }) =>', '(input) =>').replace('answer(text)', "(input.text = 'changed')");
    expect(await mapped(shared(), [writes, LENGTH])).toStrictEqual([expect.objectContaining({ code: 'MAP_FAILED', thrown: expect.stringContaining('TypeError') as string }), facts('8')]);
  });
});

it('shows not where the repository is, in a row or in an error', async () => {
  const outer = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-module-depth-'));
  try {
    const at = async (folder: string): Promise<unknown> => {
      const root = safePath.join(outer, folder);
      mkdirSyncReal(safePath.join(root, 'tools'), { recursive: true });
      writeFileSync(safePath.join(root, ENTRY), answering("return new Error('e').stack;"));
      writeFileSync(safePath.join(root, 'tools/throws.ts'), "throw new Error('no');");
      const files = repositoryFiles({ root, isListed: (path) => [ENTRY, 'tools/throws.ts'].includes(path), linksAsFiles: new Set(), isCredentialFile: () => false });
      const from = (module: string): Promise<MapLoad> => loadMap({ files, runJob: shared().runModuleJob }, { module, parameters: {} });
      const answer = await from(ENTRY);
      if (!answer.ok || !reads(answer.map, 'raw')) throw new Error('It was refused');
      return [answer.map.program.id, await mapFile(shared().runModuleJob, [answer.map], { kind: 'raw', text: 'a', byteLength: 1 }, { keepPrinted: false }), await from('tools/throws.ts'), await from('tools/none.ts')];
    };
    const shallow = await at('r');
    expect(await at('a/much/deeper/place')).toStrictEqual(shallow);
    expect(JSON.stringify(shallow)).toContain('tools/throws.ts:1');
    expect(JSON.stringify(shallow)).not.toContain(JSON.stringify(outer).slice(1, -1));
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

it('names no path of the host in any failure', async () => {
  const pool = shared();
  const throwing = ["throw new Error('x');", 'return missing;', 'return error().stack.slice(0, 1000);', 'return null.x;', "throw Object.assign(new Error('y'), { stack: 1 });", "return JSON.parse('{');", 'positionAt();', 'return new RegExp("(").source;'];
  const said = JSON.stringify([
    await mapped(pool, throwing.map((body) => answering(body, 'const error = () => new Error("z");')), ['a long text, so that no cap on a row hides a stack. '.repeat(40)]),
    await Promise.all([...throwing, 'const x = ;', "import './gone.ts';", 'let a = 1; { let b; let b; }', "import 'node:fs';"].map((source) => load(pool, source))),
  ]);
  expect(said).toContain('tools/rule.ts:');
  // As JSON spells it, which doubles the backslashes of a Windows path.
  for (const host of [JSON.stringify(process.cwd()).slice(1, -1), 'node_modules', 'node:internal', 'dist', 'file:']) expect(said).not.toContain(host);
  expect(said).not.toMatch(/\bat .*:\d+:\d+/);
});
