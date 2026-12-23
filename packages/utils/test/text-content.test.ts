/**
 * The canonical content-decoding seam, exercised over raw bytes.
 *
 * `decodeTextContent` is a `utils` primitive rather than a `resources` one, and
 * this suite is where that placement is paid for: nothing here needs a content
 * key, a parse cache or a projection. The end-to-end proof that the projection
 * consumes it lives in `packages/resources/test/system/git-hostile-config
 * .system.test.ts`.
 *
 * Every case here is expressed as the bytes a file would hold, never as a string
 * this test decoded for itself: a case authored as `Buffer.from(s, 'utf16le')`
 * asserted against `buf.toString('utf16le')` would pass whatever
 * `decodeTextContent` did, which is the failure mode a decoder suite is most
 * prone to.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { normalizedTmpdir } from '../src/io/fs/path-io.js';
import { readTextContent, readTextContentSync } from '../src/io/fs/text-file.js';
import { safePath } from '../src/path.js';
import { decodeTextContent, decodeUtf8Exactly, parseShippedJson, plainUtf8Problem, type TextEncoding } from '../src/text-content.js';

/** One heading and one link — enough that a wrong decode cannot parse as markdown. */
const DOC = '# Doc\n\n[b](./b.md)\n';

/** U+FEFF, as a string. Written as an escape: a literal BOM in source is invisible. */
const ZERO_WIDTH_NO_BREAK_SPACE = '\u{FEFF}';

/** U+FFFD, as a string. Written as an escape for the same reason. */
const REPLACEMENT = '\u{FFFD}';

/** U+0000, as a string. A literal NUL in source makes git treat the file as binary. */
const NUL = '\u{0}';

/** Every encoding the seam recognises, and the BOM that announces it. */
const BOM: Record<TextEncoding, readonly number[]> = {
  'utf-8': [0xef, 0xbb, 0xbf],
  'utf-16le': [0xff, 0xfe],
  'utf-16be': [0xfe, 0xff],
  'utf-32le': [0xff, 0xfe, 0x00, 0x00],
  'utf-32be': [0x00, 0x00, 0xfe, 0xff],
};

/** Every encoding the seam recognises, for `it.each` and cross-encoding loops. */
const ALL_ENCODINGS: readonly TextEncoding[] = [
  'utf-8',
  'utf-16le',
  'utf-16be',
  'utf-32le',
  'utf-32be',
];

/** Byte-swap every 16-bit unit — LE bytes become BE bytes. */
function swap16(source: Buffer): Buffer {
  const out = Buffer.from(source);
  out.swap16();
  return out;
}

/** Encode `text` as UTF-32, one 4-byte unit per code point. */
function utf32(text: string, littleEndian: boolean): Buffer {
  const points = [...text];
  const out = Buffer.alloc(points.length * 4);
  for (const [index, point] of points.entries()) {
    out.writeUInt32LE(point.codePointAt(0) ?? 0, index * 4);
  }
  if (!littleEndian) out.swap32();
  return out;
}

/** Encode `text` in `encoding`, with no BOM. */
function body(text: string, encoding: TextEncoding): Buffer {
  switch (encoding) {
    case 'utf-8': {
      return Buffer.from(text, 'utf-8');
    }
    case 'utf-16le': {
      return Buffer.from(text, 'utf16le');
    }
    case 'utf-16be': {
      return swap16(Buffer.from(text, 'utf16le'));
    }
    case 'utf-32le':
    case 'utf-32be': {
      return utf32(text, encoding === 'utf-32le');
    }
  }
}

/** Encode `text` in `encoding`, with the matching BOM in front. */
function withBom(text: string, encoding: TextEncoding): Buffer {
  return Buffer.concat([Buffer.from(BOM[encoding]), body(text, encoding)]);
}

/** One little-endian 32-bit unit. */
function u32le(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value, 0);
  return out;
}

