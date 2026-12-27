import { describe, expect, it } from 'vitest';

import { linkTargetRealization } from '../src/projection/contributors/filesystem-extent.js';

const PLAIN = 'docs/plain.md';

describe('linkTargetRealization — does the target reach a realized row on THIS host?', () => {
  // Pure over an injected real path, so both answers are exercised on every
  // platform: over a real link (`integration/symlink-host-resolution`) a host takes only one arm.
  const realized = new Set([PLAIN]);
  const NONE = (): undefined => undefined;
  const NOT_A_LINK = (): boolean => false;

  it('answers "realized" for a byte-exact target, without asking the filesystem', () => {
    const asking = (): string => {
      throw new Error('the filesystem must not be asked when the set already holds the target');
    };

    expect(linkTargetRealization(PLAIN, realized, asking, NOT_A_LINK)).toEqual({ kind: 'realized' });
  });

  it('answers "unrealized" when nothing realizes the target and the host resolves nothing', () => {
    expect(linkTargetRealization('docs/gone.md', realized, NONE, NOT_A_LINK)).toEqual({ kind: 'unrealized' });
  });

  it('⭐ answers "realized-as" when the host resolves the target to a realized CASE variant', () => {
    // The defect: `foo.md -> docs/Plain.md` beside a realized `docs/plain.md`
    // resolves on macOS and Windows and was reported "not realized" because the
    // set was asked with the author's exact spelling.
    expect(linkTargetRealization('docs/Plain.md', realized, () => PLAIN, NOT_A_LINK))
      .toEqual({ kind: 'realized-as', path: PLAIN });
  });

  it('accepts a Unicode NORMALIZATION variant for the same reason', () => {
    const composed = 'docs/café.md';
    const decomposed = 'docs/café.md';

    expect(linkTargetRealization(decomposed, new Set([composed]), () => composed, NOT_A_LINK))
      .toEqual({ kind: 'realized-as', path: composed });
  });

  it('⛔ refuses a resolution that is a DIFFERENT file, not a respelling', () => {
    // A link chain can resolve somewhere else entirely. Saying the named target
    // is realized would then be a lie about a path the message quotes.
    expect(linkTargetRealization('docs/other.md', realized, () => PLAIN, NOT_A_LINK))
      .toEqual({ kind: 'unrealized' });
  });

  it('⛔ refuses a case variant that is ITSELF a link — a case-sensitive host followed a chain', () => {
    // `a.md -> docs/Plain.md` where `docs/Plain.md` is its own link to the
    // realized `docs/plain.md`: on a byte-exact filesystem the host resolves the
    // chain to a case variant, and "breaks on a byte-exact filesystem" would be
    // false — it opens there too, through a link VAT does not realize.
    expect(linkTargetRealization('docs/Plain.md', realized, () => PLAIN, () => true))
      .toEqual({ kind: 'unrealized' });
  });

  it('refuses a resolution the projection does not realize either', () => {
    expect(linkTargetRealization('docs/PLAIN.md', new Set(), () => PLAIN, NOT_A_LINK))
      .toEqual({ kind: 'unrealized' });
  });
});
