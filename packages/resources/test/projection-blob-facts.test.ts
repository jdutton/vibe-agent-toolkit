import type { TextProvenance } from '@vibe-agent-toolkit/utils/text';
import { describe, expect, it } from 'vitest';

import { decodeFrontmatterValue, encodeFrontmatterValue } from '../src/frontmatter-codec.js';
import { type ParseResult, parseMarkdownContent } from '../src/link-parser.js';
import {
  BLOB_FINDING_CONDITION_CODES,
  blobConditionsFor,
  blobRowFor,
  FRONTMATTER_NOT_A_MAPPING_REASON,
  frontmatterInvalidReason,
  harnessRowsFor,
  skillTextRowsFor,
} from '../src/projection/blob-facts.js';
import { claudeMemoryFactsOf } from '../src/projection/claude-memory.js';
import { CLAUDE_CODE } from '../src/projection/harness/claude-code.js';
import { BlobRowSchema } from '../src/schemas/projection-blobs.js';
import { HarnessBlobFactsRowSchema, HarnessBlobImportRowSchema } from '../src/schemas/projection-harness.js';
import { testContentKey } from '../src/testing.js';

// Hoisted: sonarjs/no-duplicate-string blocks a literal used 3+ times.
const CONTENT_KEY = testContentKey('markdown', 'a');
const MISSING_END_TAG = 'missing-end-tag';

/**
 * A minimal ParseResult. Widen per test rather than restating the whole shape.
 *
 * No `as ParseResult` cast: the six fields below are exactly the required ones
 * (`links`, `headings`, `content`, `sizeBytes`, `estimatedTokenCount`,
 * `skillText`), so this typechecks honestly. A cast here would let a later field
 * addition go unnoticed.
 */
function parseResult(overrides: Partial<ParseResult> = {}): ParseResult {
  return {
    content: '# Title\n',
    sizeBytes: 8,
    links: [],
    headings: [],
    estimatedTokenCount: 2,
    skillText: null,
    ...overrides,
  };
}

/**
 * The decode provenance a clean UTF-8 read produces. Widen per test.
 *
 * A helper rather than a shared constant so a test that mutates it cannot leak
 * into the next one, and typed as `TextProvenance` rather than cast, so a fourth
 * field on the decoder's result surfaces here as a compile error.
 */
function decoding(overrides: Partial<TextProvenance> = {}): TextProvenance {
  return { encoding: 'utf-8', encodingSource: 'assumed', replacementCharacters: 0, ...overrides };
}

/** `blobRowFor` with the Claude facts of the parse's own text, as `blob-population.ts` passes them. */
function rowFor(sizeBytes: number, decoded: TextProvenance, parsed: ParseResult) {
  return blobRowFor(CONTENT_KEY, sizeBytes, decoded, parsed);
}

/** What the two rows of `content` say about its frontmatter. */
function frontmatterOf(content: string): unknown {
  const parsed = parseMarkdownContent(content, content.length);
  if (parsed.skillText === null) throw new Error('a markdown parse carries its skill-text record');
  const { frontmatter, frontmatterError } = rowFor(content.length, decoding(), parsed);
  return { frontmatter, frontmatterError, fence: skillTextRowsFor(CONTENT_KEY, parsed.skillText).facts.frontmatterFence };
}

describe('a markdown file with an empty frontmatter block and one with none', () => {
  it('are told apart by the fence alone', () => {
    expect(frontmatterOf('---\n---\n\n# T\n')).toEqual({ frontmatter: null, frontmatterError: null, fence: 'closed' });
    expect(frontmatterOf('# T\n')).toEqual({ frontmatter: null, frontmatterError: null, fence: 'none' });
  });
});

