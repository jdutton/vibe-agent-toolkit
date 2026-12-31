/**
 * What a map does to its thread's stack and heap, what it leaves running, and what the host's place and locale could
 * change, each on the built pool in a child process (`parse-pool-child.ts` says why): the map beside it has its rows.
 */

import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PARSE_LIMITS, MIN_HEAP_MB, type ParseLimits } from '../../src/parse-limits.js';
import { answering, ENTRY } from '../helpers/map-modules.js';

import { NO_FLAGS, poolInChild } from './parse-pool-child.js';

const BUILT = [
  safePath.resolve(import.meta.dirname, '../../dist/modules/load-map.js'),
  safePath.resolve(import.meta.dirname, '../../dist/modules/map-file.js'),
];
const LENGTH = answering('return text.length;');

/** Lines that give a child `load(pool, source)`, and `mapped(pool, sources, texts)`: one word for each map and text. */
const MAPS = [
  ...BUILT.map((path) => `Object.assign(globalThis, await import(${JSON.stringify(pathToFileURL(path).href)}));`),
  'const load = async (pool, source) => { const files = { read: () => ({ ok: true, text: source, byteLength: 1 }) }; const loaded = await loadMap({ files, runJob: pool.runModuleJob }, { module: docs.entry, parameters: {} }); if (!loaded.ok) throw new Error(loaded.refusal.message); return loaded.map; };',
  "const word = (outcome) => (outcome.state === 'facts' ? outcome.rows.answers[0].value : `${outcome.code}: ${outcome.message}`);",
  'const mapped = async (pool, sources, texts) => { const maps = await Promise.all(sources.map((source) => load(pool, source))); const words = []; for (const text of texts) words.push((await mapFile(pool.runModuleJob, maps, { kind: "raw", text, byteLength: text.length }, { keepPrinted: false })).map(word)); return words; };',
];
const inChild = (body: readonly string[], sources: Readonly<Record<string, string>>): unknown => poolInChild(NO_FLAGS, [...MAPS, ...body], { entry: ENTRY, length: LENGTH, ...sources });
const limits = (tighter: Partial<ParseLimits> = {}): string => JSON.stringify({ ...DEFAULT_PARSE_LIMITS, ...tighter });
const HEAP = 'PARSE_LIMIT_EXCEEDED: The map used more than 128 MiB of memory';

afterEach(() => { vi.unstubAllEnvs(); });

