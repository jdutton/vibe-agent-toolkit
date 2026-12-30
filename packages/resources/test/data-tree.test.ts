/** What a map of a data file is given, held to the rows `data` makes of the same text, which are the oracle. */

import type { DataKind } from '@vibe-agent-toolkit/schema/module-types';
import { describe, expect, it } from 'vitest';

import { mapFile, type MapOutcome } from '../src/modules/map-file.js';
import { DEFAULT_PARSE_LIMITS, type ParseLimits } from '../src/parse-limits.js';
import { type ExtractedDataNode, readDataTree } from '../src/projection/data-extractor.js';

import { extractUnder, rowsOf } from './helpers/data-rows.js';
import { dataAnswering, jobsHere, loadedAs } from './helpers/map-modules.js';

const KINDS: readonly DataKind[] = ['json', 'jsonc', 'jsonl', 'yaml'];

/** What the one row of a map says, whose `body` answers for a `file`. */
async function answered(body: string, text: string, kind: DataKind, limits: Partial<ParseLimits> = {}): Promise<MapOutcome> {
  const map = await loadedAs(kind, dataAnswering(body, KINDS));
  const [outcome] = await mapFile(jobsHere(undefined, undefined, limits), [map], { kind, text, byteLength: Buffer.byteLength(text) }, { keepPrinted: false });
  return outcome as MapOutcome;
}
async function said(body: string, text: string, kind: DataKind = 'yaml'): Promise<unknown> {
  const outcome = await answered(body, text, kind);
  if (outcome.state !== 'facts') throw new Error(`${outcome.code}: ${outcome.message} ${String(outcome.thrown)}`);
  return JSON.parse(String(outcome.rows['answers']?.[0]?.['value']));
}

type Holder = Record<string | number, unknown>;
function plain({ type, value }: ExtractedDataNode): unknown {
  if (type === 'object') return {};
  return type === 'array' ? [] : value;
}
/** Each document's value, put together again from the rows `data__values` answers with: those no later key shadows. */
function valuesByRows(text: string, kind: DataKind): unknown[] {
  const { nodes, documents } = rowsOf(text, kind);
  return documents.map(({ doc }) => {
    const made = new Map<number | null, unknown>();
    for (const node of nodes.filter((each) => each.doc === doc && !each.shadowed)) {
      const value = plain(node);
      made.set(node.ordinal, value);
      if (node.parent !== null) Object.defineProperty(made.get(node.parent) as Holder, node.key ?? node.idx ?? '', { value, enumerable: true, configurable: true, writable: true });
    }
    return made.get(0);
  });
}

/** As text, the keys of each object in one order, `__proto__` among them. */
const spelled = (value: unknown): string => JSON.stringify(value, (_key, held: unknown) => (
  typeof held === 'object' && held !== null && !Array.isArray(held) ? Object.entries(held).toSorted(([a], [b]) => (a < b ? -1 : 1)) : held));

