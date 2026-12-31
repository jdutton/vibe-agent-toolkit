/**
 * Public rewriter helpers built on FrontmatterEditor and shared callback
 * shape `(href: string) => string`.
 *
 * Three layers:
 *   1. rewriteFrontmatterUriReferencesFromSchema — schema-driven; used by
 *      VAT packager and by schema-aware adopter scripts.
 *   2. rewriteFrontmatterFieldsAtPaths — path-driven; used by ad-hoc
 *      adopter scripts (no JSON Schema available; field paths known by
 *      convention).
 *   3. rewriteBodyLinks — standalone body-side counterpart. Parallel to
 *      `transformContent` but with a callback model instead of templates.
 *
 * All three inherit {@link FrontmatterEditor}'s round-trip identity contract:
 * a rewrite that changes no href must leave the document byte-identical.
 */

import { isNode } from '@vibe-agent-toolkit/utils/yaml';

import type { FrontmatterEditor } from './frontmatter-editor.js';
import { jsonPointerToPath } from './json-pointer-path.js';
import type { SchemaClosure } from './schema-loader.js';
import { walkFrontmatterUriReferences } from './schema-uri-walker.js';

/**
 * Normalize a value returned by `FrontmatterEditor.get(path)` into plain JS.
 *
 * The underlying yaml library's `getIn(path, false)` unwraps scalar leaves to
 * JS primitives but leaves YAMLMap / YAMLSeq collections as Node instances.
 * The rewriter helpers reason in terms of JS values (arrays, strings), so we
 * unwrap collection Nodes here once at the boundary.
 */
function toPlainJs(value: unknown): unknown {
  if (isNode(value)) return value.toJSON();
  return value;
}

/** Type for the rewrite policy callback — same shape for body and frontmatter. */
export type RewriteHref = (href: string) => string;

/**
 * Apply `rewriteHref` to every frontmatter scalar whose schema position has
 * a URI-family `format`, in any file of the schema closure (from
 * `loadSchema(...).closure`, or `compileSchema(...).closure` for a schema held in memory).
 * Preserves comments via FrontmatterEditor.
 */
export function rewriteFrontmatterUriReferencesFromSchema(
  editor: FrontmatterEditor,
  closure: SchemaClosure,
  rewriteHref: RewriteHref,
): void {
  const frontmatter = editor.get([]);
  if (frontmatter === undefined || frontmatter === null) return;
  if (typeof frontmatter !== 'object') return;

  const captures = walkFrontmatterUriReferences(frontmatter, closure);
  for (const capture of captures) {
    const path = jsonPointerToPath(capture.pointer);
    if (path.length === 0) continue;
    const newValue = rewriteHref(capture.value);
    if (newValue === capture.value) continue;
    const lastSegment = path.at(-1);
    if (typeof lastSegment === 'number') {
      const parentPath = path.slice(0, -1);
      editor.setArrayItem(parentPath, lastSegment, newValue);
    } else {
      editor.set(path, newValue);
    }
  }
}

interface ParsedPath {
  segments: readonly (string | number)[];
  isArray: boolean;
}

function parsePathPattern(pattern: string): ParsedPath {
  const isArray = pattern.endsWith('[]');
  const cleaned = isArray ? pattern.slice(0, -2) : pattern;
  const segments = cleaned.split('.');
  return { segments, isArray };
}

function rewriteArrayPath(
  editor: FrontmatterEditor,
  segments: readonly (string | number)[],
  value: unknown,
  rewriteHref: RewriteHref,
): void {
  if (!Array.isArray(value)) return;
  for (const [i, item] of value.entries()) {
    if (typeof item !== 'string') continue;
    const newValue = rewriteHref(item);
    if (newValue !== item) editor.setArrayItem(segments, i, newValue);
  }
}

function rewriteScalarPath(
  editor: FrontmatterEditor,
  segments: readonly (string | number)[],
  value: unknown,
  rewriteHref: RewriteHref,
): void {
  if (typeof value !== 'string') return;
  const newValue = rewriteHref(value);
  if (newValue !== value) editor.set(segments, newValue);
}

