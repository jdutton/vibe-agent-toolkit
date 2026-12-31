/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): the process parks once it has
 * opened a private store and its first file there is computed, so a case can end it there:
 * its parse workers get no other. Its event loop keeps turning, so a signal handler still runs.
 *
 * It writes its pid to `TEST_CHILD_PID_FILE` once parked, and kills itself past
 * `TEST_CHILD_MAX_STALL_MS`, so it cannot outlive a red case. VAT's source
 * gains no knob for this.
 */
import fs from 'node:fs';

import { takeJobsOfPrivateStore } from './on-private-store.mjs';

let begun = false;

takeJobsOfPrivateStore((worker, send) => {
  if (begun) return;
  begun = true;
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), Number(process.env['TEST_CHILD_MAX_STALL_MS']));
  worker.once('message', () => fs.writeFileSync(process.env['TEST_CHILD_PID_FILE'], String(process.pid), 'utf-8'));
  send();
});
