/** Reduces on the real parse pool and its built worker: whatever one does to its thread, the next has its rows. */

import { describe, expect, it } from 'vitest';

import { runReduce, type ReduceOutcome } from '../../src/modules/run-reduce.js';
import type { PackedRows } from '../../src/modules/sorted-rows.js';
import { REDUCE_CAPS, type ReduceCaps } from '../../src/parse-limits.js';
import type { ParsePool } from '../../src/parse-pool.js';
import { failure, loadedReduce, packedFor, reducing, SEEN } from '../helpers/reduce-modules.js';
import { limitedPools, sharedPool } from '../parse-limit-fixtures.js';

const shared = sharedPool();
const tight = limitedPools();

/** Runs one reduce after another over the same rows, which are packed once. */
async function reduced(pool: ParsePool, bodies: readonly string[], caps: Partial<ReduceCaps> = {}): Promise<ReduceOutcome[]> {
  const outcomes: ReduceOutcome[] = [];
  let rows: PackedRows | undefined;
  for (const body of bodies) {
    const reduce = await loadedReduce(reducing(body, SEEN), shared().runModuleJob);
    rows ??= packedFor(reduce, { needs: [{ path: 'b', line: null, open: 1 }, { path: 'a', line: 2, open: 0 }] });
    outcomes.push(await runReduce(pool.runModuleJob, reduce, rows, { ...REDUCE_CAPS, ...caps }, { keepPrinted: false }));
  }
  return outcomes;
}
const PATHS = "return { seen: [{ said: rows.needs.map(({ path, line, open }) => [path, line, open].join('-')).join() }] };";
const SAID = { state: 'rows', rows: { seen: [{ said: 'a-2-false,b--true' }] } };

describe('a reduce on a parse thread', () => {
  it('has its rows each time they are sent', async () => {
    expect(await reduced(shared(), [PATHS, PATHS])).toMatchObject([SAID, SAID]);
  });

  it('that never returns is stopped at the time limit, and the next has its rows', async () => {
    expect(await reduced(tight({ timeMs: 300 }), ['for (;;);', PATHS])).toMatchObject([failure('The reduce ran longer than 0.3 s', { code: 'RUN_INCOMPLETE' }), SAID]);
  });

  it('that ends its thread is refused for this run alone, and the next has its rows', async () => {
    const trap = '(() => { const p = (async () => { throw 1; })(); Object.setPrototypeOf(p, new Proxy({}, { get() { throw 1; }, getPrototypeOf() { throw 1; } })); })(); return { seen: [] };';
    expect(await reduced(shared(), [trap, PATHS])).toMatchObject([failure('The thread that ran it died', { code: 'RUN_INCOMPLETE' }), SAID]);
  });

  it('fails when a promise it left does', async () => {
    expect(await reduced(shared(), ["(async () => { await null; throw new Error('late'); })(); return { seen: [] };", PATHS])).toMatchObject([{ state: 'failed', code: 'INPUT_UNREADABLE', thrown: 'Error: late' }, SAID]);
  });

  it('may return more than a file of the pool may, to its own caps', async () => {
    const many = "return { seen: Array(1001).fill({ said: 'x'.repeat(300) }) };";
    expect(await reduced(shared(), [many])).toMatchObject([{ state: 'rows' }]);
    expect(await reduced(shared(), [many], { outputRows: 1000 })).toStrictEqual([failure('The reduce returned 1001 rows, and may return at most 1000')]);
  });
});
