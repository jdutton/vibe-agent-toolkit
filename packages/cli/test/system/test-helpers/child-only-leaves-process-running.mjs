/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): a supervised CHILD starts a process and
 * leaves it running when it ends.
 *
 * - `TEST_LEFT_HOLDS=stdout`: that process holds the child's stdout, and writes one line to it.
 * - `TEST_LEFT_HOLDS=nothing`: it holds none of the child's streams.
 *
 * `TEST_LEFT_PID_FILE` receives that process's pid, from the process itself once it has written its
 * line; the child does not end before. The process ends by itself after `TEST_LEFT_MS`, so a red
 * case leaves nothing behind for long.
 *
 * `detached`, because on Windows a process its parent did not detach is ended with that parent.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

/** Ceiling on the child's wait for that process, below the system tier's per-test timeout. */
const MAX_WAIT_MS = 60_000;

if (isMainThread && process.argv.includes('--supervised-by')) {
  const holdsStdout = process.env.TEST_LEFT_HOLDS === 'stdout';
  const pidFile = process.env.TEST_LEFT_PID_FILE;
  const sayLine = holdsStdout ? String.raw`fs.writeSync(1, 'line from the process left running\n');` : '';
  const script = `${sayLine}
    fs.writeFileSync(process.env.TEST_LEFT_PID_FILE, String(process.pid));
    setTimeout(() => undefined, Number(process.env.TEST_LEFT_MS));`;
  spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', holdsStdout ? 'inherit' : 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: '' },
  }).unref();
  process.once('exit', () => {
    const slot = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + MAX_WAIT_MS;
    while (!existsSync(pidFile) && Date.now() < deadline) Atomics.wait(slot, 0, 0, 10);
  });
}
