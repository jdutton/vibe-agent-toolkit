/** What the code inside a module's context answers its host: always JSON, whatever the module made, threw, printed or returned. */

import { describe, expect, it } from 'vitest';

import type { InsideScript } from '../src/modules/inside-context.js';
import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';
import { readDataTree } from '../src/projection/data-extractor.js';

import { BUFFER_MAX, CAPS, defining, ENTRY_FILE, FULL, type Here, mapHere, openHere, PARAMETERS, PRINTED_MAX, seenBy, TEXT_MAX, WORDS_MAX } from './helpers/inside-here.js';

const PLACE = [[ENTRY_FILE, 3, 7]];
const raise = (thrown: unknown): never => { throw thrown; };
const problem = (words: string, path: string | null = ENTRY_FILE): object => ({ outcome: 'problem', problem: words, path });
const answers = (...rows: unknown[]): object => ({ outcome: 'returned', returned: { answers: rows } });

describe('what a module declares', () => {
  it('is all it gives `defineMap` but the function, as plain data', () => {
    const here = mapHere(() => null, {}, { input: { kinds: ['raw'] }, odd: [() => 1, 1n, Symbol('x'), 'kept'], tables: null });
    expect(here.describe()).toStrictEqual({ outcome: 'declared', made: 'map', declaration: { input: { kinds: ['raw'] }, odd: [null, null, null, 'kept'], tables: null } });
  });

  it('is cut where it goes deeper than any declaration', () => {
    expect(mapHere(() => null, {}, { a: { b: { c: 1, d: {} } } }).describe()).toMatchObject({ declaration: { a: { b: { c: 1, d: null } } } });
  });

  it('may be a reduce', () => {
    expect(openHere({ [ENTRY_FILE]: defining({ reduce: () => null }, 'defineReduce') }).describe()).toStrictEqual({ outcome: 'declared', made: 'reduce', declaration: {} });
  });

  it('can be read off what `defineMap` returned, each time the same frozen copy', () => {
    let tables: unknown[] = [];
    const here = openHere({
      [ENTRY_FILE]: defining((imports: Record<string, { defineMap: (module: unknown) => { tables: unknown } }>) => {
        const token = Object.values(imports)[0]?.defineMap({ tables: { a: { b: 1 } } });
        tables = [token?.tables, token?.tables];
        return { map: () => null };
      }),
    });
    here.describe();
    expect(tables[0]).toStrictEqual({ a: { b: 1 } });
    expect(tables[1]).toBe(tables[0]);
    expect(Object.isFrozen(tables[0])).toBe(true);
  });

  it.each<readonly [string, unknown, 'defineMap' | 'defineReduce', string]>([
    ['a map with no function', { map: 1 }, 'defineMap', 'It gives `defineMap` no `map` function'],
    ['a reduce with none', {}, 'defineReduce', 'It gives `defineReduce` no `reduce` function'],
    ['nothing at all', undefined, 'defineMap', 'It gives `defineMap` no `map` function'],
  ])('is a problem of the entry for %s', (_what, given, by, words) => {
    expect(openHere({ [ENTRY_FILE]: defining(given, by) }).describe()).toStrictEqual(problem(words));
  });

  it('is a problem when the default export is the plain object', () => {
    const here = openHere({ [ENTRY_FILE]: { *code() { yield { default: () => ({ map: () => null }) }; } } });
    expect(here.describe()).toStrictEqual(problem('Its default export is not what `defineMap` or `defineReduce` returns'));
  });
});