describe('a map on a parse thread', () => {
  it('that exhausts memory, its heap or its buffers, is refused, and the map beside it has its rows', () => {
    const sources = { hoards: answering('const all = []; for (;;) all.push([text, all.length]);'), buffers: answering('const all = []; for (let i = 0; i < 6; i++) all.push(new Uint8Array(2 ** 26).fill(1)); for (;;) all.at(-1);') };
    expect(inChild([`return mapped(openPool(${limits({ heapMb: 128, timeMs: 5000 })}), [docs.hoards, docs.buffers, docs.length], ['a']);`], sources)).toStrictEqual([[HEAP, HEAP, '1']]);
  });

  it("that gives the file's text for every line is told which column is too long, not that memory ran out", () => {
    const whole = answering('').replace('[{ value: String(answer(text)) }]', 'Array.from({ length: 60 }, () => ({ value: text }))');
    expect(inChild([`return mapped(openPool(${limits({ heapMb: 64 })}), [docs.whole, docs.length], ['x'.repeat(500000) + String.fromCodePoint(8212)]);`], { whole }))
      .toStrictEqual([['MAP_FAILED: The returned `answers[0].value` has more than 1024 UTF-16 units', '500001']]);
  });

  it('that asks for one buffer larger than the engine can count throws, and its process stands', () => {
    const one = answering('return new ArrayBuffer(2 ** 40).byteLength;');
    expect(inChild([`return mapped(openPool(${limits()}), [docs.one, docs.length], ['a']);`], { one })).toStrictEqual([['MAP_FAILED: tools/rule.ts:2: It threw an error', '1']]);
  });

  it('that runs out of stack, caught or not, is refused on the thread it leaves standing', () => {
    const deep = 'const f = () => f() + 1;';
    const sources = { thrown: answering(`${deep} return f();`), caught: answering(`${deep} try { return f(); } catch { return 'hidden'; }`) };
    const refused = 'PARSE_LIMIT_EXCEEDED: The map ran out of its 4 MiB of stack: it called itself too deep, or passed too many arguments at once';
    expect(inChild([`const words = await mapped(openPool(${limits()}), [docs.thrown, docs.caught, docs.length], ['a']);`, 'return { words, started: threads.workers.length };'], sources))
      .toStrictEqual({ words: [[refused, refused, '1']], started: 1 });
  });

  it('leaves a thread that has loaded TypeScript fit for the next, at the least heap a pool takes', () => {
    expect(inChild([`const words = await mapped(openPool(${limits({ heapMb: MIN_HEAP_MB })}), [docs.length], ['a', 'bb']);`, 'return { words, started: threads.workers.length };'], {})).toStrictEqual({ words: [['1'], ['2']], started: 1 });
  });

  it('leaves its buffers to be collected before the next', () => {
    const holds = answering('const all = [1, 2, 3].map(() => new Uint8Array(2 ** 26).fill(1)); return all.length;');
    expect(inChild([
      `const pool = openPool(${limits()});`, 'const maps = [await load(pool, docs.holds)]; let collected = false;',
      "threads.workers[0].on('message', ({ reuseCheck }) => { collected ||= typeof reuseCheck?.collectMs === 'number'; });",
      // The engine may collect them of its own accord first, though not every time.
      "for (let file = 0; file < 20 && !collected; file += 1) await mapFile(pool.runModuleJob, maps, { kind: 'raw', text: 'a', byteLength: 1 }, { keepPrinted: false });", 'return collected;',
    ], { holds })).toBe(true);
  });

  it('that leaves a promise to fail leaves its thread standing', () => {
    const late = answering("void (async () => { await null; throw new Error('late'); })(); return text.length;");
    expect(inChild([`const words = await mapped(openPool(${limits()}), [docs.late, docs.length], ['a', 'bb', 'ccc']);`, 'return { words, started: threads.workers.length };'], { late }))
      .toStrictEqual({ words: ['1', '2', '3'].map((length) => ['MAP_FAILED: tools/rule.ts:2: It threw an error', length]), started: 1 });
  });
});

describe('the host a map runs on', () => {
  const PROBES = ['new Date(0).getHours()', "(1234.5).toLocaleString()", "'a'.localeCompare('B')", "['b', 'a', 'B'].sort().join()", 'typeof Date', 'typeof Intl'];
  const tried = PROBES.map((each) => `(() => { try { return String(${each}); } catch (error) { return error.stack; } })()`);
  const probe = answering(`return [${tried.join(', ')}].join('|');`);

  /** On Windows the engine takes the locale from the system, and reads neither variable. */
  const TAKES_LOCALE = process.platform !== 'win32';

  it('shows it no time zone and no locale', () => {
    const under = (zone: string, locale: string): { host: string; words: unknown } => {
      vi.stubEnv('TZ', zone);
      for (const name of ['LC_ALL', 'LANG']) vi.stubEnv(name, locale);
      return inChild([`const words = await mapped(openPool(${limits()}), [docs.probe], ['a']);`, 'return { host: `${new Date(0).getHours()} ${Intl.DateTimeFormat().resolvedOptions().locale}`, words };'], { probe }) as { host: string; words: unknown };
    };
    const [first, second] = [under('Asia/Tokyo', 'tr_TR.UTF-8'), under('America/Lima', 'en_US.UTF-8')];
    expect(first.host).toMatch(TAKES_LOCALE ? /^9 tr/ : /^9 /);
    expect(second.host).toMatch(TAKES_LOCALE ? /^19 en/ : /^19 /);
    expect(first.words).toStrictEqual(second.words);
  });
});
