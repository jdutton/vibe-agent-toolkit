/**
 * A module that catches at every level of a call of itself, on a real parse thread, whose heap has an end: what is said
 * is that its stack was full. Each level is asked about with almost no room left, so asking overflows too.
 */

import { describe, expect, it } from 'vitest';

import { mapFile } from '../../src/modules/map-file.js';
import { runReduce } from '../../src/modules/run-reduce.js';
import { REDUCE_CAPS } from '../../src/parse-limits.js';
import { answering, loadedAs } from '../helpers/map-modules.js';
import { failure, loadedReduce, packedFor, reducing, SEEN } from '../helpers/reduce-modules.js';
import { limitedPools } from '../parse-limit-fixtures.js';

const tight = limitedPools();
/** A heap that a loop over what it makes fills in a second. */
const pool = (): ReturnType<typeof tight> => tight({ heapMb: 128, stackMb: 1 });
const FULL = 'ran out of its 1 MiB of stack: it called itself too deep, or passed too many arguments at once';

/** Functions that call themselves for ever and catch in each call. The more a call holds, the less room its `catch` may find. */
const CATCHES: readonly (readonly [what: string, deep: string])[] = [
  ['with no name', 'function deep(n) { try { return deep(n + 1) + 1; } catch { return 0; } }'],
  ['by name', 'function deep(n) { try { return deep(n + 1) + 1; } catch (error) { return String(error).length; } }'],
  ['parts of it', 'function deep(n) { try { return deep(n + 1) + 1; } catch ({ message }) { return message.length; } }'],
  ['to go on', 'function deep(n) { let sum = 0; for (const each of [1, 2]) { try { sum += deep(n + each); } catch { continue; } } return sum; }'],
  ['to throw one of its own', "function deep(n) { try { return deep(n + 1) + 1; } catch (error) { throw new Error('no', { cause: error }); } }"],
  ['with more in each call', 'function deep(n, a = 1, b = 2, c = 3, d = 4, e = 5) { try { return deep(n + 1, b, c, d, e, a) + a + b + c + d + e; } catch { return 0; } }'],
  ['in a callback', 'function deep(n) { return [n].map((each) => { try { return deep(each + 1); } catch { return 0; } })[0]; }'],
  ['what reads as it is asked its name', 'function deep(n) { try { throw { get name() { return deep(n + 1); } }; } catch { return 0; } }'],
];

describe('a full stack caught at every level', () => {
  it.each(CATCHES)('%s is what stops a map', async (_what, deep) => {
    const map = await loadedAs('raw', answering('return deep(0);', deep));
    const outcomes = await mapFile(pool().runModuleJob, [map], { kind: 'raw', text: '', byteLength: 0 }, { keepPrinted: false });
    expect(outcomes).toMatchObject([{ state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: `The map ${FULL}` }]);
  });

  it.each(CATCHES)('%s is what stops a reduce', async (_what, deep) => {
    const reduce = await loadedReduce(reducing('return { seen: [{ said: String(deep(0)) }] };', SEEN, deep));
    const outcome = await runReduce(pool().runModuleJob, reduce, packedFor(reduce, {}), REDUCE_CAPS, { keepPrinted: false });
    expect(outcome).toStrictEqual(failure(`The reduce ${FULL}`));
  });
});