describe('decodeTextContent — what a BOM makes a fact', () => {
  it.each(ALL_ENCODINGS)(
    'decodes a %s document announced by its BOM, and strips the BOM',
    (encoding) => {
      const decoded = decodeTextContent(withBom(DOC, encoding));
      expect(decoded.text).toBe(DOC);
      expect(decoded.encoding).toBe(encoding);
      expect(decoded.encodingSource).toBe('bom');
      // The BOM must not survive into the content: a leading U+FEFF stops
      // `# Doc` from parsing as a heading at all.
      expect(decoded.text.startsWith(ZERO_WIDTH_NO_BREAK_SPACE)).toBe(false);
      expect(decoded.text.startsWith('# ')).toBe(true);
    },
  );

  it('reads a UTF-32LE BOM as UTF-32 and not as the UTF-16LE BOM it starts with', () => {
    // The UTF-32LE BOM `ff fe 00 00` STARTS WITH the UTF-16LE BOM `ff fe`.
    // Testing the two-byte BOM first decodes every UTF-32LE document as
    // NUL-interleaved UTF-16 — the same class of bug as decoding UTF-16 as
    // UTF-8, one encoding further down.
    const bytes = withBom(DOC, 'utf-32le');
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    expect(decodeTextContent(bytes).encoding).toBe('utf-32le');
    expect(decodeTextContent(bytes).text).toBe(DOC);
  });

  it('reads a UTF-32BE document whose first bytes are NUL', () => {
    // `00 00 fe ff`. A leading NUL is exactly what the projection's binary
    // sniff keys on, so this is the one BOM whose document would otherwise be
    // refused as binary before anything looked at it.
    const bytes = withBom(DOC, 'utf-32be');
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0x00, 0x00]));
    expect(decodeTextContent(bytes).text).toBe(DOC);
    expect(decodeTextContent(bytes).text).not.toContain(NUL);
  });

  it('carries astral code points through every BOM-announced encoding', () => {
    // A surrogate pair in UTF-16, a single unit in UTF-32 — the case that
    // separates a real conversion from a byte shuffle.
    const astral = 'a\u{1F600}b';
    for (const encoding of ALL_ENCODINGS) {
      expect(decodeTextContent(withBom(astral, encoding)).text, encoding).toBe(astral);
    }
  });
});

describe('decodeTextContent — what it assumes when nothing says', () => {
  it('assumes UTF-8 for BOM-less bytes, and says so', () => {
    const decoded = decodeTextContent(Buffer.from(DOC, 'utf-8'));
    expect(decoded.text).toBe(DOC);
    expect(decoded.encoding).toBe('utf-8');
    expect(decoded.encodingSource).toBe('assumed');
  });

  it('decodes an empty file to an empty string, not to a failure', () => {
    const decoded = decodeTextContent(new Uint8Array());
    expect(decoded.text).toBe('');
    expect(decoded.encoding).toBe('utf-8');
    expect(decoded.encodingSource).toBe('assumed');
  });

  it('does NOT detect BOM-less UTF-16 — a recorded limitation, pinned so it cannot be claimed', () => {
    // BOM-less UTF-16 is undecidable from bytes alone: the same byte string is
    // a legal, different UTF-8 document. This asserts the LIMITATION, so a
    // later heuristic has to change a test that states what it gives up.
    const decoded = decodeTextContent(body(DOC, 'utf-16le'));
    expect(decoded.encoding).toBe('utf-8');
    expect(decoded.encodingSource).toBe('assumed');
    expect(decoded.text).toContain(NUL);
  });

  it('replaces malformed UTF-8 rather than guessing a latin charset', () => {
    // Deliberately NOT a windows-1252 fallback. "These bytes are not UTF-8" is
    // a fact, but "therefore they are latin-1" is a guess, and it is equally
    // consistent with a UTF-8 document carrying one corrupt byte. All three
    // decode to U+FFFD, which is why the content KEY is over raw bytes.
    for (const invalid of [[0xc2], [0xe2, 0x82], [0xff]]) {
      const decoded = decodeTextContent(Uint8Array.from(invalid));
      expect(decoded.text).toBe(REPLACEMENT);
      // The substitution is COUNTED, not merely performed — the whole point of
      // the column downstream.
      expect(decoded.replacementCharacters).toBe(1);
    }
  });

  it('keeps a lone trailing byte from derailing a UTF-32 decode', () => {
    const truncated = Buffer.concat([withBom('ab', 'utf-32le'), Buffer.from([0x41])]);
    const decoded = decodeTextContent(truncated);
    expect(decoded.encoding).toBe('utf-32le');
    expect(decoded.text).toBe(`ab${REPLACEMENT}`);
  });

  it('replaces a UTF-32 unit that is not a Unicode scalar value', () => {
    // 0x110000 is past the last code point; 0xD800 is a lone surrogate. Both
    // throw out of `String.fromCodePoint`, which must not be how a corrupt
    // document surfaces.
    const bytes = Buffer.concat([
      Buffer.from(BOM['utf-32le']),
      u32le(0x41),
      u32le(0x11_0000),
      u32le(0xd800),
      u32le(0x42),
    ]);
    expect(decodeTextContent(bytes).text).toBe(`A${REPLACEMENT}${REPLACEMENT}B`);
  });

  it('decodes a document longer than one fromCodePoint call can take', () => {
    // The UTF-32 path builds code points and spreads them into
    // `String.fromCodePoint`, which blows the argument limit somewhere in the
    // tens of thousands. A chunked implementation is the only one that survives
    // this, and nothing smaller than a real document would notice.
    const long = 'x'.repeat(300_000);
    expect(decodeTextContent(withBom(long, 'utf-32le')).text).toBe(long);
  });
});

