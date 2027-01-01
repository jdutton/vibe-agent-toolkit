/**
 * A file says the same whatever its thread read before it. TypeScript keeps its parser's state in its module, and a
 * parse that throws leaves it as it stood, so the thread it ran on is ended.
 */

import { subscribe, unsubscribe } from 'node:diagnostics_channel';

import type { MapKind } from '@vibe-agent-toolkit/schema/module-types';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { loadMap, type LoadedMap, reads } from '../../src/modules/load-map.js';
import { mapFile, type MapOutcome } from '../../src/modules/map-file.js';
import { __closeParkedParseWorkersForTest, type ParsePool } from '../../src/parse-pool.js';
import { dataAnswering, ENTRY, factsOf, filesOf } from '../helpers/map-modules.js';
import { limitedPools, sharedPool } from '../parse-limit-fixtures.js';

interface Script { readonly kind: 'ts' | 'js'; readonly text: string }
type Pair = readonly [left: string, first: Script, next: Script];
const DEEP = 100_000;
/** Each first file overflows the parser, and leaves it what misreads the second. */
const PAIRS: readonly [Pair, Pair, Pair] = [
  ['asterisks at the start of a line', { kind: 'js', text: `/** @type {${'('.repeat(DEEP)}a${')'.repeat(DEEP)}} */ x;` }, { kind: 'ts', text: "let area = width\n  * height;\nexport\n  * from './a.js';" }],
  ['where no arrow function stands', { kind: 'ts', text: `(a, b);${'!'.repeat(DEEP)}a;` }, { kind: 'ts', text: '(a, b) => a;' }],
  ['errors in a comment', { kind: 'js', text: `/** @type {{ */ y;${'!'.repeat(DEEP)}a;` }, { kind: 'js', text: 'x;' }],
];
const OVERFLOWING = PAIRS[1][1];
const SMALL: Script = { kind: 'ts', text: 'a;' };

/** Each pool has one thread, so its files share it unless it is ended. A parked one would serve the next pool. */
afterEach(__closeParkedParseWorkersForTest);
const pools = limitedPools();
/** What compiles the maps, and then reads one file after another. */
const shared = sharedPool();
let map: LoadedMap<'ts' | 'js'>;
let second: LoadedMap<'ts' | 'js'>;
let overflows: LoadedMap<'ts' | 'js'>;
let fenced: LoadedMap<'markdown'>;
let asksInFence: LoadedMap<'markdown'>;

const SPELLED = 'tree.statements.map((each) => `${each.getChildren().length} ${each.getText()}`).join()';
const loaded = (body: string, kinds: readonly MapKind[]): ReturnType<typeof loadMap> => loadMap({ files: filesOf({ [ENTRY]: dataAnswering(body, kinds) }), runJob: shared().runModuleJob }, { module: ENTRY, parameters: {} });
async function mapOf(body: string): Promise<LoadedMap<'ts' | 'js'>> {
  const load = await loaded(body, ['ts', 'js']);
  if (!load.ok || !reads(load.map, 'ts') || !reads(load.map, 'js')) throw new Error('It did not load');
  return load.map;
}
/** `asks` is an expression over what the first fence parses to. The map hides what that throws. */
async function mapOfFence(asks: string): Promise<LoadedMap<'markdown'>> {
  const load = await loaded(`(() => { try { const { tree, globalStatus } = file.fences[0].parse(file.fences[0].info); return ${asks}; } catch { return 'hidden'; } })()`, ['markdown']);
  if (!load.ok || !reads(load.map, 'markdown')) throw new Error('It did not load');
  return load.map;
}
let started = 0;
const count = (): void => { started += 1; };
beforeAll(async () => {
  map = await mapOf(`file.${SPELLED}`);
  fenced = await mapOfFence(SPELLED);
  asksInFence = await mapOfFence('globalStatus(tree.statements[0].declarationList.declarations[0].name)');
  second = await mapOf("'second'");
  overflows = await mapOf('(() => { const f = () => f() + 1; return f(); })()');
  subscribe('worker_threads', count);
});
afterAll(() => { unsubscribe('worker_threads', count); });

