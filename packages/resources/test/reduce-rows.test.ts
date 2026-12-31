/** The rows a reduce is given: held to what it declares, parted by root and sorted. No message quotes a value. */

import type { RowSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { packRows } from '../src/modules/reduce-rows.js';
import { type PackedRows, sortedRows } from '../src/modules/sorted-rows.js';
import { REDUCE_CAPS } from '../src/parse-limits.js';

import { type Given, noRows, packed, packedFor } from './helpers/reduce-modules.js';

const ROWS = {
  needs: {
    path: { type: 'text' }, line: { type: 'integer', nullable: true }, share: { type: 'real' }, open: { type: 'boolean' },
    kind: { type: 'text', oneOf: ['old', 'new'] }, note: { type: 'text', nullable: true },
  },
  others: { typeOnly: { type: 'boolean', nullable: true } },
} as const satisfies RowSpecs;
const ROW = { path: 'a.ts', line: 1, share: 0.5, open: 1, kind: 'old', note: null };

/** What a module would read of `rows`, list by list, row by row. */
function read(rows: PackedRows): Record<string, unknown[][]> {
  const { texts, lists } = sortedRows(rows);
  return Object.fromEntries(lists.map(({ name, order, columns }) => [name, [...order].map((at) => columns.map(({ type, numbers }) => {
    const number = numbers[at] as number;
    if (Number.isNaN(number)) return null;
    return type === 'text' ? texts[number] : number;
  }))]));
}
const refusedFor = (needs: Given[string], roots?: readonly string[], caps?: object): unknown => packed({ rows: ROWS }, { needs }, roots, caps);
const refusal = (message: string): object => ({ ok: false, failure: noRows(message) });

describe('the order of the rows', () => {
  const one = (type: 'text' | 'real', values: readonly unknown[]): unknown[] => {
    const rows = { list: { value: { type, nullable: true } } } as const;
    return (read(packedFor({ rows }, { list: values.map((value) => ({ value })) }))['list'] as unknown[][]).flat();
  };

  it('is null, then numbers, -0 as 0', () => {
    expect(one('real', [2, 10, -0, null, -1.5, 0])).toStrictEqual([null, -1.5, 0, 0, 2, 10]);
  });

  it('is of texts by their UTF-8 bytes, which their UTF-16 units do not give', () => {
    const [emoji, last, high] = ['\u{1F600}', '\u{FFFD}', '\u{E000}'];
    const sorted = [null, '', 'B', 'a', `a${high}`, `a${last}`, `a${emoji}`, `a${emoji}b`, 'ab', '\u{D7FF}', last, emoji, `${emoji}${emoji}`, '\u{1F601}'];
    const byBytes = sorted.slice(1).toSorted((a, b) => Buffer.compare(Buffer.from(a as string), Buffer.from(b as string)));
    expect(one('text', sorted.toReversed())).toStrictEqual([null, ...byBytes]);
    expect(byBytes).not.toStrictEqual((sorted.slice(1) as string[]).toSorted(compareCodeUnits));
  });

  it('is that of their bytes for made-up texts too', () => {
    const parts = ['', 'a', '\u{D7FF}', '\u{E000}', '\u{FFFD}', '\u{1F600}', '\u{1F601}', '\u{10FFFF}'];
    const texts = parts.flatMap((first) => parts.flatMap((then) => parts.map((last) => first + then + last)));
    const byBytes = [...new Set(texts)].toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    expect(one('text', [...new Set(texts)])).toStrictEqual(byBytes);
  });

  it('is by the first column, then by the next, whatever order they came in', () => {
    const rows = [
      { ...ROW, path: 'b.ts', line: null }, { ...ROW, line: 2, note: 'z' }, { ...ROW, line: 2, note: 'b' }, { ...ROW, line: null }, { ...ROW, line: 2, open: 0 }, { ...ROW, line: 10 }, ROW, ROW,
    ];
    const first = read(packedFor({ rows: ROWS }, { needs: rows }));
    expect(first['needs']?.map((row) => row.join('|'))).toStrictEqual([
      'a.ts||0.5|1|old|', 'a.ts|1|0.5|1|old|', 'a.ts|1|0.5|1|old|', 'a.ts|2|0.5|0|old|', 'a.ts|2|0.5|1|old|b', 'a.ts|2|0.5|1|old|z', 'a.ts|10|0.5|1|old|', 'b.ts||0.5|1|old|',
    ]);
    for (const by of [3, 5, 7]) expect(read(packedFor({ rows: ROWS }, { needs: rows.map((_, at) => rows[(at * by) % rows.length] ?? ROW) }))).toStrictEqual(first);
  });
});

describe('a row that is refused', () => {
  it.each<readonly [string, object, string]>([
    ['a column missing', { path: undefined }, '`needs[1]` has no column `path`'],
    ['a column too many', { more: 'SECRET' }, '`needs[1]` has a column its reduce does not declare: `more`'],
    ['null where it may not be', { path: null }, '`needs[1].path` must be text, and is null'],
    ['a number for text', { note: 7 }, '`needs[1].note` must be text, or null'],
    ['bytes for text', { note: new Uint8Array(1) }, '`needs[1].note` must be text, or null'],
    ['a text its column does not list', { kind: 'SECRET' }, '`needs[1].kind` is not one of the texts its column lists'],
    ['text for a number', { line: 'SECRET' }, '`needs[1].line` must be a safe integer, or null'],
    ['a fraction', { line: 1.5 }, '`needs[1].line` must be a safe integer, or null'],
    ['an unsafe integer', { line: 2 ** 53 }, '`needs[1].line` must be a safe integer, or null'],
    ['an infinity', { share: Infinity }, '`needs[1].share` must be a finite number'],
    ['a boolean that is neither 0 nor 1', { open: 2 }, '`needs[1].open` must be 0 or 1'],
    ['true, which SQL does not have', { open: true }, '`needs[1].open` must be 0 or 1'],
    ['a NUL', { note: 'SEC\0RET' }, '`needs[1].note` holds a NUL, which no reduce is given: leave such rows out in the SQL'],
    ['half of a surrogate pair', { note: 'SECRET\u{D800}' }, '`needs[1].note` holds half of a surrogate pair, which no reduce is given: leave such rows out in the SQL'],
    ['no root', { root: null }, '`needs[1].root` must be the root of a file, and is null'],
    ['a root this run does not have', { root: 'SECRET' }, '`needs[1].root` is no root of this run'],
  ])('for %s, named by place and rule', (_what, change, problem) => {
    expect(refusedFor([ROW, { ...ROW, ...change }])).toStrictEqual(refusal(problem));
  });

  it('by its place in its own list', () => {
    expect(packed({ rows: ROWS }, { needs: [ROW], others: [{ typeOnly: 2 }] })).toStrictEqual(refusal('`others[0].typeOnly` must be 0 or 1, or null'));
  });

  it('with the name of its column made safe to print', () => {
    expect(refusedFor([{ ...ROW, [`${String.fromCodePoint(27)}[2J`]: 1 }])).toStrictEqual(refusal(String.raw`%needs[0]% has a column its reduce does not declare: %\u001b[2J%`.replaceAll('%', '`')));
  });

  it('for leaving out its root when the run has more than one', () => {
    expect(refusedFor([{ ...ROW, root: 'a' }, ROW], ['a', 'b'])).toStrictEqual(refusal('`needs[1]` has no `root`, and this run has 2 roots: select `root` in the SQL'));
  });
});

it('may hold a longer text than the `max` of its column, which only a table has', () => {
  expect(packed({ rows: { list: { name: { type: 'text', max: 2 } } } } as unknown as { rows: RowSpecs }, { list: [{ name: 'longer' }] })).toMatchObject({ ok: true });
});

it('travel in memory that a job sent twice shares', () => {
  expect(packedFor({ rows: ROWS }, { needs: [ROW] }).lists[0]?.columns[0]?.numbers).toBeInstanceOf(SharedArrayBuffer);
});

it('are packed afresh after a statement that threw half way, whose error is passed on', () => {
  const broken = new Error('the statement failed');
  const halfWay = function* (): Generator<Given[string][number]> {
    yield { ...ROW, path: 'left.ts' };
    throw broken;
  };
  const roots = ['a'];
  expect(() => packRows(ROWS, roots, halfWay, REDUCE_CAPS)).toThrow(broken);
  // A cap that one row more would pass: nothing of the first is counted, or among the texts.
  const next = packed({ rows: ROWS }, { needs: [ROW] }, roots, { inputRows: 1, inputTextBytes: 'a.tsold'.length + 200 });
  expect(next).toStrictEqual(packed({ rows: ROWS }, { needs: [ROW] }, roots));
  expect(next.ok && next.byRoot.get('a')?.texts).toStrictEqual(['a.ts', 'old']);
});

describe('the rows of one root', () => {
  const given = (roots: readonly unknown[]): Given => ({ needs: roots.map((root, line) => ({ ...ROW, line, root })) });

  it('never meet those of another, though their paths are equal, and no root is among them', () => {
    const answer = packed({ rows: ROWS }, given(['a', 'b', 'a']), ['a', 'b', 'c']);
    if (!answer.ok) throw new Error(answer.failure.message);
    expect([...answer.byRoot].map(([root, rows]) => [root, read(rows)['needs']?.map(([, line]) => line)])).toStrictEqual([['a', [0, 2]], ['b', [1]], ['c', []]]);
    expect([...answer.byRoot.values()].map(({ texts }) => texts)).toStrictEqual([['a.ts', 'old'], ['a.ts', 'old'], []]);
    expect(JSON.stringify([...answer.byRoot.values()].map(({ lists }) => lists.map(({ columns }) => columns.map(({ name }) => name))))).not.toContain('root');
  });

  it('are counted together over its lists, and apart from those of another', () => {
    const others = [{ root: 'a', typeOnly: 1 }];
    expect(packed({ rows: ROWS }, { ...given(['a', 'b', 'b', 'b']), others }, ['a', 'b'], { inputRows: 3 })).toMatchObject({ ok: true });
    expect(packed({ rows: ROWS }, { ...given(['a', 'b', 'a', 'a']), others }, ['a', 'b'], { inputRows: 3 }))
      .toStrictEqual(refusal('Its SQL gives more than the 3 rows a reduce may be given for one root: select fewer'));
  });

});

describe('the rows of a run', () => {
  const TOO_MUCH = (bytes: number): object => refusal(`The different texts in its rows fill more than the ${String(bytes)} bytes that all roots of a run share, each text counted with 100 more for keeping it: select fewer or shorter columns, or leave rows out in the SQL`);
  const texts = (...paths: string[]): Given[string] => paths.map((path) => ({ ...ROW, path }));

  it('may hold so many bytes of text, each text counted once', () => {
    const caps = { inputTextBytes: 'old'.length + 6 + 300 };
    expect(refusedFor(texts('abc', 'abc', '\u{4E2D}', 'abc'), undefined, caps)).toMatchObject({ ok: true });
    expect(refusedFor(texts('abc', '\u{4E2D}', 'a'), undefined, caps))
      .toStrictEqual(TOO_MUCH(309));
  });

  it('may hold them over all its roots together, a text of two roots twice', () => {
    const needs = ['a', 'b', 'c'].map((root) => ({ ...ROW, path: 'abc', root }));
    const each = 'abcold'.length + 200;
    expect(refusedFor(needs, ['a', 'b', 'c'], { inputTextBytes: 3 * each })).toMatchObject({ ok: true });
    expect(refusedFor(needs, ['a', 'b', 'c'], { inputTextBytes: 3 * each - 1 })).toStrictEqual(TOO_MUCH(617));
  });

  it('may not be many short texts instead', () => {
    expect(refusedFor(texts('', 'a', 'b', 'c'), undefined, { inputTextBytes: 500 })).toStrictEqual(TOO_MUCH(500));
  });
});
