/**
 * The `data` extractor's `jsonl` variant (`.jsonl`, `.ndjson`): one document per record, a record
 * being a line (ended by LF, as JSON Lines says) holding anything but spaces and tabs, each read by
 * the JSON rules and placed at its real line and column in the file.
 */

import { describe, expect, it } from 'vitest';

import { extractUnder, NO_DOCUMENTS, nodeAt, rowsOf } from './helpers/data-rows.js';

const BOM = String.fromCodePoint(0xfe_ff);

/**
 * The measured size of `text`'s whole row set: the `found` of a breach of a two-byte cap, the
 * smallest the depth pre-scan (which holds an empty `{}` to the caps) passes.
 */
function bytesOf(text: string): number {
  const answer = extractUnder(text, { outputBytes: 2 }, 'jsonl');
  if (answer.outcome !== 'breach') throw new Error(`expected a breach, got ${JSON.stringify(answer)}`);
  return answer.found;
}

describe('extractDataRows jsonl: records', () => {
  it('reads one document per record and skips blank lines, a space-and-tab line included', () => {
    const rows = rowsOf('{"a": 1}\n\n \t\n[2]\n', 'jsonl');
    expect(rows.files).toStrictEqual([{ documents: 2, bom: false, nodeCount: 4, maxDepth: 1 }]);
    expect(rows.documents).toStrictEqual([
      { doc: 0, rootType: 'object', nodeCount: 2, maxDepth: 1 },
      { doc: 1, rootType: 'array', nodeCount: 2, maxDepth: 1 },
    ]);
    expect(nodeAt(rows, '/0', 1)).toMatchObject({ ordinal: 1, parent: 0, line: 4, column: 2, value: 2 });
  });

  it('places a node in record N at that record\'s real line and column', () => {
    const rows = rowsOf('{"a": 1}\n\n  {"b": {"c": 2}}', 'jsonl');
    expect(nodeAt(rows, '', 1)).toMatchObject({ ordinal: 0, line: 3, column: 3 });
    expect(nodeAt(rows, '/b/c', 1)).toMatchObject({ ordinal: 2, depth: 3, line: 3, column: 10 });
  });

  it('ends a record at LF only: a CR before it and a lone CR inside a record are JSON whitespace', () => {
    const rows = rowsOf('[1]\r\n{"a": 1,\r"b": 2}\n[3]\r\n', 'jsonl');
    expect(rows.documents.map(({ doc, rootType }) => ({ doc, rootType }))).toStrictEqual([
      { doc: 0, rootType: 'array' },
      { doc: 1, rootType: 'object' },
      { doc: 2, rootType: 'array' },
    ]);
    // Positions keep the one line index, where a lone CR is a break.
    expect(nodeAt(rows, '/b', 1)).toMatchObject({ line: 3, column: 1, value: 2 });
    expect(nodeAt(rows, '/0', 2)).toMatchObject({ line: 4, column: 2, value: 3 });
  });

  it('holds the file\'s maxDepth to the deepest record, neither the first nor the last', () => {
    expect(rowsOf('[1]\n[[1]]\n[2]', 'jsonl').files[0]?.maxDepth).toBe(2);
  });

  it('answers a file of blank lines, or no bytes, with a head row of no documents and nothing else', () => {
    for (const text of ['', '\n', ' \r\n\t\n']) expect(rowsOf(text, 'jsonl')).toStrictEqual(NO_DOCUMENTS);
  });

  it('carries the BOM flag it is given into the file row', () => {
    expect(rowsOf('{}', 'jsonl', true).files[0]?.bom).toBe(true);
  });

  it('numbers each record\'s conditions within its own document, placed in the file', () => {
    const rows = rowsOf('{"k": 1, "k": 2}\n{"k": 1, "k": 9007199254740993}', 'jsonl');
    expect(rows.conditions.map(({ doc, seq, line }) => ({ doc, seq, line }))).toStrictEqual([
      { doc: 0, seq: 0, line: 1 },
      { doc: 1, seq: 0, line: 2 },
      { doc: 1, seq: 1, line: 2 },
    ]);
    expect(rows.conditions.filter((condition) => condition.doc === 1)).toStrictEqual([
      {
        doc: 1,
        seq: 0,
        node: 2,
        code: 'DATA_DUPLICATE_KEY',
        severity: 'warning',
        message: 'The key "k" repeats in the object at the document root; the last occurrence wins.',
        line: 2,
        column: 10,
      },
      {
        doc: 1,
        seq: 1,
        node: 2,
        code: 'DATA_LOSSY_NUMBER',
        severity: 'warning',
        message: 'The number 9007199254740993 is not exactly a double; it reads as 9007199254740992.',
        line: 2,
        column: 10,
      },
    ]);
    expect(rows.nodes.filter((node) => node.pointer === '/k' && node.doc === 1).map((node) => node.shadowed)).toStrictEqual([true, false]);
  });

  it('answers each record the rows a json file of that record answers, placed on its line', () => {
    const record = '{"a": [1, 2.5, "x"], "b": {"c": null}}';
    const alone = rowsOf(record, 'json');
    const second = rowsOf(`[0]\n${record}`, 'jsonl');
    expect(second.nodes.filter((node) => node.doc === 1)).toStrictEqual(alone.nodes.map((node) => ({ ...node, doc: 1, line: 2 })));
  });
});

