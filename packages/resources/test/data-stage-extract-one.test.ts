/**
 * {@link extractOne}'s one question before it extracts, "are these bytes text": it asks only that.
 * A row-set kind routes to no document parser, whose facts (token estimate, reference scan, offset
 * measures) are the blob lane's to compute, never the row-set stage's to compute and drop.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { computeContentKey, keyedFromBytes, type KeyedContent } from '../src/content-key.js';
import type * as LinkClassify from '../src/link-classify.js';
import { estimateTokens } from '../src/link-classify.js';
import type * as BlobFacts from '../src/projection/blob-facts.js';
import { measureContent } from '../src/projection/blob-facts.js';
import { extractOne } from '../src/projection/data-stage.js';
import { contentRoute } from '../src/projection/document-facts.js';
import { rowSetIdOf } from '../src/projection/row-set-id.js';
import type * as ReferenceLexer from '../src/reference-lexer.js';
import { findLexicalReferences } from '../src/reference-lexer.js';
import { testDecision, testKeyed } from '../src/testing/test-content-key.js';

import { extractorOf } from './helpers/data-stage-fixture.js';

vi.mock('../src/link-classify.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LinkClassify>();
  return { ...actual, estimateTokens: vi.fn(actual.estimateTokens) };
});
vi.mock('../src/reference-lexer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ReferenceLexer>();
  return { ...actual, findLexicalReferences: vi.fn(actual.findLexicalReferences) };
});
vi.mock('../src/projection/blob-facts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BlobFacts>();
  return { ...actual, measureContent: vi.fn(actual.measureContent) };
});

/** Every text fact a file with no document parser gets, each called once by {@link contentRoute}. */
const TEXT_FACTS = [vi.mocked(estimateTokens), vi.mocked(findLexicalReferences), vi.mocked(measureContent)];

/** How often each text fact was computed. */
const textFactCalls = (): number[] => TEXT_FACTS.map((fact) => fact.mock.calls.length);

/** `text` as UTF-16 little-endian bytes behind their byte order mark. */
const utf16 = (text: string): Uint8Array => Buffer.from(`\u{FEFF}${text}`, 'utf16le');

/** `bytes` as the run's reader hands them over. */
const keyedBytes = (bytes: Uint8Array): KeyedContent => keyedFromBytes(bytes, testDecision('in-memory', 'none'), computeContentKey(bytes, 'none'));

/** The extraction of one `json` file holding `keyed`, through a reader that serves it. */
function extract(keyed: KeyedContent): ReturnType<typeof extractOne> {
  const content = { read: () => Promise.resolve(keyed), readUnkeyed: () => Promise.reject(new Error('the stage reads by key')) };
  return extractOne(rowSetIdOf(keyed.key, 'data', 'json'), '/repo/package.json', content, extractorOf());
}

const NOT_TEXT = { failure: { state: 'defective', code: 'BLOB_NOT_TEXT', detail: 'its bytes are not text', cause: 'malformed' } };

describe('extractOne', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes no text facts for a file it extracts rows from', async () => {
    const keyed = testKeyed('{"docs": "docs/a.md"}', 'none');
    expect(contentRoute(keyed).kind).toBe('without-parser');
    expect(textFactCalls(), 'the stubs must be the functions the route calls').toStrictEqual([1, 1, 1]);
    vi.clearAllMocks();

    await expect(extract(keyed)).resolves.toHaveProperty('rows');
    expect(textFactCalls()).toStrictEqual([0, 0, 0]);
  });

  it.each([
    ['UTF-8', testKeyed('{"a": "\u0000"}', 'none')],
    ['UTF-16', keyedBytes(utf16('{"a": "\u0000"}'))],
  ])('refuses %s content holding a NUL as BLOB_NOT_TEXT, as the route does', async (_encoding, keyed) => {
    expect(contentRoute(keyed).kind).toBe('not-text');
    await expect(extract(keyed)).resolves.toStrictEqual(NOT_TEXT);
  });

  it('extracts UTF-16 text, whose bytes hold NULs its characters do not', async () => {
    const bytes = utf16('{"a": 1}');
    expect(bytes.includes(0)).toBe(true);
    await expect(extract(keyedBytes(bytes))).resolves.toHaveProperty('rows');
  });
});
