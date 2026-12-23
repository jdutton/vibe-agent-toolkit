/**
 * A file read as text is given up at the most bytes one string can hold, here made small: the real one is half a gigabyte.
 */
import type * as NodeBuffer from 'node:buffer';
import { writeFileSync } from 'node:fs';

import { afterAll, expect, it, vi } from 'vitest';

import { safePath } from '../src/path-core.js';
import { tempDirTracker } from '../src/testing/temp-dir.js';

const LIMIT = vi.hoisted(() => 1024);

vi.mock('node:buffer', async (importOriginal) => {
  const original = await importOriginal<typeof NodeBuffer>();
  return { ...original, constants: { ...original.constants, MAX_STRING_LENGTH: LIMIT } };
});

const scratch = tempDirTracker('text-read-limit-');
afterAll(() => { scratch.cleanupAll(); });

it('reads a file of that many bytes and gives up one of a byte more', async () => {
  const { readFileForText } = await import('../src/io.js');
  const { TextTooLargeError } = await import('../src/text-content.js');
  const file = safePath.join(scratch.create(), 'settings.json');
  writeFileSync(file, 'a'.repeat(LIMIT));
  expect((await readFileForText(file)).byteLength).toBe(LIMIT);
  writeFileSync(file, 'a'.repeat(LIMIT + 1));
  await expect(readFileForText(file)).rejects.toMatchObject({ code: TextTooLargeError.code });
});
