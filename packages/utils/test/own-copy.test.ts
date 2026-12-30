import { describe, expect, it } from 'vitest';

import { ownCopy } from '../src/own-copy.js';

describe('ownCopy', () => {
  it.each([
    ['nothing', ''],
    ['plain text', './docs/a-long-folder-name/file.md'],
    ['quotes, a backslash and controls', '"a"\\b\n\u0000\u2028'],
    ['text past Latin-1', 'caf\u00E9 \u{1F600} \u6587'],
    ['half of a surrogate pair, as a cut can leave it', 'a\uD83D'],
  ])('gives %s back unchanged', (_what, text) => {
    expect(ownCopy(text)).toBe(text);
  });
});
