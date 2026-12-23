import { describe, expect, it } from 'vitest';

import { refuseUnlessNamed } from '../src/special-file.js';

const FILE = '/tree/notes.md';
const REPLACED = { code: 'EBUSY', path: FILE };

const opened = (ino: bigint) => ({ dev: 7n, ino });
const named = (ino: bigint, isLink = false) => ({ ...opened(ino), isSymbolicLink: () => isLink });

describe('refuseUnlessNamed', () => {
  it('accepts the very file the name leads to', () => {
    expect(() => refuseUnlessNamed(opened(41n), named(41n), FILE)).not.toThrow();
  });

  it('refuses another file', () => {
    expect(() => refuseUnlessNamed(opened(41n), named(42n), FILE)).toThrow(expect.objectContaining(REPLACED));
  });

  // The open file may be one a link led to, on a volume of an attacker's choosing: its 0 excuses nothing.
  it('refuses a file without an id where the name has one', () => {
    expect(() => refuseUnlessNamed(opened(0n), named(41n), FILE)).toThrow(expect.objectContaining(REPLACED));
  });

  // FAT and some network volumes answer 0 for "no id", and need not answer it to both questions.
  it.each([
    { from: 'the name', open: 41n, name: 0n },
    { from: 'both', open: 0n, name: 0n },
  ])('accepts a file when no id comes from $from', ({ open, name }) => {
    expect(() => refuseUnlessNamed(opened(open), named(name), FILE)).not.toThrow();
  });

  it('refuses a link even when there are no ids to compare', () => {
    expect(() => refuseUnlessNamed(opened(0n), named(0n, true), FILE)).toThrow(expect.objectContaining({ code: 'EFTYPE', path: FILE }));
  });
});
