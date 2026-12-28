/**
 * The lock file: who may hold it together, and that a holder's end, however it ends, frees it.
 * A holder in another process is a real one: SQLite arbitrates two connections of one process itself.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, statSync } from 'node:fs';

import { afterEach, beforeEach, expect, it, onTestFinished } from 'vitest';

import { safePath } from '../../src/path-core.js';
import { holdSqliteLock, isSqliteContended, sqlitePrimaryResultCode } from '../../src/sqlite.js';
import { NODE_EXECUTABLE } from '../../src/testing/executables.js';
import { hostileTreePerTest } from '../../src/testing/hostile-tree.js';

const hostile = hostileTreePerTest('sqlite-lock-');
beforeEach(() => {
  hostile.plant();
});
afterEach(() => {
  hostile.clear();
});

const lockPath = (): string => safePath.join(hostile.tree().root, 'locks.db');
const hold = (as: 'alone' | 'shared'): ReturnType<typeof holdSqliteLock> => holdSqliteLock('vatState', lockPath(), as, 0);

/** What `work` threw. */
function thrownBy(work: () => { close: () => void }): unknown {
  try {
    work().close();
    return undefined;
  } catch (error) {
    return error;
  }
}

it('is held by any number together, or by one alone', () => {
  const [one, other] = [hold('shared'), hold('shared')];
  expect(isSqliteContended(thrownBy(() => hold('alone')))).toBe(true);
  one.close();
  other.close();

  const alone = hold('alone');
  expect(isSqliteContended(thrownBy(() => hold('alone')))).toBe(true);
  expect(isSqliteContended(thrownBy(() => hold('shared')))).toBe(true);
  alone.close();
  hold('shared').close();
});

it('leaves the file empty, and nothing beside it', () => {
  const before = readdirSync(hostile.tree().root);
  hold('alone').close();
  expect(readdirSync(hostile.tree().root).filter((name) => !before.includes(name))).toEqual(['locks.db']);
  expect(statSync(lockPath()).size).toBe(0);
});

it('a path that is no file is refused, and is not contention', () => {
  const refused = thrownBy(() => holdSqliteLock('vatState', hostile.tree().root, 'alone', 0));
  expect(sqlitePrimaryResultCode(refused)).toBe(14);
  expect(isSqliteContended(refused)).toBe(false);
});

it('is free the moment a process that held it is killed', async () => {
  const child = spawn(NODE_EXECUTABLE, [
    '--input-type=module', '-e',
    `import { holdSqliteLock } from '@vibe-agent-toolkit/utils/sqlite';
     globalThis.held = holdSqliteLock('vatState', process.argv[1], 'alone', 0);
     process.stdout.write('held');
     setInterval(() => {}, 1000);`,
    lockPath(),
  ], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] });
  onTestFinished(() => { child.kill('SIGKILL'); });
  await Promise.race([once(child.stdout, 'data'), once(child, 'close')]);
  expect(isSqliteContended(thrownBy(() => hold('alone')))).toBe(true);

  child.kill('SIGKILL');
  await once(child, 'close');
  hold('alone').close();
});
