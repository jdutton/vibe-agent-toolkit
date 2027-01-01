/**
 * Blob-keyed facts derived from one parse: measurements that are a function of
 * the bytes alone.
 *
 * Everything here belongs in the content-addressed parse cache by the same rule
 * as `estimatedTokenCount` — the same bytes always produce the same answer, so
 * a path never enters the derivation.
 */

import type { TextProvenance } from '@vibe-agent-toolkit/utils/text';

import type { ContentKey } from '../content-key.js';
import { encodeFrontmatterValue } from '../frontmatter-codec.js';
import type { ParseResult } from '../link-parser.js';
import { skillTextHeld } from '../parse-limits.js';
import { quotableFrontmatterError } from '../parser-error.js';
import type { OffsetRange } from '../reference-lexer.js';
import type { ContentMeasures } from '../schemas/parse-facts.js';
import type { BlobConditionRow, BlobRow } from '../schemas/projection-blobs.js';
import type { HarnessBlobFactsRow, HarnessBlobImportRow } from '../schemas/projection-harness.js';
import type { SkillTextFactsRow, SkillTextMatchRow } from '../schemas/projection-skill-text.js';
import type { SkillTextFacts } from '../schemas/skill-text-facts.js';

import { flattenHeadings } from './blob-sections.js';
import type { HarnessContentFacts, HarnessId } from './harness/profile.js';
import { storedMatchText } from './skill-text-match-text.js';

// `ContentMeasures` is defined by `ContentMeasuresSchema`
// (`schemas/parse-facts.ts`), not here: the parse cache persists these three
// counts and validates them on read, so the shape needs one definition.

/**
 * Split a document into prose and code blocks by size, and count prose words.
 *
 * The two size counts partition the content exactly — `proseCodeUnits +
 * codeBlockCodeUnits === content.length` — which is the invariant that makes a
 * measurement trustworthy rather than approximate. Ranges are merged before
 * summing, because a range list is a set of spans and two overlapping spans
 * cover their union, not the sum of their lengths.
 *
 * ## What "code" means here, exactly
 *
 * Whatever the caller puts in `fences`, and `codeContextRangesFrom` fills that
 * array from every `code-block` span — which is **fenced and indented code
 * blocks alike**, since the span vocabulary gives both the same kind. "Fenced"
 * would name only half of what is actually excluded.
 *
 * **Inline code is NOT excluded.** `codeContextRangesFrom` files `code-span`
 * spans into a separate `codeSpans` array, and no caller ever passes that array
 * here — so a `` `token` `` in a sentence counts as prose, in both the size
 * count and the word count. That is a property of the wiring rather than a
 * decision this function makes, which is exactly why it has to be written down:
 * the name `codeBlockCodeUnits` is true and the intuition "code is excluded" is
 * not.
 *
 * Both counts are **UTF-16 code units**, which is what the names say and what
 * the arithmetic already produces: `fences` are code-unit offsets into the
 * decoded JS string, so `end - start` is a code-unit count and `content.length`
 * is the code-unit total. No scan and no allocation — the whole measurement is
 * arithmetic on offsets the parse already handed us. A code-point count would
 * cost an O(n) spread per document to buy a unit nothing downstream indexes in;
 * `BlobRow.bytes` carries the on-disk byte count for callers who want bytes.
 *
 * @param content - Decoded document text
 * @param fences - Code-block offset ranges (UTF-16 code units), from
 *   `codeContextRangesFrom` — fenced and indented blocks, never inline spans
 * @returns The three measures
 */
export function measureContent(content: string, fences: readonly OffsetRange[]): ContentMeasures {
  const merged = mergeRanges(fences, content.length);
  let codeBlockCodeUnits = 0;
  const proseSegments: string[] = [];
  let cursor = 0;

  for (const [start, end] of merged) {
    if (start > cursor) proseSegments.push(content.slice(cursor, start));
    // `end - start` on code-unit offsets IS the code-unit count — the column is
    // named for the unit the offsets are already in, so nothing has to be
    // re-measured.
    codeBlockCodeUnits += end - start;
    cursor = end;
  }
  if (cursor < content.length) proseSegments.push(content.slice(cursor));

  // Joined with a space so two segments separated only by a fence cannot fuse
  // into one word.
  const prose = proseSegments.join(' ');
  return {
    wordCount: prose.split(/\s+/u).filter((word) => word.length > 0).length,
    // The partition invariant, in code units on both sides.
    proseCodeUnits: content.length - codeBlockCodeUnits,
    codeBlockCodeUnits,
  };
}

