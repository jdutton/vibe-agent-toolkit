/**
 * A synchronous open of a named pipe never waits on a writer: a reader refuses the pipe, and the
 * probe that only opens and closes says it opens. Each in its own process, ended from
 * here when it hangs: a synchronous open that blocks would hold the runner, and its deadline, too.
 *
 * System tier: the fixture is a real FIFO, made by spawning `mkfifo`. POSIX only.
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { safePath } from '../../src/path-core.js';

import { setupFifoSuite } from './fifo-race.js';

const FS = pathToFileURL(safePath.resolve(import.meta.dirname, '../../dist/io/fs/primitives.js')).href;
/** Far past any start of `node`; only an open that blocks reaches it. */
const HANG_MS = 30_000;

describe.skipIf(process.platform === 'win32')('a named pipe opened synchronously', () => {
  const { fifo } = setupFifoSuite('open-special-', 'pipe');

  it.each([
    { open: 'openForReadingNoFollowSync', says: 'is refused as no regular file, naming it', answer: (): unknown => ({ code: 'EFTYPE', path: fifo() }) },
    { open: 'openOnceSync', says: 'opens', answer: (): unknown => 'opened' },
  ])('$says, by $open, with no writer in sight', ({ open, answer }) => {
    const script = `
      const { ${open} } = await import(${JSON.stringify(FS)});
      let said = 'opened';
      try { ${open}(${JSON.stringify(fifo())}); } catch ({ code, path }) { said = { code, path }; }
      console.log(JSON.stringify(said));`;
    const { status, stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: HANG_MS });
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual(answer());
  });
});
