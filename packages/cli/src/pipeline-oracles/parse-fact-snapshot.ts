/**
 * Oracle 2 — the parse-fact snapshot.
 *
 * Facts a parse produces from one blob, keyed by content key rather than by
 * path. That is not a stylistic choice: it is what makes this snapshot double
 * as the parse cache's correctness oracle. If two paths key the same and their
 * facts differ, a content-addressed cache is unsound; if the same bytes key
 * differently across runs, it is useless. Both are visible here and neither is
 * visible in command output.
 */

import { createHash } from 'node:crypto';

import {
  classifyParseFailure,
  contentRoute,
  flattenHeadings,
  type HeadingNode,
  isParseLimitError,
  ParseCache,
  type KeyedContent,
  type LexicalReference,
  type ParseDispatcher,
  type ParserKind,
  decidePath,
  type ParseResult,
  readContentWithKey,
  relativize,
  type ResourceLink,
  withParseDispatcher,
  quotableFrontmatterError,
} from '@vibe-agent-toolkit/resources';
import { forEachInOrder, isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';

import type {
  ConditionFact,
  FrontmatterFieldFact,
  HeadingFact,
  KeyDisagreement,
  LexicalReferenceFact,
  LinkFact,
  OptionalArrayState,
  ParseFactRow,
  ParseFactSnapshot,
} from './types.js';

/**
 * Every field of {@link ParseResult}, accounted for.
 *
 * ## Why this exists
 *
 * This snapshot is the correctness oracle for a content-addressed parse cache:
 * its whole claim is *"if a cached parse differs from a fresh one, a row here
 * differs."* A field of `ParseResult` that no row records breaks that claim
 * silently — the cache corrupts it, every golden stays green, and the gate
 * reports success for the one thing it was built to catch.
 *
 * That is not hypothetical. `anchors` shipped uncovered for weeks, and it is
 * the input to `ResourceRegistry.buildFragmentIndex` — i.e. to every
 * `file.md#fragment` check in VAT.
 *
 * ## How it is enforced
 *
 * Each field is listed in exactly one of the two unions below, and
 * {@link UnaccountedParseResultFields} is asserted empty at compile time. Adding
 * a field to `ParseResult` therefore fails `tsc` until someone states which
 * bucket it belongs in. This module is under `src/`, so it is genuinely
 * typechecked — a guard written in `test/` would assert nothing, because no test
 * file in this repository is typechecked.
 */
type CapturedParseResultField =
  | 'links'
  | 'headings'
  | 'frontmatter'
  | 'frontmatterError'
  | 'frontmatterNotAMapping'
  | 'frontmatterSource'
  | 'sizeBytes'
  | 'estimatedTokenCount'
  | 'anchors'
  | 'parseErrors'
  | 'unresolvedReferences'
  | 'lexicalReferences'
  | 'contentMeasures';

/**
 * Fields deliberately not recorded verbatim, each with the assertion that
 * stands in for it.
 *
 * - `content`: storing it would make the golden a copy of the corpus. The row
 *   carries `contentMatchesKey` instead, which asserts the parser handed back
 *   the bytes it was keyed on — the property a cache can actually violate.
 * - `skillText`: not a parser product but the skill-text core over `content`,
 *   whichever parser ran. Resources' parse tests hold it equal to
 *   `skillTextFactsOf(content)` on every route (a worker parse, a cache hit,
 *   BOM, CRLF and UTF-16 input), and agent-skills' skill-text golden holds the
 *   core's records against the detectors' findings; recording it here would
 *   make this golden a second copy of that one.
 */
type UnrecordedParseResultField = 'content' | 'skillText';

/** Non-empty iff `ParseResult` grew a field neither union mentions. */
type UnaccountedParseResultFields = Exclude<
  keyof ParseResult,
  CapturedParseResultField | UnrecordedParseResultField
>;

/**
 * Compile-time assertion that every `ParseResult` field is accounted for.
 *
 * When this line errors, the error message names the unaccounted-for field(s)
 * directly (e.g. "Type 'newField' does not satisfy the constraint 'never'").
 * Add each to `CapturedParseResultField` **and record it in `toRow`**, or to
 * `UnrecordedParseResultField` **with the assertion that replaces it**. Do
 * not widen the union to silence the error.
 */
type AssertNoUnaccountedParseResultFields<T extends never> = T;
export const PARSE_RESULT_FIELDS_ACCOUNTED_FOR: AssertNoUnaccountedParseResultFields<UnaccountedParseResultFields> extends never ? true : never = true;

/**
 * Capture parse facts for a set of absolute paths.
 *
 * @param absolutePaths - Paths to parse; one that is no longer there is skipped, not fatal
 * @param options - Corpus root (for relativizing) and label
 * @returns The snapshot, rows ordered by content key
 * @throws {ParserUnavailableError} If a parser module cannot be loaded — a
 *   broken install must fail loudly rather than produce a snapshot of a
 *   measurement that did not run
 */
export async function captureParseFactSnapshot(
  absolutePaths: readonly string[],
  options: { corpusRoot: string; corpus: string },
): Promise<ParseFactSnapshot> {
  const corpusRoot = safePath.resolve(options.corpusRoot);
  const byKey = new Map<string, ParseFactRow>();
  const firstPathByKey = new Map<string, string>();
  const pathsByKey = new Map<string, string[]>();
  const keyDisagreements: KeyDisagreement[] = [];

  // In order: a measurement, and `firstPathByKey` means first in input order.
  // Every parse runs in the bounded worker, on ONE dispatcher over a DISABLED
  // cache: a cache hit here would be the assumption under test answering itself.
  await withParseDispatcher((dispatcher) => forEachInOrder(absolutePaths, async (absolutePath) => {
    const keyed = await readKeyedOrSkip(absolutePath, dispatcher.inputBytes);
    if (keyed === null) {
      return;
    }

    const relativePath = relativize(absolutePath, corpusRoot);
    const paths = pathsByKey.get(keyed.key) ?? [];
    paths.push(relativePath);
    pathsByKey.set(keyed.key, paths);

    // ⛔ Every path is parsed, including the second and later arrivals under a
    // key already recorded. Skipping them would be the cache's assumption —
    // "same key implies same facts" — implemented inside the instrument that
    // exists to test it, leaving nothing to compare against.
    const parsed = await parseOrNull(keyed, dispatcher);
    if (parsed === null) {
      return;
    }
    const row = toRow(keyed.key, keyed.parserKind, parsed);

    const existing = byKey.get(keyed.key);
    if (existing === undefined) {
      byKey.set(keyed.key, row);
      firstPathByKey.set(keyed.key, relativePath);
      return;
    }

    const fields = diffParseFactRows(existing, row);
    if (fields.length > 0) {
      keyDisagreements.push({
        contentKey: keyed.key,
        firstPath: firstPathByKey.get(keyed.key) ?? relativePath,
        otherPath: relativePath,
        fields,
      });
    }
  }), { cache: new ParseCache({ enabled: false }) });

  return {
    corpus: options.corpus,
    rows: [...byKey.values()].sort((a, b) => a.contentKey.localeCompare(b.contentKey)),
    pathsByKey: Object.fromEntries(
      [...pathsByKey.entries()]
        .map(([key, paths]) => [key, [...paths].sort((a, b) => a.localeCompare(b))] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    keyDisagreements: keyDisagreements.toSorted(
      (a, b) => a.contentKey.localeCompare(b.contentKey) || a.otherPath.localeCompare(b.otherPath),
    ),
  };
}

/**
 * Name the {@link ParseFactRow} fields on which two independent parses of the
 * same content key disagree.
 *
 * Field-by-field rather than one digest over the whole row, because the answer
 * has to localize: "two paths under one key parse differently" is unactionable,
 * while "they differ on `links`" names the lane and the fix. Compared through a
 * structural rendering so array order counts — a reordering of `links` is a
 * disagreement, since ordinals are the addressable part.
 *
 * @param first - The row recorded for the key's first path
 * @param other - The row a later path under the same key produced
 * @returns Differing field names, sorted; empty when the rows agree
 */
export function diffParseFactRows(first: ParseFactRow, other: ParseFactRow): string[] {
  const fields = new Set([...Object.keys(first), ...Object.keys(other)]);
  const differing: string[] = [];
  for (const field of fields) {
    const a = (first as unknown as Record<string, unknown>)[field];
    const b = (other as unknown as Record<string, unknown>)[field];
    if (renderValue(a, new WeakSet()) !== renderValue(b, new WeakSet())) {
      differing.push(field);
    }
  }
  return differing.toSorted((a, b) => a.localeCompare(b));
}

/**
 * Read+key a path, or report null when there is nothing at it.
 *
 * ONLY nothing: a path that vanished between enumeration and the read is
 * skipped, because it is no longer in the corpus. A path the OS refuses is
 * still in the corpus and is not in the snapshot, and a snapshot with a row
 * quietly missing is the measurement-that-did-not-run this module's own
 * `@throws` says must fail loudly.
 *
 * Returns the whole `KeyedContent` rather than a narrowed struct because
 * `parseOrNull` needs to NARROW it: `contentRoute` narrows the object, and a hand-picked subset of its fields cannot be narrowed by one.
 *
 * Read only to parse, so it is held to the dispatcher's input cap before it is read, as every
 * other lane's read is. A file past the cap is the parse refusal `parseOrNull` skips, met one
 * step earlier, so it is skipped the same way.
 *
 * @param absolutePath - The path
 * @param inputBytes - The run's parse input cap
 * @returns The keyed content, or null when nothing is there or its parse is refused by its size
 */
async function readKeyedOrSkip(absolutePath: string, inputBytes: number): Promise<KeyedContent | null> {
  try {
    return await readContentWithKey(decidePath(absolutePath), inputBytes);
  } catch (error) {
    if (isPathAbsentError(error) || isParseLimitError(error)) return null;
    throw error;
  }
}

/**
 * Parse via the same discriminator the registry uses.
 *
 * ## Why the `none` branch comes first
 *
 * A path's kind has THREE answers and only two of them name a parser.
 * Branching on `parserKind === 'html'` left `none` in the else arm, so a `.ts`
 * or `.json` was handed to `remark-parse` and the row was stamped
 * `parserKind: 'none'` while carrying remark's `links` and `headings` — an
 * artifact saying the file was not parsed while showing its parse. For a
 * snapshot whose whole claim is "the same key yields the same facts", that is
 * the worst shape available: it files a key with facts no lane that honours the
 * discriminator can reproduce.
 *
 * `contentRoute` is the same route the registry's admission takes (not text, no
 * parser, or a parse), and its `parse` arm carries the narrowed content, so a
 * fourth kind would not compile here.
 *
 * ## Why the one rethrow
 *
 * `null` for any throw is deliberate — this oracle crawls a real tree, and one
 * unparseable file (a per-run refusal included) must not abandon the whole
 * snapshot. But the worker loads its parser by `import()` on first use, so a
 * broken INSTALL arrives here too, and swallowed it produced a well-formed snapshot with
 * `rows: []`: a measurement that did not run, reported as a measurement whose
 * answer was nothing. This snapshot is the parse cache's correctness oracle, so
 * an empty one is a green gate over an unrun check.
 *
 * The guard is the error's CLASS, by allowlist: `classifyParseFailure` accepts
 * only a per-run refusal or the parser's own throw over the bytes, and rethrows
 * everything else — a broken install, any other VAT defect — untouched. Loading
 * both kinds up front — derived from the paths — also closes the install case
 * and was tried; it made every warm capture pay the ~730 ms remark load for
 * parses that may never happen.
 *
 * @param keyed - The bytes and the kind the path routed to, from ONE read
 * @param dispatcher - The run's parse dispatcher (cache disabled)
 * @returns The parse, or `null` when this document alone could not be parsed
 * @throws {ParserUnavailableError} If the parser module cannot be loaded, and
 *   any other failure that is VAT's rather than the document's
 */
async function parseOrNull(
  keyed: KeyedContent,
  dispatcher: ParseDispatcher,
): Promise<ParseResult | null> {
  // Not text, or no parser routes here: nothing to load, nothing to throw, and
  // nothing to re-read. The route is the registry's own (`contentRoute`), never
  // restated here.
  const route = contentRoute(keyed);
  if (route.kind !== 'parse') return route.facts;

  try {
    return await dispatcher.parse(route.content);
  } catch (error) {
    classifyParseFailure(error);
    return null;
  }
}

/** Assemble one row from a parse result. */
function toRow(contentKey: string, parserKind: ParserKind, parsed: ParseResult): ParseFactRow {
  return {
    contentKey,
    parserKind,
    sizeBytes: parsed.sizeBytes,
    estimatedTokenCount: parsed.estimatedTokenCount,
    links: parsed.links.map(toLinkFact),
    // Same absent-is-not-empty rule as `anchors` below: the key is omitted
    // rather than emitted as `[]` when a document has no candidates.
    lexicalReferences: parsed.lexicalReferences?.map(toLexicalReferenceFact) ?? null,
    headings: flattenHeadings(parsed.headings).map(toHeadingFact),
    // Read off the parse result, not re-derived from the bytes. This module
    // used to carry its own regex delimiter — a second implementation of
    // frontmatter delimiting, which existed only because `ParseResult` did not
    // expose the source. It does now, so the column records what the PARSER
    // said, which is the only thing a cache can actually get wrong.
    frontmatterSource: parsed.frontmatterSource ?? null,
    frontmatterFields: toFrontmatterFields(parsed.frontmatter),
    // Absent stays distinguishable from empty: both parsers omit the key rather
    // than emitting `[]`, so `null` and `[]` are different observations.
    anchors: parsed.anchors === undefined ? null : [...parsed.anchors],
    // Copied column by column rather than by reference, so the row cannot
    // alias the parse result, and `null` when absent on the `anchors`
    // precedent.
    contentMeasures:
      parsed.contentMeasures === undefined
        ? null
        : {
            wordCount: parsed.contentMeasures.wordCount,
            proseCodeUnits: parsed.contentMeasures.proseCodeUnits,
            codeBlockCodeUnits: parsed.contentMeasures.codeBlockCodeUnits,
          },
    decodedLength: parsed.content.length,
    conditions: collectConditions(parsed),
    optionalArrays: [
      { field: 'anchors', state: arrayState(parsed.anchors) },
      { field: 'parseErrors', state: arrayState(parsed.parseErrors) },
      { field: 'unresolvedReferences', state: arrayState(parsed.unresolvedReferences) },
      { field: 'lexicalReferences', state: arrayState(parsed.lexicalReferences) },
    ],
  };
}

/**
 * Classify how an optional array field was supplied.
 *
 * @param value - The field, possibly undefined
 * @returns Whether it was missing, present-and-empty, or populated
 */
function arrayState(value: readonly unknown[] | undefined): OptionalArrayState {
  if (value === undefined) {
    return 'absent';
  }
  return value.length === 0 ? 'empty' : 'present';
}

/**
 * Record top-level frontmatter keys and the runtime shape of their values.
 *
 * Shapes rather than values, and top level only. Both restrictions are load-
 * bearing: a cyclic YAML anchor makes any recursive value capture throw (so the
 * document would silently never be recorded), while `typeof`/constructor name
 * is precisely what a lossy round-trip changes — `Infinity` → `null`,
 * `Buffer` → `Object`, `Date` → `String`.
 *
 * @param frontmatter - The parsed frontmatter object, or undefined when absent
 * @returns One fact per key, sorted by key, or null when frontmatter is absent
 */
function toFrontmatterFields(frontmatter: Record<string, unknown> | undefined): FrontmatterFieldFact[] | null {
  if (frontmatter === undefined) {
    return null;
  }
  return Object.entries(frontmatter)
    .map(([key, value]) => ({ key, typeName: typeNameOf(value), valueDigest: digestValue(value) }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * A short, stable digest of a frontmatter value.
 *
 * Hand-rolled rather than `JSON.stringify` because every input this exists to
 * survive breaks that: `.inf`/`.nan` serialize to `null`, `!!binary` becomes a
 * Buffer envelope, `Date` becomes a string, and a cyclic YAML anchor throws —
 * which would mean the document is silently never recorded at all.
 *
 * @param value - Any frontmatter value
 * @returns 12 hex characters of a SHA-256 over a structural rendering
 */
function digestValue(value: unknown): string {
  return createHash('sha256').update(renderValue(value, new WeakSet())).digest('hex').slice(0, 12);
}

/**
 * Render a value structurally, tagging each node with its shape.
 *
 * Types are part of the rendering, so `1` and `'1'` do not collide, and keys are
 * sorted so an object's digest does not depend on insertion order.
 *
 * @param value - The value to render
 * @param seen - Objects already on the current path, for cycle detection
 * @returns A deterministic string
 */
function renderValue(value: unknown, seen: WeakSet<object>): string {
  if (value === null || typeof value !== 'object') {
    return `${typeNameOf(value)}:${String(value)}`;
  }
  if (seen.has(value)) {
    // A cyclic anchor. Recorded as a marker rather than followed: the fact that
    // a cycle is here is the durable observation, and following it does not
    // terminate.
    return '<cycle>';
  }
  seen.add(value);
  const rendered = Array.isArray(value)
    ? `[${value.map((item) => renderValue(item, seen)).join(',')}]`
    : `{${Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => `${key}=${renderValue(item, seen)}`)
        .join(',')}}`;
  seen.delete(value);
  return `${typeNameOf(value)}${rendered}`;
}

/**
 * Name a value's runtime shape without reading the value itself.
 *
 * @param value - Any frontmatter value
 * @returns `'null'`, a `typeof` result, or the constructor name for objects
 */
function typeNameOf(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value !== 'object') {
    return typeof value;
  }
  // Array/Date/Buffer/Object are all distinct answers here, and a lossy
  // round-trip moves a value between them.
  return (value.constructor as { name?: string } | undefined)?.name ?? 'Object';
}

/**
 * One link occurrence with its ordinal.
 *
 * The ordinal is the addressable part. `href` alone is not an identity — a
 * document may link the same target ten times, and "link 7 moved" is a
 * different finding from "a link changed target".
 */
function toLinkFact(link: ResourceLink, index: number): LinkFact {
  return {
    ordinal: index,
    href: link.href,
    text: link.text,
    type: link.type,
    line: link.line ?? null,
    nodeType: link.nodeType,
    resolvedId: link.resolvedId ?? null,
  };
}

/**
 * One lexical reference candidate with its ordinal.
 *
 * Every column is copied verbatim rather than summarised. They are all scalars
 * a lossy round-trip can silently replace with a plausible default — and one of
 * them, `inCodeSpan`, is what decides whether an `@` token counts as an import
 * at all, so a wrong value is a changed meaning rather than a missing row.
 */
function toLexicalReferenceFact(reference: LexicalReference, index: number): LexicalReferenceFact {
  return {
    ordinal: index,
    raw: reference.raw,
    line: reference.line,
    column: reference.column,
    syntacticForm: reference.syntacticForm,
    hasExtension: reference.hasExtension,
    leadingAt: reference.leadingAt,
    slashCount: reference.slashCount,
    variableExpansion: reference.variableExpansion,
    inCodeSpan: reference.inCodeSpan,
    inFence: reference.inFence,
  };
}

/**
 * One already-flattened heading, with its document-order ordinal.
 *
 * The flattening itself lives in `resources` (`flattenHeadings`) because the
 * projection's `blob_sections` rows need the identical walk; duplicating it here
 * would let the golden and the projection disagree about document order. What
 * stays here is the golden's own shape: an explicit `ordinal`, and `line`
 * widened from optional to `null` so an absent position is a recorded fact
 * rather than a missing key.
 */
function toHeadingFact(node: HeadingNode, ordinal: number): HeadingFact {
  return {
    ordinal,
    level: node.level,
    text: node.text,
    slug: node.slug,
    line: node.line ?? null,
  };
}

/**
 * Parse-time oddities, as rows over an open vocabulary.
 *
 * Adding a new kind of oddity is adding rows, never changing this shape — which
 * is the same reason the projection schema is rows rather than columns.
 */
function collectConditions(parsed: ParseResult): ConditionFact[] {
  const conditions: ConditionFact[] = [];

  if (parsed.frontmatterError !== undefined) {
    // A row is keyed by its content, whatever file had it: there is no path to ask about, and this repository's tests alone take one.
    conditions.push({ code: 'FRONTMATTER_INVALID_YAML', message: quotableFrontmatterError(parsed.frontmatterError, undefined), line: 1 });
  }
  // Valid YAML that decodes to no mapping: only the worker's decode can say so,
  // so a cache that dropped the flag would turn a sequence into "no block".
  if (parsed.frontmatterNotAMapping === true) {
    conditions.push({ code: 'FRONTMATTER_NOT_A_MAPPING', message: 'valid YAML, not a mapping', line: 1 });
  }
  for (const error of parsed.parseErrors ?? []) {
    conditions.push({
      code: 'MALFORMED_HTML',
      message: error.message,
      line: error.line ?? null,
    });
  }
  for (const reference of parsed.unresolvedReferences ?? []) {
    conditions.push({
      code: 'LINK_UNRESOLVED_REFERENCE',
      message: reference.label,
      line: reference.line,
    });
  }

  return conditions.sort(
    (a, b) => a.code.localeCompare(b.code) || (a.line ?? 0) - (b.line ?? 0) || a.message.localeCompare(b.message),
  );
}
