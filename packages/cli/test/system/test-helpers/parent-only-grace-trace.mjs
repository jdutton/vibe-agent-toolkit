/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): the SUPERVISING process records the one
 * wait it gives an ended child's outputs: `started` as that timer is set, `fired` if it runs out.
 *
 * - `TEST_GRACE_MS`: the wait's length in the source, which tells its timer from any other.
 * - `TEST_GRACE_TRACE_FILE`: where the two are appended.
 * - `TEST_GRACE_RUNS_MS`: how long it waits instead, so no case depends on the machine's speed. A
 *   case whose wait must run out gives 0: it then runs out a number of event-loop turns later, each of
 *   which reads what the child's outputs hold. One whose wait must not gives far more than the source.
 *
 * Acts only in a process whose argv does NOT carry `--supervised-by` (a supervisor, never the child it
 * spawns). VAT's source gains no knob for this.
 */
import { appendFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

/** Turns enough to read far more than a pipe holds. */
const TURNS = 50;

if (isMainThread && !process.argv.includes('--supervised-by')) {
  const graceMs = Number(process.env.TEST_GRACE_MS);
  const runsMs = Number(process.env.TEST_GRACE_RUNS_MS);
  const note = (what) => appendFileSync(process.env.TEST_GRACE_TRACE_FILE, `${what}\n`);
  const afterTurns = (left, done) => {
    if (left === 0) done();
    else setImmediate(afterTurns, left - 1, done);
  };
  const setTimer = globalThis.setTimeout;
  const recording = (callback, ms, ...args) => {
    if (ms !== graceMs) return setTimer(callback, ms, ...args);
    note('started');
    const fire = () => {
      note('fired');
      callback(...args);
    };
    return runsMs === 0 ? setTimer(afterTurns, 0, TURNS, fire) : setTimer(fire, runsMs);
  };
  globalThis.setTimeout = Object.defineProperties(recording, Object.getOwnPropertyDescriptors(setTimer));
}