describe('what a module throws', () => {
  const thrownBy = (thrown: unknown): unknown => mapHere(() => raise(thrown)).raw();
  const threw = (isError: boolean, words: string | null): object => ({ outcome: 'threw', isError, words, frames: isError ? PLACE : [] });

  it('is told with its name, its message and its place', () => {
    expect(thrownBy(new TypeError('no such thing'))).toStrictEqual(threw(true, 'TypeError: no such thing'));
  });

  it.each<readonly [unknown, string | null]>([['a text', 'a text'], [7, '7'], [undefined, 'undefined'], [{ secret: 1 }, null], [() => 1, null]])('has no place when it is no error: %s', (thrown, words) => {
    expect(thrownBy(thrown)).toStrictEqual(threw(false, words));
  });

  it('is cut to the most words that are kept, never through a character', () => {
    const { words } = thrownBy(`${'x'.repeat(WORDS_MAX - 1)}\u{1F600}`) as { words: string };
    expect(words).toBe(`${'x'.repeat(WORDS_MAX - 1)}\u{FFFD}`);
  });

  it('has no words when reading them throws', () => {
    const hostile = Object.defineProperty(new Error('x'), 'message', { get: () => raise(new Error('again')) });
    expect(thrownBy(hostile)).toStrictEqual(threw(true, null));
  });

  it.each<readonly [string, () => unknown]>([
    ['itself', () => new RangeError(FULL)],
    ['what a failed release holds', () => Object.assign(new Error('x'), { name: 'SuppressedError', error: new Error('y'), suppressed: new RangeError(FULL) })],
    ['what asking for its message runs into', () => Object.defineProperty({}, 'message', { get: () => raise(new RangeError(FULL)) })],
    ['a pattern the engine had no room to compile', () => new SyntaxError('Invalid regular expression: /a/: Stack overflow')],
  ])('is a full stack when that is %s', (_what, make) => {
    expect(thrownBy(make())).toStrictEqual({ outcome: 'over-stack' });
  });

  it('is an error of its own when only its words are those of a full stack', () => {
    expect(thrownBy(new Error(FULL))).toStrictEqual(threw(true, `Error: ${FULL}`));
  });

  it('is told alike for a promise that failed late', () => {
    const here = mapHere(() => null);
    expect(here.late(new Error('late'))).toStrictEqual(threw(true, 'Error: late'));
    expect(here.late(new RangeError(FULL))).toStrictEqual({ outcome: 'over-stack' });
  });
});

describe('a handler on a promise', () => {
  it('gets every reason but a full stack, which passes it by', async () => {
    const { global: { Promise: Own } } = mapHere(() => null);
    const full = new RangeError(FULL);
    await expect(Own.reject(new Error('plain')).catch((error: Error) => error.message)).resolves.toBe('plain');
    // Asked by the engine's own `then`: a handler by this one would never be called either.
    const passed = Promise.prototype.then.call(Own.reject(full).catch(() => 'hidden'), undefined, (reason: unknown) => reason);
    await expect(passed).resolves.toBe(full);
    await expect(Own.resolve(1).then((value) => value + 1)).resolves.toBe(2);
    await expect(Own.resolve(1).then()).resolves.toBe(1);
  });
});

