/** What a map returns, held to the tables it declares. No message quotes a value. */

import type { TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { describe, expect, it } from 'vitest';

import { checkRows, type RowsAnswer } from '../src/modules/rows.js';
import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';

const TABLES = {
  marks: {
    line: { type: 'integer' }, share: { type: 'real' }, open: { type: 'boolean' },
    kind: { type: 'text', oneOf: ['old', 'new'] }, name: { type: 'text', max: 4, nullable: true },
  },
  others: { name: { type: 'text', max: 1024 } },
} as const satisfies TableSpecs;
const ROW = { line: 1, share: 0.5, open: true, kind: 'old', name: null };
const NUL = '\0';
const LONE = '\u{D800}';

function checked(returned: unknown, text = '', limits = {}, tables: TableSpecs = TABLES): RowsAnswer {
  return checkRows(tables, returned, text, { ...DEFAULT_PARSE_LIMITS, ...limits });
}
const withRow = (change: object): unknown => ({ marks: [ROW, { ...ROW, ...change }], others: [] });
/** `count` rows, each of a text of its own that is `size` long. */
const names = (count: number, size: number): unknown => ({ marks: [], others: Array.from({ length: count }, (_, index) => ({ name: String(index).padStart(size, '-') })) });

describe('the rows a map returns', () => {
  it('are kept as they are, an empty table included, in the declared order', () => {
    const answer = checked({ others: [], marks: [{ name: 'abcd', kind: 'new', open: false, share: 2, line: -3 }] });
    expect(answer).toStrictEqual({ outcome: 'rows', rows: { marks: [{ line: -3, share: 2, open: false, kind: 'new', name: 'abcd' }], others: [] }, bytes: 85 });
    expect(Object.keys((answer as Extract<RowsAnswer, { outcome: 'rows' }>).rows)).toStrictEqual(['marks', 'others']);
  });

  it('have 0 where a map gave -0', () => {
    expect(checked(withRow({ line: -0, share: -0 }))).toMatchObject({ rows: { marks: [ROW, { line: 0, share: 0 }] } });
  });

  it.each<readonly [unknown, string]>([
    [undefined, 'It returned no object of tables'], [null, 'It returned no object of tables'], [[], 'It returned no object of tables'], ['SECRET', 'It returned no object of tables'],
    [{ marks: [] }, 'It returned no list for its table `others`'],
    [{ marks: [], others: { SECRET: 1 } }, 'It returned no list for its table `others`'],
    [{ marks: [], others: [], SECRET: [] }, 'It returned a table it does not declare'],
    [{ marks: [null], others: [] }, 'The returned `marks[0]` is no object'],
    [{ marks: [['SECRET']], others: [] }, 'The returned `marks[0]` is no object'],
  ])('as %j are a misfit', (returned, problem) => {
    expect(checked(returned)).toStrictEqual({ outcome: 'misfit', problem });
  });

  it.each<readonly [string, object, string]>([
    ['a column too many', { SECRET: 1 }, 'The returned `marks[1]` has a column its table does not declare'],
    ['a column too many, with the name of a built-in', { toString: 1 }, 'The returned `marks[1]` has a column its table does not declare'],
    ['a column missing', { name: undefined }, 'The returned `marks[1].name` must be text, or null'],
    ['null where it may not be', { line: null }, 'The returned `marks[1].line` must be a safe integer, and is null'],
    ['a fraction', { line: 1.5 }, 'The returned `marks[1].line` must be a safe integer'],
    ['an unsafe integer', { line: 2 ** 53 }, 'The returned `marks[1].line` must be a safe integer'],
    ['an infinity', { share: Infinity }, 'The returned `marks[1].share` must be a finite number'],
    ['NaN', { share: Number.NaN }, 'The returned `marks[1].share` must be a finite number'],
    ['1 for true', { open: 1 }, 'The returned `marks[1].open` must be true or false'],
    ['a value not listed', { kind: 'SECRET' }, 'The returned `marks[1].kind` is not one of the texts its column lists'],
    ['a number for text', { kind: 1 }, 'The returned `marks[1].kind` must be text'],
    ['text too long', { name: 'SECRE' }, 'The returned `marks[1].name` has more than 4 UTF-16 units'],
    ['a NUL', { name: NUL }, 'The returned `marks[1].name` holds a NUL, which SQLite would cut the text at'],
    ['a lone surrogate', { name: LONE }, 'The returned `marks[1].name` holds half of a surrogate pair, which SQLite would replace'],
    ['a text object', { name: Object('a') as unknown }, 'The returned `marks[1].name` must be text, or null'],
  ])('with %s are a misfit, named by place and rule', (_what, change, problem) => {
    expect(checked(withRow(change))).toStrictEqual({ outcome: 'misfit', problem });
  });

  it('are measured in bytes, not in characters', () => {
    const returned = { marks: [], others: [{ name: '\u{4E2D}'.repeat(10) }] };
    const bytes = JSON.stringify(returned).length + 20;
    expect(checked(returned, '', { outputBytes: bytes })).toMatchObject({ outcome: 'rows' });
    expect(checked(returned, '', { outputBytes: bytes - 1 })).toMatchObject({ outcome: 'over-limit', found: bytes });
  });

  it('are measured as JSON', () => {
    const returned = names(2, 100);
    const bytes = Buffer.byteLength(JSON.stringify(returned));
    expect(checked(returned, '', { outputBytes: bytes })).toMatchObject({ outcome: 'rows' });
    expect(checked(returned, '', { outputBytes: bytes - 1 })).toStrictEqual({ outcome: 'over-limit', limit: 'outputBytes', value: bytes - 1, found: bytes });
  });
});

describe('free text', () => {
  const line = (size: number): string => 'x'.repeat(size);
  const others = (...texts: string[]): unknown => ({ marks: [], others: texts.map((name) => ({ name })) });

  it('may copy a file of 512 bytes whole, and not one of 513', () => {
    expect(checked(others(line(512)), line(512))).toMatchObject({ outcome: 'rows' });
    expect(checked(others(line(513)), line(513))).toStrictEqual({ outcome: 'free-text', found: 513, cap: 512 });
  });

  it('is counted in bytes', () => {
    expect(checked(others('\u{4E2D}'.repeat(86)))).toStrictEqual({ outcome: 'free-text', found: 258, cap: 256 });
  });

  it('is counted once for each table', () => {
    expect(checked(others(line(200), line(200)))).toMatchObject({ outcome: 'rows' });
    const tables = { a: TABLES.others, b: TABLES.others };
    const rows = [{ name: line(200) }];
    expect(checked({ a: rows, b: rows }, '', {}, tables)).toStrictEqual({ outcome: 'free-text', found: 400, cap: 256 });
  });

  it('is counted once in a table, whichever of its columns it is in', () => {
    const text = { type: 'text', max: 1024 } as const;
    expect(checked({ a: [{ from: line(200), to: line(200) }] }, '', {}, { a: { from: text, to: text } })).toMatchObject({ outcome: 'rows' });
  });

  it('leaves out the values of `oneOf`', () => {
    const long = line(300);
    expect(checked({ a: [{ kind: long }] }, '', {}, { a: { kind: { type: 'text', oneOf: [long] } } })).toMatchObject({ outcome: 'rows' });
  });

  it("is measured against the file's bytes without line breaks and the spaces at a line's ends", () => {
    const text = `  ${line(100)}\t\r\n\r\n ${'\u{E9}'.repeat(50)} \n`;
    expect(checked(others(line(356)), text)).toMatchObject({ outcome: 'rows' });
    expect(checked(others(line(357)), text)).toStrictEqual({ outcome: 'free-text', found: 357, cap: 356 });
  });
});
