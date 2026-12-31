/** As `parse-after-overflow.integration.test.ts`, for a question about a name: TypeScript keeps its binder's state in its module too, so the thread it was stopped on is ended. */

import { subscribe, unsubscribe } from 'node:diagnostics_channel';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { LoadedMap } from '../../src/modules/load-map.js';
import { mapFile, type MapOutcome } from '../../src/modules/map-file.js';
import { __closeParkedParseWorkersForTest, type ParsePool } from '../../src/parse-pool.js';
import { dataAnswering, factsOf, loadedAs } from '../helpers/map-modules.js';
import { limitedPools } from '../parse-limit-fixtures.js';

/** It parses, and TypeScript overflows as soon as a map asks what a name in it refers to. */
const UNANSWERABLE = `const a = 1; a${'.b()'.repeat(10_000)};`;
/** Read by a thread whose TypeScript was stopped half way through the names of another file, these are not declared. */
const NAMED = "import { a } from 'm'; a; const inner = 1; inner;";
const ANSWERED = factsOf('1,1,1,1');

/** Each pool has one thread, so its files share it unless it is ended. A parked one would serve the next pool. */
afterEach(__closeParkedParseWorkersForTest);
const pools = limitedPools();
let asks: LoadedMap<'ts'>;
let asksForEver: LoadedMap<'ts'>;
let second: LoadedMap<'ts'>;
let started = 0;
const count = (): void => { started += 1; };
beforeAll(async () => {
  asks = await loadedAs('ts', dataAnswering(`(() => { const said = []; const visit = (node) => { if (file.ts.isIdentifier(node)) said.push(answer(node)); node.forEachChild(visit); };
    const answer = (name) => { try { return String(file.declarationsOf(name)?.length); } catch { return 'caught'; } };
    file.tree.statements.slice(0, 4).forEach(visit); return said.join(); })()`, ['ts']));
  asksForEver = await loadedAs('ts', dataAnswering('(() => { for (;;) file.declarationsOf(file.tree.statements[1].expression); })()', ['ts']));
  second = await loadedAs('ts', dataAnswering("'second'", ['ts']));
  subscribe('worker_threads', count);
});
afterAll(() => { unsubscribe('worker_threads', count); });

const mapped = (pool: ParsePool, text: string, maps: readonly LoadedMap<'ts'>[]): Promise<readonly MapOutcome[]> => mapFile(pool.runModuleJob, maps, { kind: 'ts', text, byteLength: text.length }, { keepPrinted: false });

describe('a thread that was stopped while a map asked about a name', () => {
  it('is replaced after an overflow, which fails the map that asked, though it caught it, and no other', async () => {
    const pool = pools();
    // The fault is not the map's, whose own words are the other's.
    const unanswered = { state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringMatching(/^TypeScript ran out of the map's 1 MiB of stack answering a question about a name: the file is nested too deep/) as unknown };
    expect(await mapped(pool, NAMED, [asks])).toStrictEqual([ANSWERED]);
    started = 0;
    expect(await mapped(pool, UNANSWERABLE, [asks, second])).toMatchObject([unanswered, factsOf('second')]);
    expect(await mapped(pool, NAMED, [asks])).toStrictEqual([ANSWERED]);
    expect(started).toBe(2);
  });

  it('is replaced at its limit of time, and answers the next as before', async () => {
    const pool = pools({ timeMs: 150 });
    started = 0;
    expect(await mapped(pool, NAMED, [asksForEver, asks])).toMatchObject([{ state: 'refused', message: 'Reading the file or mapping it ran longer than 0.15 s' }, ANSWERED]);
    expect(await mapped(pool, NAMED, [asks])).toStrictEqual([ANSWERED]);
    expect(started).toBe(3);
  });
});