describe('`value` is what `data__values` says', () => {
  it.each<readonly [string, string, DataKind]>([
    ['every type', '{"a": [1, "b", true, false, null, {}], "c": {"d": []}}', 'json'],
    ['a repeated key', '{"a": {"x": 1}, "b": 2, "a": {"y": 3}}', 'json'],
    ['`__proto__`, and names an object is born with', '{"__proto__": {"a": 1}, "constructor": 2, "toString": 3, "__proto__": 4}', 'json'],
    ['numbers', '[-0, 1.10, 9007199254740993, 1e3]', 'json'],
    ['escapes', String.raw`{"\u0061\n": "\ud83d\ude00"}`, 'json'],
    ['comments and a last comma', '{ // one\n "a": 1, /* two */ "b": [2,],\n}', 'jsonc'],
    ['records, blank lines and CRLF', '{"a": 1}\r\n\r\n  \n[2]\n"three"', 'jsonl'],
    ['no record', '\n', 'jsonl'],
    ['an alias', 'a: &x {k: [1, 2]}\nb: *x\nc: [*x, *x]\n', 'yaml'],
    ['an alias in what an alias names', 'a: &x [1]\nb: &y [*x, 2]\nc: *y\n', 'yaml'],
    ['an anchor given twice', 'a: &x 1\nb: *x\nc: &x 2\nd: *x\n', 'yaml'],
    ['an alias used as a key', 'a: &x name\n*x : 1\n', 'yaml'],
    ['an alias of no text used as a key', 'a: &x [1, 2]\n*x : 1\n', 'yaml'],
    ['an anchor on a key, and inside one', '&k name: 1\n? [&in deep, 2]\n: *in\nz: *k\n', 'yaml'],
    ['a repeated key', 'a: 1\nb: 2\na: 3\n', 'yaml'],
    ['keys that are no text', '1: a\ntrue: b\n~: c\n[x, y]: d\n? {k: 1} # why\n: e\n0x1F: f\n: g\n', 'yaml'],
    ['a key as text, and the same one as a number', '1: a\n"1": b\n', 'yaml'],
    ['`__proto__`', '__proto__: {a: 1}\nb: {__proto__: 2}\n', 'yaml'],
    ['`<<`', 'a: &x {k: 1}\nb:\n  <<: *x\n  l: 2\n', 'yaml'],
    ['a second document', 'a: 1\n---\n- 2\n---\n', 'yaml'],
    ['no document', '# nothing\n', 'yaml'],
    ['numbers', '[0x1F, 0o17, -0.0, +1, 1.10, 1e3]', 'yaml'],
    ['tags', 'a: !!str 1\nb: !tool {c: 2}\nd: !!binary aGk=\ne: ! 3\n', 'yaml'],
    ['texts of every style', 'a: |\n  one\n\n  two\n\nb: >-\n  folded\n  text\nc: "d\\n"\nd: \'e\'\ne: two\n  lines\n', 'yaml'],
    ['empty values', 'a:\nb: # why\nc:\n  -\n  - !!str\n? d\n', 'yaml'],
  ])('%s: %j', async (_what, text, kind) => {
    const values = await said('JSON.stringify(file.tree.documents.map(({ value }) => value))', text, kind);
    expect(spelled(values)).toBe(spelled(valuesByRows(text, kind)));
  });

  it('a number JSON cannot spell too', async () => {
    expect(await said("JSON.stringify(file.tree.documents[0].items.map(({ value, lexeme }) => [String(value), typeof value, lexeme]))", '[.inf, -.INF, .nan, 1e400]'))
      .toStrictEqual([['Infinity', 'number', '.inf'], ['-Infinity', 'number', '-.INF'], ['NaN', 'number', '.nan'], ['Infinity', 'number', '1e400']]);
  });
});

/** Each node as it is written: its type, its text and its tag, a key before its value. */
const WRITTEN = `(() => { const all = []; const visit = (node) => {
  all.push([node.type, file.text.slice(node.start, node.end), ...node.tag === null ? [] : [node.tag]]);
  if (node.type === 'array') node.items.forEach(visit);
  if (node.type === 'object') for (const { key, value } of node.entries) { visit(key); visit(value); }
}; file.tree.documents.forEach(visit); return JSON.stringify(all); })()`;