/**
 * `TextProvenance` — but only while the `blobs` row's `encoding` column admits
 * *exactly* the encodings the decoder can produce.
 *
 * `BlobEncodingSchema` restates `TextEncoding` as a Zod enum because a stored
 * column needs a runtime validator, and two spellings of one closed set is the
 * shape that drifts. This alias resolves to `never` in either direction of
 * divergence — the decoder gaining an encoding the column cannot store, or the
 * column gaining one nothing produces — and {@link blobRowFor} then stops
 * compiling, which is the only notification that does not depend on someone
 * reading a comment.
 *
 * `encodingSource` needs no such guard: it is assigned by name below, so a
 * mismatch is an ordinary type error at the assignment.
 */
type ExactBlobEncoding =
  TextProvenance['encoding'] extends BlobRow['encoding']
    ? BlobRow['encoding'] extends TextProvenance['encoding']
      ? TextProvenance
      : never
    : never;

/**
 * Build the `blobs` row for one parse.
 *
 * Every column is a function of the bytes alone, so the row is safe to cache
 * content-addressed alongside `estimatedTokenCount`. That includes the three
 * decode columns: which encoding a byte string announces, and what decoding it
 * under that encoding costs, are properties of the bytes and of nothing else.
 *
 * `sizeBytes` is a parameter rather than `parsed.content.length` on purpose:
 * decoding is many-to-one on malformed UTF-8, so the raw on-disk byte count and
 * the decoded string length legitimately diverge. `ParseFactRow` records both
 * for the same reason. The caller passes its `stat().size`.
 *
 * `decoding` is a parameter for a stronger version of that reason: it is not
 * recoverable from `parsed` **at all**. A `ParseResult` describes a JS string,
 * and by then the encoding question has already been answered and thrown away —
 * which is precisely the silence these columns exist to end.
 *
 * @param contentKey - The blob's `<parserKind>.<keyKind>.<hex>` key
 * @param sizeBytes - Raw on-disk byte length, from the caller's `stat()`
 * @param decoding - What the decode of these bytes knew, guessed and lost,
 *   straight off the `KeyedContent` the parse was performed on
 * @param parsed - The parse this row describes
 * @returns The `blobs` row
 */
export function blobRowFor(
  contentKey: ContentKey,
  sizeBytes: number,
  decoding: ExactBlobEncoding,
  parsed: ParseResult,
): BlobRow {
  const measures = parsed.contentMeasures;
  // One section per heading, so both columns come from the same count. The
  // heading list is a TREE (`buildHeadingTree`), so `.length` alone counts only
  // roots — hence `flattenHeadings`, which is the SAME walk `blobSectionsFor`
  // runs. Deliberately shared rather than re-implemented here: two walkers over
  // one tree is the shape that drifts, and `blobs.sectionCount ===
  // count(blob_sections)` is then true by construction instead of by
  // coincidence. (It held by coincidence while a private `countHeadings`
  // lived here; that was deleted in favour of this call.)
  const headingCount = flattenHeadings(parsed.headings).length;

  return {
    contentKey,
    bytes: sizeBytes,
    encoding: decoding.encoding,
    encodingSource: decoding.encodingSource,
    replacementCharacters: decoding.replacementCharacters,
    tokenEstimate: parsed.estimatedTokenCount,
    // `ParseResult` types frontmatter values as `unknown` — YAML can decode to
    // `Infinity`, `NaN` or a `Buffer`, none of which are JSON. This column is the
    // SQL view of the mapping and is lossy where JSON is; the exact value is
    // `frontmatterValue`, the codec's encoding, which is what a resource's
    // frontmatter is rebuilt from.
    frontmatter: (parsed.frontmatter ?? null) as BlobRow['frontmatter'],
    frontmatterValue: parsed.frontmatter === undefined ? null : encodeFrontmatterValue(parsed.frontmatter),
    // The parser's own verdict, verbatim, and the not-a-mapping verdict beside it:
    // never folded together, because a resource's `frontmatterError` is the
    // first alone and is rebuilt from this column.
    frontmatterError: parsed.frontmatterError ?? null,
    frontmatterNotAMapping: parsed.frontmatterNotAMapping === true,
    anchors: parsed.anchors ?? [],
    wordCount: measures?.wordCount ?? 0,
    proseCodeUnits: measures?.proseCodeUnits ?? 0,
    codeBlockCodeUnits: measures?.codeBlockCodeUnits ?? 0,
    linkCount: parsed.links.length,
    headingCount,
    sectionCount: headingCount,
    // The rows `blobConditionsFor` files, counted by the same walk.
    findingCount: blobConditionsFor(contentKey, parsed).length,
  };
}

