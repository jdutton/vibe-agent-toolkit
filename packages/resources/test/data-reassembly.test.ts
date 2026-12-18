import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

import { reassembleDocuments } from '../src/projection/data-reassembly.js';
import type { DataVariant } from '../src/schemas/projection-data.js';

import { rowsOf } from './helpers/data-rows.js';

/** The reassembled value of each document of `text`. */
function valuesOf(text: string, variant: DataVariant): unknown[] {
  return reassembleDocuments(rowsOf(text, variant)).map((document) => document.value);
}

/** What the `yaml` package itself reads `text` as, under the extractor's options: `[null]` for no documents. */
function yamlOracle(text: string): unknown[] {
  const documents = parseAllDocuments(text, { version: '1.2', uniqueKeys: false, merge: false });
  if (!Array.isArray(documents)) throw new TypeError('expected documents');
  return documents.length === 0 ? [null] : documents.map((document) => document.toJS() as unknown);
}

/**
 * How deep a minimal recursive function gets on this thread before the stack overflows. Measured
 * here, never written as a literal: a vitest worker and the main thread have different stacks.
 * Any recursive reassembly spends at least this probe's frame per level, so it overflows sooner.
 */
function overflowingDepth(): number {
  let depth = 0;
  const descend = (): void => {
    depth += 1;
    descend();
  };
  try {
    descend();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return depth;
}

/** Each case's text, variant and the values it reassembles to. */
const CASES: readonly (readonly [string, DataVariant, unknown[]])[] = [
  ['{"a": 1, "a": 2}', 'json', [{ a: 2 }]],
  ['{"a": {"x": 1}, "a": {"y": 2}}', 'json', [{ a: { y: 2 } }]],
  ['[9007199254740993, 1.0, 0.1, true, null, "s"]', 'json', [[9_007_199_254_740_992, 1, 0.1, true, null, 's']]],
  ['"scalar"', 'json', ['scalar']],
  ['{"__proto__": {"p": 1}}', 'json', [JSON.parse('{"__proto__": {"p": 1}}')]],
  ['{\n // c\n "a": [1,],\n}', 'jsonc', [{ a: [1] }]],
  ['base: &b {x: 1}\nuse: *b\n', 'yaml', [{ base: { x: 1 }, use: { x: 1 } }]],
  ['n: !!str 7\n<<: {m: 1}\n', 'yaml', [{ n: '7', '<<': { m: 1 } }]],
  ['a: 1\n---\n- x\n', 'yaml', [{ a: 1 }, ['x']]],
  ['1: a\ntrue: b\n', 'yaml', [{ '1': 'a', true: 'b' }]],
  ['', 'yaml', [null]],
  ['# only a comment\n', 'yaml', [null]],
  ['---\n---\n', 'yaml', [null, null]],
];

/** The texts of the cases in `variant`, for the agreement checks against that format's own reader. */
function textsIn(variant: DataVariant): string[] {
  return CASES.filter(([, caseVariant]) => caseVariant === variant).map(([text]) => text);
}

describe('reassembleDocuments', () => {
  it.each(CASES)('reassembles %j (%s)', (text, variant, expected) => {
    expect(valuesOf(text, variant)).toEqual(expected);
  });

  it.each(textsIn('json'))(
    'agrees with JSON.parse on %j',
    (text) => {
      expect(valuesOf(text, 'json')).toEqual([JSON.parse(text)]);
    },
  );

  it.each(textsIn('yaml'))(
    'agrees with the yaml package on %j',
    (text) => {
      expect(valuesOf(text, 'yaml')).toEqual(yamlOracle(text));
    },
  );

  it('reads a negative zero as -0', () => {
    const [value] = valuesOf('-0', 'json');
    expect(Object.is(value, -0)).toBe(true);
    expect(Object.is(valuesOf('0', 'json')[0], 0)).toBe(true);
  });

  it('answers document 0 holding null when the stream has no documents', () => {
    const [only, ...rest] = reassembleDocuments(rowsOf('', 'yaml'));
    expect(rest).toEqual([]);
    expect(only?.doc).toBe(0);
    expect(only?.lines.size).toBe(0);
    expect(reassembleDocuments({ documents: [], nodes: [] })).toEqual([{ doc: 0, value: null, lines: new Map() }]);
  });

  it('numbers each document in doc order', () => {
    expect(reassembleDocuments(rowsOf('a: 1\n---\n- x\n', 'yaml')).map((document) => document.doc)).toEqual([0, 1]);
  });

  it('reads rows in any order: documents and nodes reversed reassemble as in order', () => {
    const rows = rowsOf('a: [1, 2, {b: 3}]\nc: 4\n---\n- x\n- [y, z]\n', 'yaml');
    const reversed = reassembleDocuments({ documents: rows.documents.toReversed(), nodes: rows.nodes.toReversed() });
    expect(reversed).toEqual(reassembleDocuments(rows));
    expect(reversed.map((document) => document.value)).toEqual([{ a: [1, 2, { b: 3 }], c: 4 }, ['x', ['y', 'z']]]);
  });

  it('maps each node pointer to its line', () => {
    const [document] = reassembleDocuments(rowsOf('{\n  "a": {\n    "b": [\n      1\n    ]\n  }\n}', 'json'));
    expect([...(document?.lines ?? [])]).toEqual([['', 1], ['/a', 2], ['/a/b', 3], ['/a/b/0', 4]]);
  });

  it('maps no pointer under a shadowed node', () => {
    const [document] = reassembleDocuments(rowsOf('{"a": {"x": 1},\n"a": 2}', 'json'));
    expect(document?.lines.get('/a')).toBe(2);
    expect(document?.lines.has('/a/x')).toBe(false);
  });

  it('reassembles a nesting far deeper than the call stack allows', () => {
    // Past the measured overflow, so the test can never be vacuous on a thread with a bigger stack.
    const depth = overflowingDepth() + 1000;
    const nodes = Array.from({ length: depth }, (_, ordinal) => ({
      doc: 0, ordinal, parent: ordinal === 0 ? null : ordinal - 1, pointer: '/0'.repeat(ordinal), key: null, idx: ordinal === 0 ? null : 0,
      type: 'array' as const, value: null, lexeme: null, shadowed: false, line: 1,
    }));
    const [document] = reassembleDocuments({ documents: [{ doc: 0 }], nodes });
    // Walked by a loop: a recursive comparison would overflow on the very nesting under test.
    let level: unknown = document?.value;
    let found = 0;
    while (Array.isArray(level)) {
      found += 1;
      level = level[0];
    }
    expect(found).toBe(depth);
  });
});