describe('a node says how it is written', () => {
  it.each<readonly [string, DataKind, string, unknown]>([
    ['JSON', 'json', ' {"a": [1.10, "b"]} ', [['object', '{"a": [1.10, "b"]}'], ['string', '"a"'], ['array', '[1.10, "b"]'], ['number', '1.10'], ['string', '"b"']]],
    ['records of one file', 'jsonl', '{"a": 1}\n [2]\n', [['object', '{"a": 1}'], ['string', '"a"'], ['number', '1'], ['array', '[2]'], ['number', '2']]],
    ['a repeated key', 'json', '{"a": 1, "a": 2}', [['object', '{"a": 1, "a": 2}'], ['string', '"a"'], ['number', '1'], ['string', '"a"'], ['number', '2']]],
    ['an alias', 'yaml', 'a: &x b # c\nd: *x # e\n', [['object', 'a: &x b # c\nd: *x'], ['string', 'a'], ['string', 'b'], ['string', 'd'], ['alias', '*x']]],
    ['tags', 'yaml', '- !!str 1\n- !tool {a: b}\n', [['array', '- !!str 1\n- !tool {a: b}'], ['string', '1', 'tag:yaml.org,2002:str'], ['object', '{a: b}', '!tool'], ['string', 'a'], ['string', 'b']]],
    ['a block that ends where its last value does', 'yaml', 'a:\n  - b # c\n\n# d\ne: f\n# g\n', [['object', 'a:\n  - b # c\n\n# d\ne: f'], ['string', 'a'], ['array', '- b'], ['string', 'b'], ['string', 'e'], ['string', 'f']]],
    ['a text in a block', 'yaml', 'a: |+ # c\n  b  \n\n  c\n\n\nd: >\n', [['object', 'a: |+ # c\n  b  \n\n  c\n\n\nd: >'], ['string', 'a'], ['string', '|+ # c\n  b  \n\n  c'], ['string', 'd'], ['string', '>']]],
    ['an empty list and an empty map', 'yaml', 'a: []\nb: {}\n', [['object', 'a: []\nb: {}'], ['string', 'a'], ['array', '[]'], ['string', 'b'], ['object', '{}']]],
    ['a text in a block of CRLF lines', 'yaml', 'a: |\r\n  b\r\n\r\nc: 1\r\n', [['object', 'a: |\r\n  b\r\n\r\nc: 1'], ['string', 'a'], ['string', '|\r\n  b'], ['string', 'c'], ['number', '1']]],
  ])('%s', async (_what, kind, text, nodes) => {
    expect(await said(WRITTEN, text, kind)).toStrictEqual(nodes);
  });

  it('an empty value has no length, and starts on the line of its `:` or `-`, else of its key', async () => {
    const text = 'a:\n\nb: # why\n\nc: !!str\nd:\n  -\n\n  - x\n? e\n';
    const lines = await said("JSON.stringify(((all) => { const visit = (node) => { if (node.start === node.end) all.push(file.positionAt(node.start).line); if (node.type === 'object') node.entries.forEach(({ value }) => visit(value)); if (node.type === 'array') node.items.forEach(visit); }; visit(file.tree.documents[0]); return all; })([]))", text);
    expect(lines).toStrictEqual([1, 3, 5, 7, 10]);
  });

  it('an alias is its own node, which gives the node it names, and shares its value', async () => {
    const body = `(() => { const [{ entries: [a, b] }] = file.tree.documents; return JSON.stringify([b.value.target === a.value, b.value.value === a.value.value]); })()`;
    expect(await said(body, 'a: &x [1]\nb: *x\n')).toStrictEqual([true, true]);
  });
});

describe('`nodeAt`', () => {
  const at = async (text: string, ...paths: unknown[][]): Promise<unknown> => said(`JSON.stringify(${JSON.stringify(paths)}.map((path) => { const node = file.nodeAt(file.tree.documents[0], ...path); return node === null ? null : file.text.slice(node.start, node.end); }))`, text);

  it('finds a list\'s item by its number, and a key by its text or its number', async () => {
    expect(await at('ports:\n  443: tls\n  "80": web\nlist: [a, b]\n', ['ports', 443], ['ports', '443'], ['ports', 80], ['list', 1], []))
      .toStrictEqual(['tls', 'tls', 'web', 'b', 'ports:\n  443: tls\n  "80": web\nlist: [a, b]']);
  });

  it('finds nothing for a text in a list, a place past its end, or a step into a text', async () => {
    expect(await at('list: [a, b]\n', ['list', '1'], ['list', 2], ['list', -1], ['list', 0.5], ['list', 0, 0], ['toString'], ['list', 'length'])).toStrictEqual(Array(7).fill(null));
  });

  it('takes the last of a repeated key, follows an alias on its way, and answers with one at its end', async () => {
    expect(await at('a: &x {k: 1}\nb: *x\nc: 1\nc: 2\n__proto__: 3\n', ['b', 'k'], ['b'], ['c'], ['__proto__'])).toStrictEqual(['1', '*x', '2', '3']);
  });

  it('finds a key that is no text by its source text, as `value` holds it', async () => {
    expect(await at('? [x, y] # why\n: d\n~: e\n', ['[x, y]'], ['~'], ['null'])).toStrictEqual(['d', 'e', null]);
  });
});

it('is frozen, so no map changes what it is given', async () => {
  const body = `(() => { const loose = []; const seen = new Set(); const visit = (at) => { if (typeof at !== 'object' || at === null || seen.has(at)) return; seen.add(at); if (!Object.isFrozen(at)) loose.push(Object.keys(at).join()); Object.values(at).forEach(visit); };
    visit(file); return JSON.stringify([loose, seen.size > 10, Object.isFrozen(file.nodeAt)]); })()`;
  expect(await said(body, 'a: &x [1, {b: c}]\n[d]: *x\n')).toStrictEqual([[], true, true]);
});

