/**
 * The descriptors behind an overlapped run's `stderr.log`. The io module never shows them, so a test
 * that asks whether one is open reads its number from a spy on the default `node:fs` object's
 * `openSync`, the object the io module calls.
 */
import type nodeFs from 'node:fs';

import type { MockInstance } from 'vitest';

/** One open sink's two descriptors. */
export interface SinkDescriptors {
  readonly writeEnd: number;
  readonly readEnd: number;
}

/** Every descriptor `opened` answered for a `stderr.log` opened with `flags`, in order. */
function sinkOpens(opened: MockInstance<typeof nodeFs.openSync>, flags: 'wx' | 'r'): number[] {
  return opened.mock.results.flatMap(({ type, value }, index) => {
    const [path, asked] = opened.mock.calls[index] ?? [];
    return type === 'return' && String(path).endsWith('stderr.log') && asked === flags ? [value as number] : [];
  });
}

/**
 * The descriptors of the one sink opened since `opened` was made.
 *
 * @throws When the spy saw no open, or more than one sink: the caller would then prove nothing
 */
export function sinkDescriptorsOf(opened: MockInstance<typeof nodeFs.openSync>): SinkDescriptors {
  const [writeEnd, ...otherWrites] = sinkOpens(opened, 'wx');
  const [readEnd, ...otherReads] = sinkOpens(opened, 'r');
  if (writeEnd === undefined || readEnd === undefined || otherWrites.length + otherReads.length > 0) {
    throw new Error('expected the openSync spy to have seen exactly one stderr.log opened twice');
  }
  return { writeEnd, readEnd };
}