describe('what a map returns', () => {
  const returning = (returned: unknown, caps = {}): unknown => mapHere(() => returned).raw('', caps);

  it('is its rows, by the declared columns', () => {
    expect(returning({ answers: [{ value: 'a' }, { value: 1.5 }, { value: null }, { value: true }] })).toStrictEqual(answers({ value: 'a' }, { value: 1.5 }, { value: null }, { value: true }));
  });

  it.each<readonly [string, unknown]>([['nothing', undefined], ['a list', []], ['a text', 'x']])('is null for %s', (_what, returned) => {
    expect(returning(returned)).toStrictEqual({ outcome: 'returned', returned: null });
  });

  it('has null for a table that is no list or is not there, and for one that is not declared', () => {
    expect(returning({})).toStrictEqual({ outcome: 'returned', returned: { answers: null } });
    expect(returning({ answers: { length: 1 }, SECRET: [1] })).toStrictEqual({ outcome: 'returned', returned: { answers: null, SECRET: null } });
  });

  it('has null for a row that is no object, and names no column it does not declare', () => {
    expect(returning({ answers: [1, ['x'], { value: 1, SECRET: 2 }] })).toStrictEqual(answers(null, null, { value: 1, '': null }));
  });

  it('has an object for a value that no column can hold', () => {
    expect(returning({ answers: [{ value: 1n }, { value: Number.NaN }, {}, { value: [] }] })).toStrictEqual(answers({ value: {} }, { value: {} }, { value: {} }, { value: {} }));
  });

  it('has a text cut to one unit more than any column holds', () => {
    expect(returning({ answers: [{ value: 'x'.repeat(50) }] })).toStrictEqual(answers({ value: 'x'.repeat(TEXT_MAX + 1) }));
  });

  it('may not be more rows than the cap, and says how many they are', () => {
    const rows = Array.from({ length: CAPS.outputRows + 1 }, () => ({ value: 1 }));
    expect(returning({ answers: rows })).toStrictEqual({ outcome: 'over-rows', found: CAPS.outputRows + 1 });
    expect(returning({ answers: rows.slice(1) })).toMatchObject({ outcome: 'returned' });
  });

  it('may not be more bytes than the cap', () => {
    // A row of one column has five letters, two quotes, a colon and a comma or brace about its text.
    const least = 'value'.length + 4 + 'abc'.length;
    expect(returning({ answers: [{ value: 'abc' }] }, { outputBytes: least })).toMatchObject({ outcome: 'returned' });
    expect(returning({ answers: [{ value: 'abc' }] }, { outputBytes: least - 1 })).toStrictEqual({ outcome: 'over-bytes' });
  });

  it('may not be a promise', () => {
    expect(mapHere(() => Promise.resolve({})).raw()).toStrictEqual(problem('It returned a promise: a map is synchronous', null));
  });
});

describe('the file a map is given', () => {
  interface Given {
    readonly kind: string; readonly text: string; readonly binary: boolean; readonly parameters: typeof PARAMETERS;
    readonly bounded: (text: unknown, max: unknown) => object;
    readonly positionAt: (offset: unknown) => object;
  }
  const given = (of: (file: Given) => unknown, text = 'abc', host = {}): unknown => seenBy(of as (file: never) => unknown, (inside) => inside.raw(text, true, CAPS), host);

  it('has its text, its kind and the parameters, all frozen', () => {
    expect(given((file) => [file.kind, file.text, file.binary, file.parameters, [file, file.parameters, file.parameters.most].map((each) => Object.isFrozen(each))])).toStrictEqual(['raw', 'abc', true, PARAMETERS, [true, true, true]]);
  });

  it('bounds a text, never through a character', () => {
    expect(given(({ bounded }) => [bounded('abc', 3), bounded('abc', 2), bounded('a\u{1F600}', 2), bounded('abc', 0)])).toStrictEqual([
      { text: 'abc', cut: false }, { text: 'ab', cut: true }, { text: 'a', cut: true }, { text: '', cut: true },
    ]);
  });

  it.each([[1, 1], ['a', '1'], ['a', 1.5], ['a', -1]])('refuses to bound %j to %j', (text, max) => {
    expect(given(({ bounded }) => bounded(text, max))).toMatchObject({ outcome: 'threw', words: 'TypeError: bounded takes a text and the most UTF-16 units it may have' });
  });

  it('tells where an offset lies, its end included', () => {
    expect(given(({ positionAt }) => [positionAt(0), positionAt(3)])).toStrictEqual([{ line: 1, column: 1 }, { line: 1, column: 4 }]);
  });

  it.each([-1, 4, 0.5, '0'])('refuses the offset %j', (offset) => {
    expect(given(({ positionAt }) => positionAt(offset))).toMatchObject({ outcome: 'threw', words: 'RangeError: positionAt takes an offset into the text' });
  });

  it('runs out of stack when its host does, and hands over no error of the host', () => {
    expect(given(({ positionAt }) => positionAt(0), 'abc', { locate: () => raise(new Error('/Users/someone/secret')) })).toStrictEqual({ outcome: 'over-stack' });
  });
});