describe('blobRowFor', () => {
  it('carries the decode provenance through to the row, unaltered', () => {
    // These three are not derivable from the parse: by the time a ParseResult
    // exists the bytes are a string and the encoding question has been answered
    // and discarded. If they are not copied here they exist nowhere.
    const row = rowFor(40, decoding({
      encoding: 'utf-16le',
      encodingSource: 'bom',
    }), parseResult());
    expect(row.encoding).toBe('utf-16le');
    expect(row.encodingSource).toBe('bom');
    expect(row.replacementCharacters).toBe(0);
  });

  it('carries a non-zero replacement count, which is the whole signal', () => {
    const row = rowFor(17, decoding({ replacementCharacters: 5 }), parseResult());
    expect(row.replacementCharacters).toBe(5);
    // Positive control on the absence assertions above: the row is a real row,
    // not an empty object that would satisfy any `toBe(0)`.
    expect(row.contentKey).toBe(CONTENT_KEY);
    expect(row.encodingSource).toBe('assumed');
  });

  it('takes bytes from the caller, never from content.length', () => {
    // The two diverge on malformed UTF-8 — decoding is many-to-one — which is
    // why ParseFactRow records sizeBytes and decodedLength separately.
    const row = rowFor(4096, decoding(), parseResult({ content: 'ab' }));
    expect(row.bytes).toBe(4096);
  });

  it('defaults the three measures to zero when the parse omitted them', () => {
    const row = rowFor(8, decoding(), parseResult());
    expect(row.wordCount).toBe(0);
    expect(row.proseCodeUnits).toBe(0);
    expect(row.codeBlockCodeUnits).toBe(0);
  });

  it('carries the measures through when the parse supplied them', () => {
    const row = rowFor(8, decoding(), parseResult({
      contentMeasures: { wordCount: 3, proseCodeUnits: 6, codeBlockCodeUnits: 2 },
    }));
    expect(row.wordCount).toBe(3);
    expect(row.proseCodeUnits).toBe(6);
    expect(row.codeBlockCodeUnits).toBe(2);
  });

  it('nulls frontmatter rather than emitting an empty object', () => {
    // Null and {} are different states: no frontmatter block versus an empty one.
    const row = rowFor(8, decoding(), parseResult());
    expect(row.frontmatter).toBeNull();
    expect(row.frontmatterValue).toBeNull();
  });

  it('stores a mapping exactly, in the codec encoding, beside its lossy JSON view', () => {
    const content = '---\ntitle: T\nn: .inf\n---\n\n# T\n';
    const parsed = parseMarkdownContent(content, content.length);
    const row = rowFor(8, decoding(), parsed);

    expect(parsed.frontmatter).toBeDefined();
    expect(row.frontmatterValue).toBe(encodeFrontmatterValue(parsed.frontmatter ?? {}));
    expect(decodeFrontmatterValue(row.frontmatterValue ?? '')).toEqual(parsed.frontmatter);
  });

  it('⭐ calls a frontmatter block that is not a MAPPING invalid, not silence', () => {
    // `---\n- a\n- b\n---` is valid YAML and decodes to a sequence, so the
    // parser reports no error and no object. Without its own column a `blobs`
    // row carrying `frontmatter: null, frontmatterError: null` would be
    // indistinguishable from a file with no frontmatter at all, and a
    // `.claude/rules/` file in that state reads as declaring no `paths:`. The
    // verdict is `frontmatterNotAMapping`, kept apart from the parser's own
    // error, and `frontmatterInvalidReason` is where the two are joined.
    const row = rowFor(8, decoding(), parseMarkdownContent('---\n- a\n- b\n---\n\n# T\n', 20));

    expect(row.frontmatter).toBeNull();
    expect(row.frontmatterValue).toBeNull();
    expect(row.frontmatterError).toBeNull();
    expect(row.frontmatterNotAMapping).toBe(true);
    expect(frontmatterInvalidReason(row)).toBe(FRONTMATTER_NOT_A_MAPPING_REASON);
    expect(frontmatterInvalidReason(row)).toContain('not a YAML mapping');
  });

  it('says nothing about a document with NO frontmatter block, or an empty one', () => {
    // The controls either side of it: absent and empty are both "nothing to
    // read", and neither is a defect. Without these the case above passes on a
    // rule that accuses every markdown file in the corpus.
    expect(frontmatterInvalidReason(rowFor(8, decoding(), parseMarkdownContent('# T\n', 4))))
      .toBeNull();
    expect(frontmatterInvalidReason(rowFor(8, decoding(), parseMarkdownContent('---\n---\n\n# T\n', 12))))
      .toBeNull();
    const mapping = rowFor(8, decoding(), parseMarkdownContent('---\ntitle: T\n---\n\n# T\n', 21));
    expect(frontmatterInvalidReason(mapping)).toBeNull();
    expect(mapping.frontmatterNotAMapping).toBe(false);
  });

  it('says nothing about a block that decodes to NULL — comment-only, `~`, `null`', () => {
    // A block holding only a comment is YAML `null`, and so are `~` and
    // `null`: nothing was declared and nothing was ignored, exactly like an
    // empty block. Reporting NOT_A_MAPPING here accused a comment placeholder
    // of decoding to "a sequence or a scalar".
    for (const block of ['# paths come later', '~', 'null']) {
      const content = `---\n${block}\n---\n\n# T\n`;
      const row = rowFor(8, decoding(), parseMarkdownContent(content, content.length));
      expect(row.frontmatterNotAMapping, block).toBe(false);
      expect(frontmatterInvalidReason(row), block).toBeNull();
    }
    // The controls that must still red: a real sequence and a real scalar.
    for (const block of ['- a', '42', 'just text']) {
      const content = `---\n${block}\n---\n\n# T\n`;
      const row = rowFor(8, decoding(), parseMarkdownContent(content, content.length));
      expect(row.frontmatterError, block).toBeNull();
      expect(row.frontmatterNotAMapping, block).toBe(true);
      expect(frontmatterInvalidReason(row), block).toContain('not a YAML mapping');
    }
  });

  it('keeps the PARSER\'s reason when the YAML did not parse at all', () => {
    // The non-mapping verdict is a fallback, never a replacement: a real YAML
    // failure still reports what the parser said.
    const row = rowFor(8, decoding(), parseResult({ frontmatterError: 'boom' }));

    expect(row.frontmatterError).toBe('boom');
    expect(frontmatterInvalidReason(row)).toBe('boom');
  });

  it('counts every heading in the tree, not just its roots', () => {
    // ParseResult.headings is a TREE (buildHeadingTree), so `.length` is the
    // number of ROOT headings. Parsing for real rather than hand-building the
    // tree is what makes this able to detect the flat-count mistake: the
    // document below has three headings nested under one root, so a `.length`
    // implementation reports 1 and this assertion goes red.
    const parsed = parseMarkdownContent('# Top\n\n## A\n\n### Deep\n', 24);
    expect(parsed.headings).toHaveLength(1);

    const row = rowFor(24, decoding(), parsed);
    expect(row.headingCount).toBe(3);
    // One section per heading — this must equal blobSectionsFor(...).length.
    expect(row.sectionCount).toBe(row.headingCount);
  });

  it('produces a row the shipped schema accepts', () => {
    expect(() => BlobRowSchema.parse(rowFor(8, decoding(), parseResult()))).not.toThrow();
  });
});