/**
 * Why a blob's frontmatter declares nothing a reader can use, or null when it
 * declares a mapping (or has no block, or declares nothing at all) — *why the
 * frontmatter did not parse to an object*, which is two questions and not one.
 *
 * The YAML parser's own failure is the first and is passed through verbatim: no file that a link leads to is realized,
 * so it is never a private file's.
 * The second is the silent one: a block that is valid YAML and decodes to a
 * **sequence, a scalar or a typed value** such as `!!set` (`---\n- a\n- b\n---`).
 * `parseFrontmatterSource` reports no `frontmatter` and no `frontmatterError` for
 * such a value by design (its acceptance rules are behaviour-preserving for every
 * lane that reads `frontmatter`), only `frontmatterNotAMapping`. A
 * `.claude/rules/` file in that state reads as declaring no `paths:`, so it is
 * counted as an unconditional rule and no check could tell it from one.
 *
 * The two are stored as two columns (`frontmatterError`, `frontmatterNotAMapping`)
 * and joined only here, for the readers that report either: a resource's own
 * `frontmatterError` is the parser's verdict alone, and is rebuilt from the first
 * column unchanged.
 *
 * 🪤 **A block that decodes to YAML `null` declares nothing — it is not a
 * non-mapping value.** A comment-only block, `~` and `null` all decode to `null`,
 * and only the decode sets the flag. The KIND of a real non-mapping value is not
 * named: the author is sent to the block either way.
 *
 * @param blob - The blob's two frontmatter verdicts
 * @returns The reason, or null
 */
export function frontmatterInvalidReason(blob: Pick<BlobRow, 'frontmatterError' | 'frontmatterNotAMapping'>): string | null {
  if (blob.frontmatterError !== null) return quotableFrontmatterError(blob.frontmatterError, undefined);
  return blob.frontmatterNotAMapping ? FRONTMATTER_NOT_A_MAPPING_REASON : null;
}

/**
 * What a frontmatter block that is valid YAML but not a mapping says.
 *
 * Content, never a path: it is repeated by every finding that reads it.
 */
export const FRONTMATTER_NOT_A_MAPPING_REASON =
  'the frontmatter block is valid YAML but not a YAML mapping — it decodes to a sequence, a'
  + ' scalar or a typed value (!!set, !!omap, !!timestamp, !!binary), so it declares no keys at all';

/** One finding a parse carries, before it is keyed to a blob. */
interface ConditionFinding {
  readonly message: string;
  readonly line: number | null;
}

/**
 * The `blob_conditions` codes of the FINDING kind, each with the diagnostics of
 * a parse it reads: something said about a blob that WAS derived. The other
 * kind, a blob declined, is `BLOB_REFUSAL_CONDITION_CODES`; together they are
 * every code a row carries. {@link blobConditionsFor} emits only through this
 * table, so its keys are the complete list by construction.
 *
 * Both sources are optional on `ParseResult` — HTML leaves
 * `unresolvedReferences` undefined, markdown leaves `parseErrors` undefined —
 * and absent collapses to empty deliberately: at the condition layer "nothing
 * to say" and "nothing found" are the same row set.
 */
const FINDING_CONDITIONS: Readonly<Record<string, (parsed: ParseResult) => readonly ConditionFinding[]>> = {
  // A parser's own diagnostic over HTML it read: already a parse5 error code, e.g.
  // `missing-end-tag`, not prose. `HtmlParseError.line` is optional; the column is `number | null`.
  HTML_PARSE_ERROR: (parsed) => (parsed.parseErrors ?? []).map((error) => ({ message: error.message, line: error.line ?? null })),
  // A reference-style link whose label no definition in the document resolves: the label as authored.
  UNRESOLVED_REFERENCE: (parsed) => (parsed.unresolvedReferences ?? []).map((reference) => ({ message: reference.label, line: reference.line })),
};

