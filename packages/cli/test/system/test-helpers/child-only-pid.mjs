/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): a supervised CHILD writes its pid to
 * `TEST_CHILD_PID_FILE` as it starts, so a case can end it.
 *
 * Acts only in the process whose argv carries `--supervised-by` (the supervised child). VAT's source
 * gains no knob for this.
 */
import { writeFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.argv.includes('--supervised-by')) writeFileSync(process.env.TEST_CHILD_PID_FILE, String(process.pid));
