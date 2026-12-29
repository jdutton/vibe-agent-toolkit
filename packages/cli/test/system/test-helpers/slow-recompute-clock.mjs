/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): each file a supervised run computes
 * again, into its private store, takes `TEST_FILE_MS` on its supervisor's clock, and next to nothing
 * in real time.
 *
 * The two processes keep in step through files under `TEST_STEP_DIR`, so no case depends on how fast
 * the machine is:
 *
 * - the child hands its workers one file at a time once the private store's directory exists. Before
 *   each it appends a byte to `started`, and waits for the supervisor to have judged a poll at the
 *   clock that byte stands for;
 * - the supervisor's `performance.now()` runs `TEST_FILE_MS` ahead for each byte in `started`, as of
 *   its last look at the progress log. It writes the count to `judged` after {@link POLLS_TO_JUDGE}
 *   more looks: the first poll after a jump of the clock is a late one, which kills nothing. It exits
 *   {@link CLOCK_UNREAD} when the supervisor read no clock between them: this one then bounds nothing.
 *
 * `syncBuiltinESMExports()` makes the ESM bindings the CLI imports see the patches. VAT's source
 * gains no knob for this.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

import { takeJobsOfPrivateStore } from './on-private-store.mjs';

/** Looks at the log with the clock still, after which the watchdog has judged the silence before them. */
const POLLS_TO_JUDGE = 3;
/** The exit code of a supervisor whose watchdog does not read this clock. */
const CLOCK_UNREAD = 70;

const steps = process.env['TEST_STEP_DIR'];
const fileMs = Number(process.env['TEST_FILE_MS']);
if (steps === undefined || !Number.isFinite(fileMs) || fileMs <= 0) throw new Error('slow-recompute-clock.mjs needs TEST_STEP_DIR and TEST_FILE_MS');
const started = `${steps}/started`;
const judged = `${steps}/judged`;
const stat = fs.statSync;
const sizeOf = (path) => stat(path, { throwIfNoEntry: false })?.size ?? 0;

if (process.argv.includes('--supervised-by')) {
  const judgedPast = (count) => new Promise((resolve) => {
    const look = setInterval(() => {
      if (sizeOf(judged) < count) return;
      clearInterval(look);
      resolve();
    }, 5);
  });
  let last = Promise.resolve();
  takeJobsOfPrivateStore((worker, send) => {
    last = last.then(async () => {
      fs.appendFileSync(started, '.');
      await judgedPast(sizeOf(started));
      const answered = new Promise((resolve) => worker.once('message', resolve));
      send();
      await answered;
    });
  });
} else {
  let count = 0;
  let looks = 0;
  let readings = 0;
  const now = performance.now.bind(performance);
  performance.now = () => {
    readings += 1;
    return now() + count * fileMs;
  };
  fs.statSync = (path, ...rest) => {
    if (String(path).endsWith('progress.jsonl')) {
      const files = sizeOf(started);
      const jumped = files !== count;
      looks = jumped ? 0 : looks + 1;
      if (jumped) readings = 0;
      count = files;
      if (looks === POLLS_TO_JUDGE && readings < POLLS_TO_JUDGE) process.exit(CLOCK_UNREAD);
      if (looks === POLLS_TO_JUDGE) fs.writeFileSync(judged, '.'.repeat(count));
    }
    return stat(path, ...rest);
  };
}
syncBuiltinESMExports();