describe('decodeTextContent — what the replacement count proves', () => {
  it('reports zero for a clean decode, on real content rather than on nothing', () => {
    // The positive control is the point: `replacementCharacters === 0` is
    // trivially satisfiable by decoding an empty buffer, so this asserts the
    // document actually came through alongside the zero.
    const decoded = decodeTextContent(Buffer.from(DOC, 'utf-8'));
    expect(decoded.replacementCharacters).toBe(0);
    expect(decoded.text).toBe(DOC);
    expect(decoded.encodingSource).toBe('assumed');
  });

  it.each(ALL_ENCODINGS)('reports zero for a well-formed %s document', (encoding) => {
    const decoded = decodeTextContent(withBom(DOC, encoding));
    expect(decoded.replacementCharacters).toBe(0);
    expect(decoded.text).toBe(DOC);
  });

  it('does NOT accuse a document that legitimately contains U+FFFD', () => {
    // The reason the decode is attempted in FATAL mode first rather than scanned
    // afterwards. These bytes are valid UTF-8 whose content happens to be a
    // replacement character, so nothing was replaced — a bare scan would report
    // 2 and blame the decoder for the author's own text.
    const authored = `before ${REPLACEMENT}${REPLACEMENT} after`;
    const decoded = decodeTextContent(Buffer.from(authored, 'utf-8'));
    expect(decoded.replacementCharacters).toBe(0);
    expect(decoded.text).toBe(authored);
    // Positive control: the U+FFFDs really are in the string being judged.
    expect(decoded.text).toContain(REPLACEMENT);
  });

  it('counts every substitution in a windows-1252 document read as UTF-8', () => {
    // The realistic mis-decode: `café ± 3° — naïve` as a legacy Windows editor
    // writes it. Spelled as BYTES, per this suite's rule — and it has to be,
    // since `0x97` (em dash) is a windows-1252 assignment that latin-1 does not
    // share and no JS string encoder will produce. Every one of the five high
    // bytes is invalid UTF-8 standing alone, so each becomes one U+FFFD, and the
    // count is what tells a corpus owner how much of this file is garbage.
    const windows1252 = Uint8Array.from([
      0x63, 0x61, 0x66, 0xe9, 0x20, // caf<e9>
      0xb1, 0x20, 0x33, 0xb0, 0x20, // <b1> 3<b0>
      0x97, 0x20, // <97>
      0x6e, 0x61, 0xef, 0x76, 0x65, // na<ef>ve
    ]);
    const decoded = decodeTextContent(windows1252);
    expect(decoded.encoding).toBe('utf-8');
    expect(decoded.encodingSource).toBe('assumed');
    expect(decoded.replacementCharacters).toBe(5);
    // Self-consistency: the count is a count OF THIS STRING, not a tally kept
    // somewhere else that could drift from it.
    expect(decoded.text.split(REPLACEMENT).length - 1).toBe(decoded.replacementCharacters);
  });

  it('counts the substitutions a UTF-32 decode makes, without a second pass', () => {
    const bytes = Buffer.concat([
      Buffer.from(BOM['utf-32le']),
      u32le(0x41),
      u32le(0x11_0000),
      u32le(0xd800),
      u32le(0x42),
    ]);
    const decoded = decodeTextContent(bytes);
    expect(decoded.text).toBe(`A${REPLACEMENT}${REPLACEMENT}B`);
    expect(decoded.replacementCharacters).toBe(2);
  });

  it('counts a lone trailing byte that cannot form a UTF-32 unit', () => {
    const truncated = Buffer.concat([withBom('ab', 'utf-32le'), Buffer.from([0x41])]);
    expect(decodeTextContent(truncated).replacementCharacters).toBe(1);
  });

  it('cannot detect BOM-less UTF-16 — it decodes cleanly and reports zero', () => {
    // Stated, not hidden. Every NUL byte is a VALID UTF-8 encoding of U+0000, so
    // a BOM-less UTF-16 document is not malformed UTF-8 and produces no
    // substitutions at all. `replacementCharacters` proves a wrong encoding
    // only when the wrong encoding rejects the bytes; the sibling signal for
    // this case is the NULs themselves, which `looksBinary` in
    // `@vibe-agent-toolkit/resources` keys on.
    const decoded = decodeTextContent(body(DOC, 'utf-16le'));
    expect(decoded.replacementCharacters).toBe(0);
    expect(decoded.text).toContain(NUL);
  });
});