describe('a data file', () => {
  interface Node { readonly type: string; readonly value: unknown; readonly tag: string | null; readonly start: number; readonly end: number; readonly lexeme?: string; readonly target?: Node }
  interface Data { readonly kind: string; readonly tree: { readonly documents: readonly Node[] }; readonly nodeAt: (from: Node | undefined, ...path: unknown[]) => Node | null }
  const given = (of: (file: Data) => unknown, text: string, kind: 'yaml' | 'json' = 'yaml'): unknown => {
    const read = readDataTree(text, kind, DEFAULT_PARSE_LIMITS);
    if (read.outcome !== 'tree') throw new Error(read.outcome);
    return seenBy(of as (file: never) => unknown, (inside) => inside.data(kind, text, read.packed, CAPS));
  };
  const valueAt = (text: string, ...path: unknown[]): unknown => given(({ tree: { documents: [root] }, nodeAt }) => nodeAt(root, ...path)?.value ?? 'nothing there', text);

  it('has the value of each of its documents', () => {
    expect(given(({ kind, tree }) => [kind, ...tree.documents.map(({ value }) => value)], 'a: [1, yes, true, null, .inf]\n---\n{}\n')).toStrictEqual(['yaml', { a: [1, 'yes', true, null, Infinity] }, {}]);
  });

  it('has each node with its place and its tag, and a number as it is spelled', () => {
    expect(given(({ tree: { documents: [root] }, nodeAt }) => nodeAt(root, 'n'), 'n: !!float 1.50')).toMatchObject({ type: 'number', value: 1.5, lexeme: '1.50', tag: 'tag:yaml.org,2002:float', end: 15 });
  });

  it('finds a node by its path, through an alias, by a key that is no text, and from a list', () => {
    const text = 'base: &b {x: [10, 20]}\nuse: *b\n7: seven\n';
    expect(valueAt(text, 'use', 'x', 1)).toBe(20);
    expect(valueAt(text, 7)).toBe('seven');
    const [alias, target] = given(({ tree: { documents: [root] }, nodeAt }) => [nodeAt(root, 'use'), nodeAt(root, 'base')], text) as [Node, Node];
    expect(alias.type).toBe('alias');
    expect(alias.target).toBe(target);
  });

  it.each([[['use']], [['a', '0']], [['a', 5]], [['a', 0, 'deeper', 'still']]])('finds nothing at %j', (path) => {
    expect(valueAt('a: [1]', ...path)).toBe('nothing there');
  });

  it('keeps the last of a repeated key, `__proto__` like any other', () => {
    const text = '{"a": 1, "__proto__": 2, "a": 3}';
    expect(given(({ tree: { documents: [root] } }) => Object.entries(root?.value as object), text, 'json')).toStrictEqual([['a', 3], ['__proto__', 2]]);
  });
});

describe('a script', () => {
  class TheirError { readonly name = 'TheirError'; readonly message = 'of the parser'; }
  const script: InsideScript = {
    kind: 'ts', tree: { top: 1 }, ts: { isCall: true },
    names: { declarationsOf: () => ['one'], globalStatus: () => 'free' } as unknown as InsideScript['names'],
    errors: { isOne: (thrown) => thrown instanceof TheirError, framesOf: (thrown) => (thrown instanceof TheirError ? [['typescript', 1, 2]] : undefined), shared: [] },
  };

  it('is given as it is, with what answers for its names', () => {
    const of = ({ kind, tree, ts, declarationsOf, globalStatus }: { kind: string; tree: unknown; ts: unknown; declarationsOf: () => unknown; globalStatus: () => unknown }): unknown => [kind, tree === script.tree, ts === script.ts, declarationsOf(), globalStatus()];
    expect(seenBy(of as (file: never) => unknown, (inside) => inside.script(script, '', CAPS))).toStrictEqual(['ts', true, true, ['one'], 'free']);
  });

  it("has errors of TypeScript's own, which are known for errors from then on", () => {
    const { inside, late } = mapHere(() => raise(new TheirError()));
    expect(late(new TheirError())).toMatchObject({ isError: false });
    expect(JSON.parse(inside.script(script, '', CAPS))).toStrictEqual({ outcome: 'threw', isError: true, words: 'TheirError: of the parser', frames: [['typescript', 1, 2]] });
    expect(late(new TheirError())).toMatchObject({ isError: true });
  });
});

