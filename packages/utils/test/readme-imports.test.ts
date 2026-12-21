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
 * The names come from the built declarations, the same source as `subpath-exports.test.ts`.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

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

  it('flags a name the entry does not export', () => {
    const planted = importAttributions("import { TextTooLargeError } from '@vibe-agent-toolkit/utils/io';");
    expect(misattributed(planted, exportedBy)).toEqual(['line 1: TextTooLargeError is not exported by ./io']);
  });
});
