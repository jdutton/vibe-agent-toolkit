/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): in the SUPERVISING process, every
 * statement the projection store runs once the OVERLAPPED checks child has ended throws a plain
 * `TypeError`. That is no failure the store forgives, so a stored tier the resources phase reads then
 * refuses the whole run, with the child's run still unread.
 *
 * Acts only in a process whose argv does NOT carry `--supervised-by` (a supervisor, never the child it
 * spawns). VAT's source gains no knob for this.
 */
import { syncBuiltinESMExports } from 'node:module';
import sqlite from 'node:sqlite';

import { onOverlappedSpawn } from './overlapped-spawn.mjs';

if (!process.argv.includes('--supervised-by')) {
  let ended = false;
  onOverlappedSpawn((child) => child.once('exit', () => {
    ended = true;
  }));
  const { exec } = sqlite.DatabaseSync.prototype;
  sqlite.DatabaseSync.prototype.exec = function execUntilChildEnds(sql) {
    if (ended) throw new TypeError('test-only: the store failed');
    return exec.call(this, sql);
  };
  syncBuiltinESMExports();
}