describe('what `data` refuses, no map gets', () => {
  // Far below the default: composing a file that deep needs the stack VAT gives its worker, and this is the test's own thread.
  const DEEP = 50;
  const LIMITS: ParseLimits = { ...DEFAULT_PARSE_LIMITS, outputDepth: DEEP };
  const SELF = 'a: &x\n  - *x\n';
  it.each<readonly [string, string, DataKind]>([
    ['a syntax error', '{"a": }', 'json'],
    ['a comment in strict JSON', '{} // no', 'json'],
    ['a bracket that closes nothing', '[1}', 'jsonc'],
    ['nothing at all', '', 'json'],
    ['the second record', '{}\n{"a" 1}\n', 'jsonl'],
    ['a lone surrogate', String.raw`[1, "\ud800"]`, 'json'],
    ['a lone surrogate in a key, of a record', '{}\n{"\\ud800": 1}', 'jsonl'],
    ['a syntax error', 'a: [1\n', 'yaml'],
    ['an alias of nothing', 'a: *x\n', 'yaml'],
    ['another version', '%YAML 1.1\n---\na: 1\n', 'yaml'],
    ['a lone surrogate', String.raw`a: "\ud800"`, 'yaml'],
    ['a lone surrogate in a key', 'b: 1\n"\\udc00": 1', 'yaml'],
    ['a lone surrogate in a key that is a list, which a value then names', '? [&x "\\ud800"]\n: 1\nb: *x\n', 'yaml'],
    ['too deep', `${'['.repeat(DEEP + 1)}${']'.repeat(DEEP + 1)}`, 'json'],
    ['too deep', `${'['.repeat(DEEP + 1)}${']'.repeat(DEEP + 1)}`, 'yaml'],
    ['too deep once an alias is followed', `a: &x ${'['.repeat(DEEP - 2)}${']'.repeat(DEEP - 2)}\nb: [[*x]]\n`, 'yaml'],
    ['an alias that holds itself', SELF, 'yaml'],
  ])('%s', (_what, text, kind) => {
    const byData = extractUnder(text, { outputRows: 200_000, outputDepth: DEEP }, kind);
    expect(byData.outcome).not.toBe('rows');
    expect(readDataTree(text, kind, LIMITS)).toStrictEqual(byData);
  });

  it('is as deep as `data` allows, with an alias followed', () => {
    const text = `a: &x ${'['.repeat(DEEP - 3)}${']'.repeat(DEEP - 3)}\nb: [[*x]]\n`;
    expect([extractUnder(text, { outputDepth: DEEP }, 'yaml').outcome, readDataTree(text, 'yaml', LIMITS).outcome]).toStrictEqual(['rows', 'tree']);
  });

  it('is refused for a key that holds itself, whose value has no end', () => {
    expect(readDataTree('? &x [*x]\n: 1\n', 'yaml', LIMITS)).toStrictEqual({ outcome: 'breach', limit: 'outputDepth', found: DEEP + 1 });
  });

  it('lets by what no text of a value reaches: half a surrogate pair in a key that is a list', async () => {
    const text = '? ["\\ud800"]\n: 1\n';
    expect(extractUnder(text, {}, 'yaml').outcome).toBe('rows');
    const body = "(({ type, value, lexeme = null }) => JSON.stringify([type, value, lexeme]))(file.tree.documents[0].entries[0].key.items[0])";
    expect(await said(body, text)).toStrictEqual(['string', '\uD800', null]);
  });

  it.each([['yaml', ' An alias that holds itself has no end'], ['json', '']] as const)('too deep, says so in %s, and speaks of aliases only where there are any', async (kind, alias) => {
    expect(await answered('1', `${'['.repeat(3)}${']'.repeat(3)}`, kind, { outputDepth: 2 })).toMatchObject({ code: 'PARSE_LIMIT_EXCEEDED', message: `The file is 3 levels deep or more, past what VAT reads.${alias}` });
  });

  it('is held to no number of rows: a map gives its own', async () => {
    const limits = { outputRows: 3 };
    for (const [text, kind] of [['[1, 2, 3, 4]', 'json'], ['1\n2\n3\n4\n', 'jsonl'], ['a\n---\nb\n---\nc\n', 'yaml']] as const) {
      expect(extractUnder(text, limits, kind).outcome).toBe('breach');
      expect(await answered("'mapped'", text, kind, limits)).toMatchObject({ rows: { answers: [{ value: 'mapped' }] } });
    }
  });
});