describe('a Markdown file', () => {
  interface Fence { readonly info: string; readonly text: string; readonly positionAt: (offset: number) => unknown; readonly parse: (kind: unknown) => { kind: string } | null }
  interface Markdown { readonly kind: string; readonly tree: unknown; readonly fences: readonly Fence[] }
  const packed = JSON.stringify({ tree: { type: 'root' }, fences: [{ info: 'json', text: '[1]' }, { info: '', text: 'x' }] });
  const given = (of: (file: Markdown) => unknown, parseFence: (fence: number, kind: string) => string | null = () => null): unknown =>
    seenBy(of as (file: never) => unknown, (inside) => inside.markdown('', packed, CAPS), { parseFence });
  const tree = (readDataTree('[1]', 'json', DEFAULT_PARSE_LIMITS) as { packed: string }).packed;

  it('has its tree and its fences, each with places in the file', () => {
    expect(given(({ kind, tree: of, fences }) => [kind, of, fences.map(({ info, text }) => [info, text]), fences[1]?.positionAt(1)])).toStrictEqual(['markdown', { type: 'root' }, [['json', '[1]'], ['', 'x']], { line: 11, column: 2 }]);
  });

  it('has the host parse a fence once for each kind', () => {
    const asked: unknown[] = [];
    const [first, again, other] = given(({ fences: [fence] }) => ['json', 'json', 'yaml'].map((kind) => fence?.parse(kind)), (fence, kind) => {
      asked.push([fence, kind]);
      return kind === 'json' ? tree : null;
    }) as unknown[];
    expect(first).toMatchObject({ kind: 'json', tree: { documents: [{ value: [1] }] } });
    expect(again).toBe(first);
    expect(other).toBeNull();
    expect(asked).toStrictEqual([[0, 'json'], [0, 'yaml']]);
  });

  it.each(['python', undefined])('refuses to parse a fence as %s', (kind) => {
    expect(given(({ fences: [fence] }) => fence?.parse(kind))).toMatchObject({ outcome: 'threw', words: 'TypeError: A fence parses as `json`, `jsonc`, `jsonl`, `yaml`, `ts`, `tsx`, `dts` or `js`' });
  });
});

describe('a reduce', () => {
  it('is given each list in its order, its texts, booleans and nulls among them', () => {
    let seen: unknown;
    const here = openHere({ [ENTRY_FILE]: defining({ reduce: ({ rows }: { rows: unknown }) => { seen = rows; return { answers: [{ value: 1 }] }; } }, 'defineReduce') });
    const columns = [
      { name: 'word', type: 'text' as const, numbers: Float64Array.of(1, 0) },
      { name: 'open', type: 'boolean' as const, numbers: Float64Array.of(1, 0) },
      { name: 'size', type: 'integer' as const, numbers: Float64Array.of(Number.NaN, 4) },
    ];
    const answer = here.inside.reduce({ texts: ['a', 'b'], lists: [{ name: 'files', order: Uint32Array.of(1, 0), columns }] }, CAPS);
    expect(JSON.parse(answer)).toStrictEqual(answers({ value: 1 }));
    expect(seen).toStrictEqual({ files: [{ word: 'a', open: false, size: 4 }, { word: 'b', open: true, size: null }] });
  });
});