/** The `blob_conditions` codes of the FINDING kind: the keys of the one table {@link blobConditionsFor} emits through. */
export const BLOB_FINDING_CONDITION_CODES: readonly string[] = Object.keys(FINDING_CONDITIONS);

/**
 * Build the `blob_conditions` rows for one parse.
 *
 * `code` is an open vocabulary (resource-projection.md §2), so classifying a
 * new diagnostic adds a row to the table above, never a column.
 *
 * @param contentKey - The blob's key, written into every row's `blob` column
 * @param parsed - The parse whose diagnostics become rows
 * @returns Zero or more condition rows, HTML parse errors first; each code's
 *   rows numbered by `ordinal` in the order the parse reported them, so two
 *   identical findings stay two rows and the parser's order survives the store
 */
export function blobConditionsFor(contentKey: ContentKey, parsed: ParseResult): BlobConditionRow[] {
  return Object.entries(FINDING_CONDITIONS).flatMap(([code, findingsOf]) =>
    findingsOf(parsed).map(({ message, line }, ordinal) => ({ blob: contentKey, code, ordinal, severity: 'warning' as const, message, line })),
  );
}

/**
 * Build one blob's rows in the two harness tables — what `harness` injects for
 * it and the imports it follows out of it, in the order it follows them.
 *
 * @param contentKey - The blob's key, written into every row's `blob` column
 * @param harness - The harness these facts are the reading of
 * @param facts - That harness's `factsOf` over the blob's decoded text
 * @returns The `harness_blob_facts` row and one `harness_blob_imports` row per
 *   distinct import target
 */
export function harnessRowsFor(
  contentKey: ContentKey,
  harness: HarnessId,
  facts: HarnessContentFacts,
): { facts: HarnessBlobFactsRow; imports: HarnessBlobImportRow[] } {
  return {
    facts: {
      blob: contentKey,
      harness,
      injectedBytes: facts.injectedBytes,
      injectedTokens: facts.injectedTokens,
      paths: facts.paths === null ? null : [...facts.paths],
    },
    imports: facts.imports.map((entry, ordinal) => ({
      blob: contentKey,
      harness,
      ordinal,
      rawRef: entry.rawRef,
      target: entry.target,
      line: entry.line,
    })),
  };
}

/**
 * Build one markdown blob's rows in the two skill-text tables: its
 * `skill_text_facts` row and one `skill_text_matches` row per record, in the
 * record's order. The reader rebuilds the record from exactly these
 * (`blobFactsReader`). A record past its bound (`skillTextHeld`) is not kept:
 * its facts row says so and no match row is written.
 *
 * @param contentKey - The blob's key, written into every row's `blob` column
 * @param facts - The parse's skill-text record (`ParseResult.skillText`)
 * @returns The facts row and the match rows
 */
export function skillTextRowsFor(
  contentKey: ContentKey,
  facts: SkillTextFacts,
): { facts: SkillTextFactsRow; matches: SkillTextMatchRow[] } {
  const held = skillTextHeld(facts);
  return {
    facts: {
      blob: contentKey,
      lineCount: facts.lineCount,
      h1: facts.h1,
      frontmatterFence: facts.frontmatterFence,
      matchCount: facts.matches.length,
      held,
    },
    matches: held ? facts.matches.map((match) => ({
      blob: contentKey,
      ordinal: match.ordinal,
      family: match.family,
      patternId: match.patternId,
      line: match.line,
      ...storedMatchText(match.matchText),
    })) : [],
  };
}

/**
 * Sort, clamp to the content and coalesce overlapping ranges.
 *
 * @param ranges - Raw ranges, in any order, possibly overlapping
 * @param limit - Content length; every range is clamped into `[0, limit]`
 * @returns Disjoint ranges in ascending order
 */
function mergeRanges(ranges: readonly OffsetRange[], limit: number): OffsetRange[] {
  const clamped = ranges
    .map(([start, end]): OffsetRange => [Math.max(0, start), Math.min(limit, end)])
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0]);

  const merged: OffsetRange[] = [];
  for (const range of clamped) {
    const last = merged.at(-1);
    if (last !== undefined && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }
  return merged;
}
