/**
 * A pipe that takes a litter file's name after the listing is not litter, whatever comes out of it.
 *
 * System tier: the pipe is made by spawning `mkfifo`. POSIX only.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { registerScratchTmpdir, resolveExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { foreignDatabaseEntries } from '../../src/database-directory.js';

const scratch = registerScratchTmpdir('vat-rag-pipe-', { beforeEach, afterEach });

it.skipIf(process.platform === 'win32')('counts a litter file swapped for a pipe as foreign', () => {
  const pipe = safePath.join(scratch(), '.DS_Store');
  execFileSync(resolveExecutable('mkfifo'), [pipe]);
  // Both ends held open, and the signature waiting: a read that opens the pipe ends instead of hanging the test.
  const held = openSync(pipe, 'r+');
  try {
    writeSync(held, Buffer.from([0x00, 0x00, 0x00, 0x01, 0x42, 0x75, 0x64, 0x31]));
    expect(foreignDatabaseEntries(scratch(), [{ name: '.DS_Store', isFile: () => true }])).toEqual(['.DS_Store']);
  } finally {
    closeSync(held);
  }
});