/**
 * Apply `rewriteHref` to specific frontmatter fields named by explicit
 * dotted paths. Used by adopter scripts that know which fields hold
 * references without a JSON Schema.
 *
 * Path syntax:
 *   - 'name'            — top-level scalar
 *   - 'name[]'          — array of strings (rewrite each string item)
 *   - 'meta.parent'     — dotted nested scalar
 *   - 'meta.refs[]'     — dotted nested array of strings
 *
 * Missing paths are silent no-ops. Non-string values are skipped.
 */
export function rewriteFrontmatterFieldsAtPaths(
  editor: FrontmatterEditor,
  paths: readonly string[],
  rewriteHref: RewriteHref,
): void {
  for (const pattern of paths) {
    const { segments, isArray } = parsePathPattern(pattern);
    const value = toPlainJs(editor.get(segments));
    if (value === undefined || value === null) continue;
    if (isArray) {
      rewriteArrayPath(editor, segments, value, rewriteHref);
    } else {
      rewriteScalarPath(editor, segments, value, rewriteHref);
    }
  }
}

/**
 * Inline + reference-style link patterns.
 *
 * ⚠️ These do NOT match `transformContent`'s contract, and the gap has WIDENED.
 * `transformContent` no longer replays a regex at all: it splices each parsed
 * link at its own `[startOffset, endOffset)` span, so on `[![alt](img.png)](url)`
 * it now rewrites the OUTER href `url` and re-emits the nested image verbatim.
 * `rewriteBodyLinks` still matches the INNER image href and rewrites that.
 *
 * ⛔ **Do not "fix" this by copying the span approach.** This function's whole
 * signature is `(body, rewriteHref)` — it receives no parsed links, so it has no
 * spans to splice and cannot acquire any without an API change. Which grammar is
 * correct here stays a product call about what a link IS, not a cleanup, and this
 * regex is on the parse hot path. The divergence is pinned by
 * `packages/resources/test/link-grammar-divergence.test.ts`, which asserts both
 * answers so neither can drift unnoticed.
 *
 * (For the record of what changed: `content-transform.ts`'s `MARKDOWN_LINK_REGEX`
 * excludes `[` from the link text (`[^[\]]`) and this one does not (`[^\]]`), so
 * the two regexes disagreed on nested brackets. Before the span rewrite,
 * `transformContent` did not rewrite the construct at ALL — it looked up the
 * inner href, missed, and left the link untouched.)
 */
// The `(?<!\[)` is load-bearing, not cosmetic. Without it a run of `[` with no
// closing bracket makes the engine restart the `[^\]]*` scan at EVERY bracket,
// which is quadratic: measured 2,632 ms on 40k brackets. Because any match
// starting at the second `[` of a run is also matchable from the first (the
// negated class admits `[`), skipping non-initial brackets loses no match and
// makes the scan linear — the same input drops to 0.1 ms.
const INLINE_LINK_REGEX = /(?<!\[)\[([^\]]*)\]\(([^)]*)\)/g;
// The `\s*` and the capture must not both be able to match a space — that
// ambiguity is what made the old `\s*(.+)` form backtrack super-linearly.
// Requiring the destination to start with `\S` makes them disjoint while
// keeping CommonMark's destination-on-the-next-line form working. The only
// input that behaves differently is a whitespace-only destination, which both
// callers `.trim()` to '' and then fail to find in the registry regardless.
const DEFINITION_LINK_REGEX = /^\[([^\]]*)\]:\s*(\S[^\n]*)$/gm;

/**
 * Apply `rewriteHref` to every inline-link and reference-definition href in
 * a markdown body. Parallel to `transformContent` but with a callback model
 * — appropriate for adopter scripts and for any caller that wants a
 * per-href rewrite without rule/template ceremony.
 *
 * `rewriteHref` receives the raw href (including any fragment) and returns
 * the new href. Returning the same string is a no-op for that link.
 */
export function rewriteBodyLinks(body: string, rewriteHref: RewriteHref): string {
  let out = body.replaceAll(INLINE_LINK_REGEX, (full, text: string, href: string) => {
    const next = rewriteHref(href);
    return next === href ? full : `[${text}](${next})`;
  });
  out = out.replaceAll(DEFINITION_LINK_REGEX, (full, ref: string, href: string) => {
    const trimmed = href.trim();
    const next = rewriteHref(trimmed);
    return next === trimmed ? full : `[${ref}]: ${next}`;
  });
  return out;
}