describe('blobConditionsFor', () => {
  it('emits nothing for a clean parse', () => {
    expect(blobConditionsFor(CONTENT_KEY, parseResult())).toEqual([]);
  });

  it('distinguishes an absent list from an empty one by emitting nothing for both', () => {
    // Absent vs empty is a real contract distinction at the ParseResult layer
    // (HTML leaves unresolvedReferences undefined; markdown always populates it).
    // It is NOT a distinction at the condition layer — both mean "no condition" —
    // and that collapse is deliberate and recorded here so it cannot drift silently.
    const absent = blobConditionsFor(CONTENT_KEY, parseResult());
    const empty = blobConditionsFor(CONTENT_KEY, parseResult({ unresolvedReferences: [] }));
    expect(absent).toEqual(empty);
  });

  it('keys every condition to the blob it came from', () => {
    const rows = blobConditionsFor(CONTENT_KEY, parseResult({
      parseErrors: [{ message: MISSING_END_TAG, line: 3 }],
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.blob).toBe(CONTENT_KEY);
    expect(rows[0]?.line).toBe(3);
  });

  it('nulls the line for a diagnostic that carries none', () => {
    // HtmlParseError.line is OPTIONAL, but BlobConditionRow.line is
    // `number | null` — absent must become null, never undefined, or the
    // strict schema rejects the row.
    const rows = blobConditionsFor(CONTENT_KEY, parseResult({
      parseErrors: [{ message: MISSING_END_TAG }],
    }));
    expect(rows[0]?.line).toBeNull();
  });

  it('classifies an unresolved reference apart from an HTML parse error', () => {
    const rows = blobConditionsFor(CONTENT_KEY, parseResult({
      parseErrors: [{ message: MISSING_END_TAG, line: 3 }],
      unresolvedReferences: [{ label: 'nope', line: 7 }],
    }));
    expect(rows.map((row) => row.code)).toEqual(['HTML_PARSE_ERROR', 'UNRESOLVED_REFERENCE']);
    expect(rows.map((row) => row.severity)).toEqual(['warning', 'warning']);
    expect(rows[1]?.message).toBe('nope');
    expect(rows[1]?.line).toBe(7);
  });

  it('emits exactly the finding codes BLOB_FINDING_CONDITION_CODES lists, each once per diagnostic', () => {
    // Every diagnostic source a parse carries, one each: a listed code this parse does not emit reds
    // here. The other direction cannot fail: the list is the keys of the table blobConditionsFor
    // emits through, so no emitted code can be missing from it.
    const rows = blobConditionsFor(CONTENT_KEY, parseResult({
      parseErrors: [{ message: MISSING_END_TAG, line: 3 }],
      unresolvedReferences: [{ label: 'nope', line: 7 }],
    }));
    expect(rows.map((row) => row.code)).toEqual([...BLOB_FINDING_CONDITION_CODES]);
  });
});

describe('the Claude Code harness rows for a blob', () => {
  it('charges the injected text, not the file, in harness_blob_facts', () => {
    const content = '---\ntitle: T\n---\n<!-- a note -->\n\nBody.\n';
    const { facts } = harnessRowsFor(CONTENT_KEY, CLAUDE_CODE.id, claudeMemoryFactsOf(content));
    expect(HarnessBlobFactsRowSchema.parse(facts)).toEqual({
      blob: CONTENT_KEY,
      harness: 'claude-code',
      injectedBytes: 'Body.'.length,
      injectedTokens: Math.ceil('Body.'.length / 4),
      paths: null,
    });
    // `blobs.tokenEstimate` stays the WHOLE text — the harness's charge is its own table.
    const row = rowFor(content.length, decoding(), parseMarkdownContent(content, content.length));
    expect(row.tokenEstimate).toBe(Math.ceil(content.length / 4));
  });

  it('files one harness_blob_imports row per import, in the order the harness follows them', () => {
    const { imports } = harnessRowsFor(CONTENT_KEY, CLAUDE_CODE.id, claudeMemoryFactsOf('See @b.md and @a.md#x\n\n@b.md\n'));
    expect(imports.map((row) => HarnessBlobImportRowSchema.parse(row))).toEqual([
      { blob: CONTENT_KEY, harness: 'claude-code', ordinal: 0, rawRef: '@b.md', target: 'b.md', line: 1 },
      { blob: CONTENT_KEY, harness: 'claude-code', ordinal: 1, rawRef: '@a.md#x', target: 'a.md', line: 1 },
    ]);
  });
});