describe('the files of a program', () => {
  /** An entry that answers what `of` gives for its imports. */
  const reading = (of: (imports: Record<string, Record<string, unknown>>) => unknown, imports: Record<string, string>) =>
    ({ ...defining((given: Record<string, Record<string, unknown>>) => ({ map: () => ({ answers: [{ value: of(given) }] }) })), imports });

  it('import one another, whichever runs first', () => {
    const lib = { *code() { let n = 0; yield { n: () => n }; n = 5; }, exports: [['n', { path: 'lib.ts', as: 'n' }], ['again', { path: 'lib.ts', as: '*' }]] as const };
    const here = openHere({ [ENTRY_FILE]: reading((of) => of['./lib']?.['n'], { './lib': 'lib.ts' }), 'lib.ts': lib });
    expect(here.raw()).toStrictEqual(answers({ value: 5 }));
  });

  it('import JSON, whose one export is its value, and pass it on by name or whole', () => {
    const lib = { *code() { yield {}; }, exports: [['value', { path: 'a.json', as: 'default' }], ['whole', { path: 'a.json', as: '*' }]] as const };
    const here = openHere({
      'a.json': '{"deep": ["x"]}',
      'lib.ts': lib,
      [ENTRY_FILE]: reading(({ './lib': from, './a.json': json }) => [from?.['value'] === json?.['default'], (from?.['whole'] as typeof json)?.['default'] === json?.['default'], Object.isFrozen(json?.['default'])].join(' '), { './lib': 'lib.ts', './a.json': 'a.json' }),
    }, {}, { textMax: 50 });
    expect(here.raw()).toStrictEqual(answers({ value: 'true true true' }));
  });

  it('are a problem of the JSON file that does not parse', () => {
    expect(openHere({ 'a.json': '{', [ENTRY_FILE]: reading(() => 1, { './a.json': 'a.json' }) }).raw()).toStrictEqual(problem('It is not valid JSON', 'a.json'));
  });

  it('run afresh for every file mapped, the imported ones too', () => {
    const lib = { *code() { const mapped: string[] = []; yield { mapped: () => mapped }; }, exports: [['mapped', { path: 'lib.ts', as: 'mapped' }]] as const };
    const entry = defining((given: Record<string, Record<string, unknown>>) => {
      const mapped: string[] = [];
      const imported = given['./lib']?.['mapped'] as string[];
      return { map: ({ text }: { text: string }) => ({ answers: [{ value: `${String(mapped.push(text))} ${String(imported.push(text))}` }] }) };
    });
    const here = openHere({ 'lib.ts': lib, [ENTRY_FILE]: { ...entry, imports: { './lib': 'lib.ts' } } });
    expect([here.raw(), here.raw()]).toStrictEqual([answers({ value: '1 1' }), answers({ value: '1 1' })]);
  });
});

describe('what a module prints', () => {
  const printedOf = (...said: unknown[]): string[] => {
    const here = mapHere(() => null);
    here.global.console.log(...said);
    return here.printed();
  };
  const circular: Record<string, unknown> = { a: 1 };
  circular['self'] = circular;

  it.each<readonly [string, unknown, string]>([
    ['a text', 'x', 'x'], ['an object', { a: [1, null] }, '{"a":[1,null]}'], ['a map', new Map([['k', 1]]), '[["k",1]]'], ['a set', new Set([1]), '[1]'],
    ['bytes', Uint8Array.of(1, 2), '[1,2]'], ['a pattern', /a/u, '/a/u'], ['an error', new TypeError('no'), 'TypeError: no'], ['nothing', undefined, 'undefined'], ['a symbol', Symbol('s'), 'Symbol(s)'],
    ['a named function', { f: function named() { /* never run */ } }, '{"f":"[Function named]"}'], ['a nameless one', (() => () => 1)(), '[Function]'],
    ['what holds itself', circular, '{"a":1,"self":"[circular]"}'], ['what cannot be read', { get a() { return raise(new Error('x')); } }, '[unreadable]'],
  ])('is one line for %s', (_what, value, line) => {
    expect(printedOf(value)).toStrictEqual([line]);
  });

  it('is a line for each call, by any method, and is handed over once', () => {
    const here = mapHere(() => null);
    for (const method of ['debug', 'error', 'info', 'log', 'warn'] as const) here.global.console[method](method, 1);
    expect([here.printed(), here.printed()]).toStrictEqual([['debug 1', 'error 1', 'info 1', 'log 1', 'warn 1'], []]);
  });

  it('ends at twenty containers deep', () => {
    let deep: unknown = 1;
    for (let depth = 0; depth < 21; depth += 1) deep = [deep];
    expect(printedOf(deep)).toStrictEqual([`${'['.repeat(20)}"[...]"${']'.repeat(20)}`]);
  });

  it('ends at the most that is kept, which the last line says, and starts again for the next file', () => {
    const here = mapHere(() => null);
    const keeps = `VAT keeps the first ${String(PRINTED_MAX)} characters that a module prints`;
    here.global.console.log('x'.repeat(PRINTED_MAX + 50));
    here.global.console.log('never kept');
    expect(here.printed()).toStrictEqual(['x'.repeat(PRINTED_MAX), keeps]);
    for (let calls = 0; calls < PRINTED_MAX + 5; calls += 1) here.global.console.log();
    expect(here.printed()).toStrictEqual([...Array.from({ length: PRINTED_MAX }, () => ''), keeps]);
  });
});

