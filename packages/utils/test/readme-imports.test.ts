/**
 * Every name the README attributes to a published entry is exported by that entry. Three shapes carry an
 * attribution, and each is read mechanically:
 *
 * 1. An `import { A, B } from '@vibe-agent-toolkit/utils[/entry]'` anywhere in the text.
 * 2. A row of the entry table: `| \`./entry\` | \`name\`, ... | ...`, every identifier in a code span of its
 *    second cell.
 * 3. A bullet under a heading that names its entries (`### Title -- \`@vibe-agent-toolkit/utils/io\``, or
 *    `\`./io\`` for a second entry): the identifier that leads each leading code span of the bullet. A name
 *    marked `(main barrel)` is checked against the root instead.
 *
 * The pending `.changes/*.md` fragments make the same attributions in prose, so a fourth, positional shape
 * reads them: a code span naming an entry (`@vibe-agent-toolkit/utils/io`, or `./io`) attributes the leading
 * identifier of every later code span on that line, and a bullet's nested bullets inherit it. A name no utils
 * entry exports is not checked (it is another package's, or a retired one). A removal is exempt at the
 * clause, not the bullet: a bullet whose first line says a name set LEFT an entry ("left the root barrel",
 * "removed from `./x`", "deleted from `./x`", "moved from `./x`", "no longer on|in|from `./x`") does not
 * require the names attributed to THAT source entry to still be there. Every other attribution in the bullet
 * is still checked, a destination ("for `./io`", "to `./io`", "now on `./io`") above all. The phrase is
 * matched as a phrase: "left to right" and "the read that left a" name no source, so exempt nothing.
 *
 * The names come from the built declarations, the same source as `subpath-exports.test.ts`.
 */

import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { safePath } from '../src/path.js';

import { declaredNamesByEntry, PACKAGE_DIR } from './declared-exports.js';

const PACKAGE = '@vibe-agent-toolkit/utils';
const README = readFileSync(`${PACKAGE_DIR}/README.md`, 'utf8');
/** An entry the compiler API reads no declarations for (the ESLint plugin is CommonJS). */
const UNREAD_ENTRIES = new Set(['./eslint', './package.json']);

interface Attribution {
  readonly line: number;
  readonly name: string;
  /** The entries any of which may export the name. */
  readonly entries: readonly string[];
}

