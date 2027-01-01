/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): a supervised CHILD starts a process and
 * leaves it running when it ends.
 *
 * - `TEST_LEFT_HOLDS=stdout`: that process holds the child's stdout, and writes one line to it.
 * - `TEST_LEFT_HOLDS=nothing`: it holds none of the child's streams.
 *
 * `TEST_LEFT_FILE` receives that process's pid and, as the child ends, the time it ended. The process
 * ends by itself after `TEST_LEFT_MS`, so a red case leaves nothing behind for long.
 *
 * `detached`, because on Windows a process its parent did not detach is ended with that parent.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.argv.includes('--supervised-by')) {
  const holdsStdout = process.env.TEST_LEFT_HOLDS === 'stdout';
  const script = `${holdsStdout ? "console.log('line from the process left running');" : ''}setTimeout(() => undefined, ${process.env.TEST_LEFT_MS});`;
  const left = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', holdsStdout ? 'inherit' : 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  left.unref();
  const record = (endedAt) => writeFileSync(process.env.TEST_LEFT_FILE, JSON.stringify({ pid: left.pid, endedAt }));
  record(null);
  process.once('exit', () => record(Date.now()));
}
