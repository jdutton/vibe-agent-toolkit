/**
 * A stand-in for the supervised checks child, spawned for real by `superviseRun` (the test points
 * `resolveVatBinPath` here). It ignores the supervisor's own flags and acts on its first three
 * arguments: `<mode> <document file> <trigger file>`.
 *
 * - `quick`: writes `early stderr` to stderr, a line to stdout and the document to its report's pipe, then exits 0.
 * - `follow`: writes `early stderr`, waits for `<trigger>`, writes `late stderr`, waits for
 *   `<trigger>.exit`, then publishes the document and exits 0. The supervisor creates the second
 *   trigger only once it has seen `late stderr`, so that line reached it while this process ran.
 * - `grandchild`: starts a grandchild holding this process's stdout, publishes the document and exits
 *   0; the grandchild writes `late stdout` there once `<trigger>` exists. The stdout pipe stays open
 *   after this process exits, so only the post-exit grace decides what was read from it.
 * - `hang`: writes `early stderr` and stays alive until killed.
 *
 * Every wait gives up after a bound, so a broken supervisor fails its test instead of leaking a
 * process.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import { REPORT_OUTPUT, writeOutput } from '@vibe-agent-toolkit/utils/process';

const [mode, documentFile, trigger] = process.argv.slice(2);
const WAIT_BOUND_MS = 8000;
const POLL_MS = 10;
const EARLY = 'early stderr\n';

/** Resolve once `path` exists, or after the bound. */
function waitFor(path) {
  const deadline = Date.now() + WAIT_BOUND_MS;
  return new Promise((resolve) => {
    const look = () => {
      if (existsSync(path) || Date.now() > deadline) resolve();
      else setTimeout(look, POLL_MS);
    };
    look();
  });
}

function publish() {
  writeOutput(REPORT_OUTPUT, readFileSync(documentFile));
}

if (mode === 'quick') {
  process.stderr.write(EARLY);
  process.stdout.write('early stdout\n');
  publish();
} else if (mode === 'follow') {
  process.stderr.write(EARLY);
  await waitFor(trigger);
  process.stderr.write('late stderr\n');
  await waitFor(`${trigger}.exit`);
  publish();
} else if (mode === 'grandchild') {
  // Detached on Windows only: libuv puts every non-detached child in a kill-on-close job object,
  // so the grandchild would die with this process and close the stdout it is here to hold.
  spawn(process.execPath, [process.argv[1], 'grandchild-writer', documentFile, trigger], {
    stdio: ['ignore', 'inherit', 'ignore'],
    detached: process.platform === 'win32',
  }).unref();
  publish();
} else if (mode === 'grandchild-writer') {
  await waitFor(trigger);
  process.stdout.write('late stdout\n');
} else if (mode === 'hang') {
  process.stderr.write(EARLY);
  setTimeout(() => undefined, WAIT_BOUND_MS);
}