describe('a buffer', () => {
  const TOO_LARGE = `A buffer may hold at most ${String(BUFFER_MAX)} bytes`;
  const { global: { ArrayBuffer: Plain, Uint8Array: Bytes, Float64Array: Floats } } = mapHere(() => null);

  it.each<readonly [string, () => unknown]>([
    ['its size', () => new Plain(BUFFER_MAX + 1)],
    ['the size it may grow to', () => new Plain(1, { maxByteLength: BUFFER_MAX + 1 })],
    ['a size in items', () => new Floats(BUFFER_MAX / 8 + 1)],
    ['the items of a list', () => new Floats(Array.from({ length: BUFFER_MAX / 8 + 1 }, () => 0))],
    ['another list of bytes', () => new Floats(new Uint8Array(BUFFER_MAX / 8 + 1))],
    ['the length a list says', () => new Bytes({ length: BUFFER_MAX + 1 })],
    ['what an iterator gives without end', () => new Bytes({ *[Symbol.iterator]() { for (;;) yield 1; } })],
    ['what it moves to', () => (new Plain(1) as unknown as { transfer: (size: number) => unknown }).transfer(BUFFER_MAX + 1)],
  ])('may not be too large by %s', (_what, make) => {
    expect(make).toThrow(TOO_LARGE);
  });

  it('is as the engine makes it up to there', () => {
    const plain = new Plain(8, { maxByteLength: 16 });
    expect([plain.byteLength, plain.maxByteLength, new Plain(BUFFER_MAX).byteLength]).toStrictEqual([8, 16, BUFFER_MAX]);
    expect((new Plain(4) as unknown as { transfer: (size?: number) => ArrayBuffer }).transfer().byteLength).toBe(4);
    expect([...new Floats(2)]).toStrictEqual([0, 0]);
    expect([...new Bytes(new Set([1, 2]))]).toStrictEqual([1, 2]);
    expect([...new Bytes({ length: 2, 0: 7 })]).toStrictEqual([7, 0]);
    expect([...new Floats(Uint8Array.of(3))]).toStrictEqual([3]);
    expect(new Bytes(new Plain(8), 2, 3)).toMatchObject({ byteOffset: 2, byteLength: 3 });
  });
});

describe('a full stack met while a program is read', () => {
  it('is no fault of the JSON file that was being parsed', () => {
    const deep = 200_000;
    const here: Here = openHere({ 'a.json': `${'['.repeat(deep)}${']'.repeat(deep)}`, [ENTRY_FILE]: { ...defining({ map: () => null }), imports: { './a.json': 'a.json' } } });
    expect(here.raw()).toStrictEqual({ outcome: 'over-stack' });
  });
});