/** `@vibe-agent-toolkit/utils/io` -> `./io`; the bare package -> `.`. */
function entryOfSpecifier(specifier: string): string {
  return specifier === PACKAGE ? '.' : `.${specifier.slice(PACKAGE.length)}`;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

function identifiersOf(codeSpan: string): string[] {
  const leading = /^[A-Za-z_$][\w$]*/u.exec(codeSpan.trim());
  return leading === null ? [] : [leading[0]];
}

/** The contents of every backtick code span in `text`, in order. */
function codeSpans(text: string): string[] {
  const spans: string[] = [];
  let open = text.indexOf('`');
  while (open !== -1) {
    const close = text.indexOf('`', open + 1);
    if (close === -1) break;
    spans.push(text.slice(open + 1, close));
    open = text.indexOf('`', close + 1);
  }
  return spans;
}

/** Shape 1: named imports from the package or one of its subpaths. */
function importAttributions(text: string): Attribution[] {
  const found: Attribution[] = [];
  const marker = `from '${PACKAGE}`;
  let at = text.indexOf(marker);
  while (at !== -1) {
    const specifierEnd = text.indexOf("'", at + marker.length);
    const specifier = text.slice(at + "from '".length, specifierEnd);
    const braceEnd = text.lastIndexOf('}', at);
    const braceStart = text.lastIndexOf('{', braceEnd);
    // Only a named import: nothing but whitespace between the closing brace and `from`.
    if (specifierEnd !== -1 && braceEnd !== -1 && braceStart !== -1 && text.slice(braceEnd + 1, at).trim() === '' && /^[\w/-]*$/u.test(specifier.slice(PACKAGE.length))) {
      for (const part of text.slice(braceStart + 1, braceEnd).split(',')) {
        const name = part.trim().replace(/^type\s+/u, '').split(' as ')[0] ?? '';
        if (name !== '') found.push({ line: lineOf(text, at), name, entries: [entryOfSpecifier(specifier)] });
      }
    }
    at = text.indexOf(marker, at + marker.length);
  }
  return found;
}

/** Shape 2: the entry table's rows. */
function tableAttributions(text: string): Attribution[] {
  const found: Attribution[] = [];
  for (const [index, row] of text.split('\n').entries()) {
    if (!row.startsWith('| `.')) continue;
    const cells = row.split('|');
    const entry = (cells[1] ?? '').trim().replaceAll('`', '');
    for (const span of codeSpans(cells[2] ?? '')) {
      for (const name of identifiersOf(span)) found.push({ line: index + 1, name, entries: [entry] });
    }
  }
  return found;
}

/** The entries a heading names: its full specifiers and its `./entry` spans. */
function headingEntries(heading: string): string[] {
  const entries = new Set<string>();
  for (const span of codeSpans(heading)) {
    if (span === PACKAGE || span.startsWith(`${PACKAGE}/`)) entries.add(entryOfSpecifier(span));
    else if (span.startsWith('./')) entries.add(span);
  }
  if (heading.includes('barrel')) entries.add('.');
  return [...entries];
}

/** The leading code spans of a bullet (`- \`a\` / \`b\` - ...`), and whether `(main barrel)` follows them. */
function bulletLead(row: string): { spans: string[]; mainBarrel: boolean } | undefined {
  if (!row.startsWith('- `')) return undefined;
  const spans: string[] = [];
  let rest = row.slice(2);
  while (rest.startsWith('`')) {
    const close = rest.indexOf('`', 1);
    if (close === -1) break;
    spans.push(rest.slice(1, close));
    rest = rest.slice(close + 1);
    if (rest.startsWith(' / ')) rest = rest.slice(3);
  }
  return { spans, mainBarrel: rest.startsWith(' (main barrel)') };
}

/** Shape 3: the bullets of a section whose heading names its entries. */
function bulletAttributions(text: string): Attribution[] {
  const found: Attribution[] = [];
  let entries: string[] = [];
  for (const [index, row] of text.split('\n').entries()) {
    if (row.startsWith('#')) {
      entries = row.startsWith('### ') ? headingEntries(row) : [];
      continue;
    }
    const lead = bulletLead(row);
    if (lead === undefined || entries.length === 0) continue;
    for (const span of lead.spans) {
      for (const name of identifiersOf(span)) found.push({ line: index + 1, name, entries: lead.mainBarrel ? ['.'] : entries });
    }
  }
  return found;
}

/** A removal phrase followed by the entry it leaves: "left the root barrel", "removed from `./x`", "no longer on `./x`". */
const REMOVAL_CLAUSE = /\b(?:left|(?:removed|deleted|moved) from|no longer (?:on|in|from|exported (?:by|from)))\s+(?:the )?(root barrel|`[^`]+`)/iu;
const FRAGMENTS_DIR = safePath.join(PACKAGE_DIR, '../../.changes');

/** The entry a code span names, `null` for another package's specifier, `undefined` for neither. */
function entryOfSpan(span: string, entries: ReadonlySet<string>): string | null | undefined {
  if (span === PACKAGE || span.startsWith(`${PACKAGE}/`)) return entryOfSpecifier(span);
  if (span.startsWith('@vibe-agent-toolkit/')) return null;
  return entries.has(span) ? span : undefined;
}

/** The entry a bullet's first line says names LEFT (its removal clause's source), `undefined` when it states none. */
function removalSourceOf(row: string, entries: ReadonlySet<string>): string | undefined {
  const named = REMOVAL_CLAUSE.exec(row)?.[1];
  if (named === undefined) return undefined;
  if (named.toLowerCase() === 'root barrel') return '.';
  return entryOfSpan(named.slice(1, -1), entries) ?? undefined;
}

/** Each code span of a line, and whether an article ("a", "an", "the") introduces it as a mention. */
function spansWithMention(row: string): { span: string; mention: boolean }[] {
  return [...row.matchAll(/(\b(?:a|an|the) )?`([^`]+)`/giu)].map((match) => ({ span: match[2] ?? '', mention: match[1] !== undefined }));
}

/**
 * Shape 4: the names a changelog fragment's prose attributes to a utils entry, by position. The entry a
 * line's code spans name governs the identifiers after it (a line that opens with a name before any entry
 * takes the line's first entry), and a nested bullet or a wrapped line inherits it. Not attributions: a
 * span an article introduces ("throws a `VatError`" mentions a type), and a name attributed to the source
 * entry of the removal clause in its bullet's first line (see the header).
 */
function fragmentAttributions(text: string, exportedBy: Map<string, { all: ReadonlySet<string> }>): Attribution[] {
  const everyName = new Set([...exportedBy.values()].flatMap(({ all }) => [...all]));
  const entries = new Set(exportedBy.keys());
  const found: Attribution[] = [];
  const open: { indent: number; entry: string | null }[] = [];
  let fenced = false;
  let removedFrom: string | undefined;
  for (const [index, row] of text.split('\n').entries()) {
    if (row.trimStart().startsWith('```')) fenced = !fenced;
    if (fenced || row.trim() === '') continue;
    const indent = row.length - row.trimStart().length;
    const startsBlock = row.trimStart().startsWith('- ') || !row.startsWith(' ');
    if (startsBlock) {
      while ((open.at(-1)?.indent ?? -1) >= indent) open.pop();
      removedFrom = removalSourceOf(row, entries);
    }
    const spans = spansWithMention(row);
    const first = spans.map(({ span }) => entryOfSpan(span, entries)).find((entry) => entry !== undefined);
    const current = walkLineSpans(spans, open.at(-1)?.entry ?? first ?? null, entries, (span, entry) => {
      if (entry === removedFrom) return;
      for (const name of identifiersOf(span)) if (everyName.has(name)) found.push({ line: index + 1, name, entries: [entry] });
    });
    if (startsBlock) open.push({ indent, entry: current });
    else if (open.length > 0) open[open.length - 1] = { indent: open.at(-1)?.indent ?? 0, entry: current };
  }
  return found;
}

