/**
 * `passToStderr`: what a supervised child wrote, on this process's stderr. A reader that is gone is let
 * go, and nothing else is: a write lost for any other reason must never look like a child that said nothing.
 */

import nodeFs from 'node:fs';

import { STANDARD_ERROR } from '@vibe-agent-toolkit/utils/process';
import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { passToStderr } from '../../src/utils/output.js';

const BYTES = Buffer.from('stray\n');
let write: MockInstance<typeof nodeFs.writeSync> | undefined;

afterEach(() => {
  write?.mockRestore();
});

/** Every `writeSync` fails with `code`. */
function failWith(code: string): MockInstance<typeof nodeFs.writeSync> {
  write = vi.spyOn(nodeFs, 'writeSync').mockImplementation(() => {
    throw Object.assign(new Error(`${code}: write`), { code });
  });
  return write;
}

describe('passToStderr', () => {
  it.each(['EPIPE', 'ECONNRESET', 'EOF'])('lets a reader that is gone go (%s)', (code) => {
    const failing = failWith(code);

    expect(() => { passToStderr(BYTES); }).not.toThrow();
    expect(failing.mock.calls.map(([output]) => output)).toEqual([STANDARD_ERROR]);
  });

  it.each(['EIO', 'EBADF', 'ENOSPC'])('throws any other failure (%s)', (code) => {
    failWith(code);

    expect(() => { passToStderr(BYTES); }).toThrow(code);
  });
});
