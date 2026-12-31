/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): the process is ended as it begins to copy
 * its rows out of its private store, which it does without a turn of its event loop. `TEST_COPY_ENDING`
 * is the signal it sends itself, or `exit`. VAT's source gains no knob for this.
 */
import { DatabaseSync } from 'node:sqlite';

import { watchForPrivateStore } from './on-private-store.mjs';

/** No code of VAT's own. */
const EXITED = 70;
const ending = process.env['TEST_COPY_ENDING'];
const hasPrivateStore = watchForPrivateStore();
const prepare = DatabaseSync.prototype.prepare;
let ended = false;
DatabaseSync.prototype.prepare = function prepareOnce(sql, ...rest) {
  if (!ended && hasPrivateStore() && sql.startsWith('ATTACH')) {
    ended = true;
    if (ending === 'exit') process.exit(EXITED);
    process.kill(process.pid, ending);
  }
  return prepare.call(this, sql, ...rest);
};