type Read = (pool: ParsePool, script: Script) => Promise<unknown>;
const mapped = (pool: ParsePool, { kind, text }: Script, maps = [map]): Promise<readonly MapOutcome[]> => mapFile(pool.runModuleJob, maps, { kind, text, byteLength: text.length }, { keepPrinted: false });
const fenceMapped = (pool: ParsePool, { kind, text }: Script, map: LoadedMap<'markdown'>): Promise<readonly MapOutcome[]> => mapFile(pool.runModuleJob, [map], { kind: 'markdown', text: `\`\`\`${kind}\n${text}\n\`\`\`\n`, byteLength: text.length }, { keepPrinted: false });
const inFence: Read = (pool, script) => fenceMapped(pool, script, fenced);
const rows: Read = (pool, { kind, text }) => pool.rowSets({ parser: 'ts', variant: kind, consumers: ['ts'] }, text, text.length, false);
const compiled: Read = (pool, { kind, text }) => pool.runModuleJob({ task: 'compile', path: `tools/rule.${kind}`, content: text }, text.length);
const overflowed = { state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringMatching(/^The map ran out of its 1 MiB of stack: it called itself too deep/) as unknown };
const refused = { state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: 'Reading the file or mapping it ran out of its 1 MiB of stack' };
const refusedFence = { state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringMatching(/^Reading a fence ran out of the map's 1 MiB of stack: its text is nested too deep/) as unknown };
const STACK = { limit: 'stackMb' };

/**
 * The rows meet every state a parser is left in. What ends the thread is the overflow in a job's answer, whatever the state, so each other
 * answer meets one: each case loads TypeScript on a new thread.
 */
describe.each<readonly [string, Read, refusal: unknown, readonly Pair[]]>([
  ['the `ts` rows', rows, STACK, PAIRS],
  ['a map', (pool, script) => mapped(pool, script), [refused], [PAIRS[2]]],
  ['a map of a fence', inFence, [refusedFence], [PAIRS[1]]],
  // It would read the second pair right either way.
  ['the compiler of a module', compiled, { problem: 'It is nested too deep to compile' }, [PAIRS[0]]],
])('after a file that overflowed the stack, %s', (_who, read, refusal, pairs) => {
  const alone = new Map<Script, unknown>();
  beforeAll(async () => { for (const [, , next] of pairs) alone.set(next, await read(shared(), next)); });

  it.each(pairs)('read the next as they do alone, though the parser was left %s', async (_what, first, next) => {
    expect(await read(shared(), first).catch((error: unknown) => error)).toMatchObject(refusal as object);
    expect(await read(shared(), next)).toStrictEqual(alone.get(next));
  });
});

describe('a thread whose job was stopped', () => {
  /** The shared pool, its thread running: what starts after this is a thread in place of that one. */
  const running = async (): Promise<ParsePool> => {
    expect(await mapped(shared(), SMALL, [second])).toStrictEqual([factsOf('second')]);
    started = 0;
    return shared();
  };

  it('is replaced once for a file, however many maps read it, and leaves the jobs behind it to the next', async () => {
    const pool = await running();
    const [first, ...behind] = await Promise.all([mapped(pool, OVERFLOWING, [map, second]), ...Array.from({ length: 4 }, () => mapped(pool, SMALL, [second]))]);
    expect(first).toMatchObject([refused, refused]);
    expect(behind).toStrictEqual(Array.from({ length: 4 }, () => [factsOf('second')]));
    expect(started).toBe(1);
  });

  it('is replaced when a map itself overflowed, and the map beside it keeps its rows', async () => {
    const pool = await running();
    expect(await mapped(pool, SMALL, [overflows, second])).toMatchObject([overflowed, factsOf('second')]);
    expect(await mapped(pool, SMALL, [second])).toStrictEqual([factsOf('second')]);
    expect(started).toBe(1);
  });

  it('is replaced when a name question about a fence overflowed, and the fault is not laid on the map', async () => {
    const pool = await running();
    expect(await fenceMapped(pool, { kind: 'ts', text: `const a = 1; a${'.b()'.repeat(10_000)};` }, asksInFence)).toMatchObject([{ state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringMatching(/^TypeScript ran out of the map's 1 MiB of stack/) as unknown }]);
    expect(await mapped(pool, SMALL, [second])).toStrictEqual([factsOf('second')]);
    expect(started).toBe(1);
  });

  it('is not replaced when the pool is shutting down', async () => {
    const pool = pools();
    started = 0;
    const last = mapped(pool, OVERFLOWING);
    await pool.shutdown();
    expect(await last).toMatchObject([refused]);
    expect(started).toBe(1);
  });
});