/** Temp directory the disk-backed cases plant fixtures in. */
let dir = '';

/** Write `bytes` to a fresh file under {@link dir} and hand back its path. */
function plant(name: string, bytes: Buffer): string {
  const file = safePath.join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

describe('readTextContent reads through the same seam', () => {
  beforeAll(() => {
    dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-text-content-'));
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('decodes a UTF-16BE file from disk, asynchronously', async () => {
    const decoded = await readTextContent(plant('be.md', withBom(DOC, 'utf-16be')));
    expect(decoded.text).toBe(DOC);
    expect(decoded.encoding).toBe('utf-16be');
  });

  it('decodes a UTF-16LE file from disk, synchronously', () => {
    const decoded = readTextContentSync(plant('le.md', withBom(DOC, 'utf-16le')));
    expect(decoded.text).toBe(DOC);
    expect(decoded.encoding).toBe('utf-16le');
  });

  it('agrees with decodeTextContent on the same bytes, both ways', async () => {
    // The readers must be the seam plus a `readFile`, never a second decoder.
    const bytes = withBom(DOC, 'utf-32be');
    const file = plant('agree.md', bytes);
    const direct = decodeTextContent(bytes);
    expect(await readTextContent(file)).toEqual(direct);
    expect(readTextContentSync(file)).toEqual(direct);
  });
});

describe('decodeUtf8Exactly', () => {
  it.for([
    { name: 'ASCII', bytes: [0x61, 0x2e, 0x6d, 0x64], text: 'a.md' },
    { name: 'a two-byte character', bytes: [0xc3, 0xa9], text: 'é' },
    { name: 'a literal U+FFFD', bytes: [0xef, 0xbf, 0xbd], text: '�' },
    // A UTF-8 BOM is a character of the name, never a signature to strip.
    { name: 'a leading UTF-8 BOM', bytes: [0xef, 0xbb, 0xbf, 0x61], text: `${String.fromCodePoint(0xfe_ff)}a` },
    // A UTF-16 BOM is not UTF-8, never a reason to decode as UTF-16.
    { name: 'a UTF-16LE BOM', bytes: [0xff, 0xfe, 0x61, 0x00], text: undefined },
    { name: 'a stray continuation byte', bytes: [0x61, 0x80], text: undefined },
    { name: 'an encoded surrogate', bytes: [0xed, 0xa0, 0x80], text: undefined },
    { name: 'a truncated sequence', bytes: [0xc3], text: undefined },
  ])('decodes $name to exactly what the bytes spell, or nothing', ({ bytes, text }) => {
    expect(decodeUtf8Exactly(Uint8Array.from(bytes))).toBe(text);
  });
});

/** A document as `encoding` bytes, read back the way a reader that knows only UTF-8 reads them. */
function asPlainReader(text: string, encoding: 'utf-8' | 'utf-16le' | 'utf-16be', marked: boolean): string {
  const units = Buffer.from(text, encoding === 'utf-8' ? 'utf-8' : 'utf16le');
  const body = encoding === 'utf-16be' ? swap16(units) : units;
  return Buffer.concat([Buffer.from(marked ? BOM[encoding] : []), body]).toString('utf-8');
}

describe('a file judged by the bytes it ships', () => {
  const CLAUDE_REFUSES = 'claude-refuses-a-mark';

  it('parses plain UTF-8, whatever it says', () => {
    expect(plainUtf8Problem(asPlainReader('{"a":"d\u00e9j\u00e0"}', 'utf-8', false), CLAUDE_REFUSES)).toBeUndefined();
    expect(parseShippedJson('{"a":"d\u00e9j\u00e0"}', CLAUDE_REFUSES)).toEqual({ a: 'd\u00e9j\u00e0' });
    expect(plainUtf8Problem('', CLAUDE_REFUSES)).toBeUndefined();
  });

  it.each([
    ['utf-8', true, 'UTF-8 with a byte-order mark'],
    ['utf-16le', true, 'UTF-16'],
    ['utf-16be', true, 'UTF-16'],
    ['utf-16le', false, 'UTF-16'],
    ['utf-16be', false, 'UTF-16'],
  ] as const)('refuses %s (marked: %s), naming the encoding and how to save it', (encoding, marked, named) => {
    const raw = asPlainReader('{"a":1}', encoding, marked);
    expect(() => parseShippedJson(raw, CLAUDE_REFUSES)).toThrow(SyntaxError);
    expect(() => parseShippedJson(raw, CLAUDE_REFUSES)).toThrow(`it is written as ${named}, which Claude does not load. Save it as UTF-8 without a byte-order mark`);
  });

  it('parses a file with a mark Claude loads, and still refuses UTF-16', () => {
    const LOADS = 'claude-loads-a-mark';
    expect(parseShippedJson(asPlainReader('{"a":1}', 'utf-8', true), LOADS)).toEqual({ a: 1 });
    expect(() => parseShippedJson('\uFEFF{ not json', LOADS)).toThrow(/JSON/);
    expect(() => parseShippedJson('{\0}\0', LOADS)).toThrow('UTF-16, which Claude does not load');
  });

  it('does not blame Claude for a mark it loads, in a file that must have none', () => {
    expect(plainUtf8Problem('\uFEFF---', 'claude-loads-a-mark')).toBe('it is written as UTF-8 with a byte-order mark. Save it as UTF-8 without a byte-order mark');
  });

  it('leaves text that is not JSON to the parser, in its words', () => {
    expect(() => parseShippedJson('{ not json', CLAUDE_REFUSES)).toThrow(/JSON/);
    expect(() => parseShippedJson('{ not json', CLAUDE_REFUSES)).not.toThrow(/byte-order/);
  });
});