/** Walks a line's spans in order, reporting each unintroduced non-entry span with the entry in force; returns the entry left in force. */
function walkLineSpans(
  spans: readonly { span: string; mention: boolean }[],
  start: string | null,
  entries: ReadonlySet<string>,
  report: (span: string, entry: string) => void,
): string | null {
  let current = start;
  for (const { span, mention } of spans) {
    const named = entryOfSpan(span, entries);
    if (named !== undefined) current = named;
    else if (current !== null && !mention) report(span, current);
  }
  return current;
}

/** Each attribution that no entry it names exports, as `line: name (entries)`. */
function misattributed(attributions: readonly Attribution[], exportedBy: Map<string, { all: ReadonlySet<string> }>): string[] {
  return attributions
    .filter(({ entries }) => entries.every((entry) => !UNREAD_ENTRIES.has(entry)))
    .filter(({ name, entries }) => !entries.some((entry) => exportedBy.get(entry)?.all.has(name) === true))
    .map(({ line, name, entries }) => `line ${line}: ${name} is not exported by ${entries.join(' or ')}`);
}

describe('the README names each entry\'s exports truthfully', () => {
  const exportedBy = declaredNamesByEntry();

  it('reads attributions of every shape, so a reformat cannot silently empty the check', () => {
    expect(importAttributions(README).length).toBeGreaterThan(5);
    expect(tableAttributions(README).length).toBeGreaterThan(50);
    expect(bulletAttributions(README).length).toBeGreaterThan(100);
  });

  it('every named import is exported by the entry it imports from', () => {
    expect(misattributed(importAttributions(README), exportedBy)).toEqual([]);
  });

  it('every name in the entry table is exported by its row\'s entry', () => {
    expect(misattributed(tableAttributions(README), exportedBy)).toEqual([]);
  });

  it('every bullet under an entry heading is exported by one of that heading\'s entries', () => {
    expect(misattributed(bulletAttributions(README), exportedBy)).toEqual([]);
  });

  it('every pending changelog fragment names the entry that really exports each utils name it cites', () => {
    const failures = readdirSync(FRAGMENTS_DIR)
      .filter((file) => file.endsWith('.md') && file !== 'README.md')
      .flatMap((file) => {
        const attributions = fragmentAttributions(readFileSync(safePath.join(FRAGMENTS_DIR, file), 'utf8'), exportedBy);
        return misattributed(attributions, exportedBy).map((failure) => `${file} ${failure}`);
      });
    expect(failures).toEqual([]);
  });

  it('reads fragment attributions, skips a removal line, and flags a misattributed name', () => {
    const planted = '- `@vibe-agent-toolkit/utils`: `FsLookupCache` is new.\n- `FsLookupCache` is removed from `@vibe-agent-toolkit/utils`.\n';
    expect(misattributed(fragmentAttributions(planted, exportedBy), exportedBy)).toEqual(['line 1: FsLookupCache is not exported by .']);
  });

  it('flags a wrong destination inside a removal bullet', () => {
    const planted = '- `TextTooLargeError` left the root barrel for `./io`.\n';
    expect(misattributed(fragmentAttributions(planted, exportedBy), exportedBy)).toEqual(['line 1: TextTooLargeError is not exported by ./io']);
  });

  it('skips a name attributed to the source entry of a removal clause', () => {
    const planted = '- Removed from `./io`: `FsLookupCache`. It is still on `.`.\n- `FsLookupCache` left the root barrel.\n';
    expect(misattributed(fragmentAttributions(planted, exportedBy), exportedBy)).toEqual([]);
  });

  it('does not treat "left to right" prose as a removal', () => {
    const planted = '- On `./io`, `safePath` reads left to right, and the read that left `safePath` behind.\n';
    expect(misattributed(fragmentAttributions(planted, exportedBy), exportedBy)).toEqual(['line 1: safePath is not exported by ./io', 'line 1: safePath is not exported by ./io']);
  });

  it('flags a name the entry does not export', () => {
    const planted = importAttributions("import { TextTooLargeError } from '@vibe-agent-toolkit/utils/io';");
    expect(misattributed(planted, exportedBy)).toEqual(['line 1: TextTooLargeError is not exported by ./io']);
  });
});