describe('extractDataRows jsonl: defects (the whole file is defective)', () => {
  it('refuses a bad record at its real line and column', () => {
    expect(extractUnder('{"a": 1}\n\n{"a": }\n{"b": 2}', {}, 'jsonl')).toStrictEqual({
      outcome: 'defect',
      code: 'DATA_PARSE_ERROR',
      message: 'ValueExpected at line 3, column 7',
      at: { line: 3, column: 7 },
    });
  });

  it('refuses two values on one line, records parted by a lone CR, and a record split across lines', () => {
    expect(extractUnder('{"a": 1} {"b": 2}', {}, 'jsonl')).toMatchObject({ code: 'DATA_PARSE_ERROR', at: { line: 1, column: 10 } });
    expect(extractUnder('[1]\r[2]', {}, 'jsonl')).toMatchObject({ code: 'DATA_PARSE_ERROR', at: { line: 2, column: 1 } });
    expect(extractUnder('[1]\n{"a":\n1}', {}, 'jsonl')).toMatchObject({ code: 'DATA_PARSE_ERROR', at: { line: 2, column: 6 } });
  });

  it.each([
    ['a form feed', '\f'],
    ['a no-break space', '\u00A0'],
  ])('refuses a line of only %s at that line: only spaces and tabs make a line blank', (_name, blank) => {
    expect(extractUnder(`[1]\n${blank}\n[2]`, {}, 'jsonl')).toMatchObject({ code: 'DATA_PARSE_ERROR', at: { line: 2, column: 1 } });
  });

  it('refuses a mismatched closer in a record at its real place, before the parse recurses', () => {
    expect(extractUnder('[1]\n  {"a": 1]', {}, 'jsonl')).toStrictEqual({
      outcome: 'defect',
      code: 'DATA_PARSE_ERROR',
      message: 'CloseBraceExpected at line 2, column 10',
      at: { line: 2, column: 10 },
    });
  });

  it('refuses a byte order mark anywhere but the file start, and a comment, which strict JSON forbids', () => {
    expect(extractUnder(`[1]\n${BOM}[2]`, {}, 'jsonl')).toMatchObject({ code: 'DATA_PARSE_ERROR', at: { line: 2, column: 1 } });
    expect(extractUnder('[1] // note', {}, 'jsonl')).toMatchObject({ code: 'DATA_PARSE_ERROR', at: { line: 1, column: 5 } });
  });

  it('refuses a record holding a lone surrogate at its real place', () => {
    expect(extractUnder(String.raw`[1]` + '\n' + String.raw`{"a": "x\uDC00"}`, {}, 'jsonl')).toStrictEqual({
      outcome: 'defect',
      code: 'DATA_LONE_SURROGATE',
      message: 'A string holds a lone UTF-16 surrogate at line 2, column 7',
      at: { line: 2, column: 7 },
    });
  });
});

describe('extractDataRows jsonl: output caps', () => {
  it('breaches outputRows over the whole file\'s row set', () => {
    // 4 nodes + 2 documents + 1 file = 7 rows.
    expect(extractUnder('[1]\n[2]', { outputRows: 7 }, 'jsonl')).toMatchObject({ outcome: 'rows' });
    expect(extractUnder('[1]\n[2]', { outputRows: 6 }, 'jsonl')).toStrictEqual({ outcome: 'breach', limit: 'outputRows', found: 7 });
  });

  it('stops at the record that passes outputRows, never reading a later one', () => {
    // A later record that does not parse is never reached: the rows so far already breach.
    expect(extractUnder('[1]\n[2]\n{bad', { outputRows: 6 }, 'jsonl')).toStrictEqual({ outcome: 'breach', limit: 'outputRows', found: 7 });
  });

  it('breaches outputBytes over the whole file\'s row set, not per record', () => {
    // The cap is one record's whole row set: two such records pass it only if each is held alone.
    const one = bytesOf('[1]');
    expect(extractUnder('[1]', { outputBytes: one }, 'jsonl')).toMatchObject({ outcome: 'rows' });
    expect(extractUnder('[1]\n[1]', { outputBytes: one }, 'jsonl')).toStrictEqual({ outcome: 'breach', limit: 'outputBytes', found: bytesOf('[1]\n[1]') });
  });

  it('holds each record to outputDepth, before parsing it', () => {
    const nested = (depth: number): string => `${'['.repeat(depth)}${']'.repeat(depth)}`;
    expect(extractUnder(`${nested(3)}\n${nested(3)}`, { outputDepth: 3 }, 'jsonl')).toMatchObject({ outcome: 'rows' });
    expect(extractUnder(`${nested(3)}\n${'['.repeat(100_000)}`, { outputDepth: 3 }, 'jsonl'))
      .toStrictEqual({ outcome: 'breach', limit: 'outputDepth', found: 100_000 });
  });
});
