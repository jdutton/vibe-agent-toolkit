/** What a map gets and how it stops: VAT names the author's line, and its own sentence quotes nothing. */

import vm from 'node:vm';

import type { TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { describe, expect, it, vi } from 'vitest';

import type { MapAnswer } from '../src/modules/jobs.js';
import { mappedFile, OpenProgram } from '../src/modules/run-program.js';
import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';

import { answering, ENTRY, LANGUAGE_HAS_USING, mapping, programOf, said } from './helpers/map-modules.js';

/** Each program once opened, by its source: to compile and open one costs what hundreds of files mapped by it do, and each file has its modules run afresh. */
const opened = new Map<string, OpenProgram>();
function openOf(source: string, others: Record<string, string> = {}): OpenProgram {
  const key = JSON.stringify([source, others]);
  const program = opened.get(key) ?? new OpenProgram(programOf(source, others));
  opened.set(key, program);
  return program;
}
/** The body of one map that does what each case says for the text that is its place in `bodies`. */
const byText = (bodies: readonly string[]): string => `switch (text) { ${bodies.map((body, at) => "case '" + String(at) + "': { " + body + ' }').join(' ')} }`;

function mapped(source: string, { text = 'the text', others = {}, keepPrinted = false }: { text?: string; others?: Record<string, string>; keepPrinted?: boolean } = {}): MapAnswer {
  return openOf(source, others).map(mappedFile(text), DEFAULT_PARSE_LIMITS, keepPrinted);
}
const answered = (body: string, text: string): string => mapping(answering(body))(text);

describe('what `defineMap` returns', () => {
  it('is no module that code could call', () => {
    expect(mapping(answering('return [typeof own.map, Object.keys(own), Object.isFrozen(own)];', "const own = defineMap({ map: () => 'called' });"))('')).toBe('undefined,tables,true');
  });

  it('has its tables, frozen, for another map to declare', () => {
    const own = "const own = defineMap({ tables: { a: { b: { type: 'text', oneOf: ['c'] } } }, map: () => ({}) });";
    expect(mapping(answering('return JSON.stringify(own.tables) + [own.tables, own.tables.a.b, own.tables.a.b.oneOf].every(Object.isFrozen) + (own.tables === own.tables);', own))('')).toBe('{"a":{"b":{"type":"text","oneOf":["c"]}}}truetrue');
  });
});

describe('what a map receives', () => {
  it('has the text, whether it is binary, its parameters and nothing else, all frozen', () => {
    const source = answering('').replace('({ text }) =>', '(input) =>').replace('answer(text)', "Object.keys(input).sort() + [Object.isFrozen(input), Object.isFrozen(input.parameters), Object.isFrozen(input.positionAt), Object.isFrozen(input.bounded), input.kind, input.binary]");
    expect(said(mapped(source))).toBe('binary,bounded,kind,parameters,positionAt,texttrue,true,true,true,raw,false');
  });

  it.each([[7999, true], [8000, false]])('is binary for a NUL after %i characters: %s', (before, binary) => {
    const source = answering('').replace('({ text }) =>', '({ binary }) =>').replace('answer(text)', 'binary');
    expect(said(mapped(source, { text: `${'a'.repeat(before)}\0` }))).toBe(String(binary));
  });

  it('places an offset by line and UTF-16 column, both from 1, whatever ends the lines', () => {
    const source = answering('').replace('({ text }) =>', '({ text, positionAt }) =>').replace('answer(text)', "[...text.matchAll(/x/g)].map((m) => { const { line, column } = positionAt(m.index); return line + ':' + column; })");
    expect(said(mapped(source, { text: 'x\r\nx\r\u{1F600}x\nx' }))).toBe('1:1,2:1,3:3,4:1');
  });

  const OFFSETS = ['-1', '1.5', '9', "'1'"];
  it.each(OFFSETS)('refuses the offset %s in a text of 8', (offset) => {
    const source = answering('').replace('({ text }) =>', '({ text, positionAt }) =>').replace('answer(text)', `positionAt([${OFFSETS.join()}][Number(text)]).line`);
    expect(said(mapped(source, { text: String(OFFSETS.indexOf(offset)).padEnd(8) }))).toContain('RangeError: positionAt takes an offset into the text');
  });

  it('places the end of the text', () => {
    const source = answering('').replace('({ text }) =>', '({ text, positionAt }) =>').replace('answer(text)', 'positionAt(text.length).column');
    expect(said(mapped(source))).toBe('9');
  });

  const CALLS = ['bounded(1, 1)', "bounded('a', -1)", "bounded('a', 1.5)", "bounded('a')"];
  it.each(CALLS)('refuses %s', (call) => {
    const source = answering('').replace('({ text }) =>', '({ text, bounded }) =>').replace('answer(text)', `[() => ${CALLS.join(', () => ')}][Number(text)]().text`);
    expect(said(mapped(source, { text: String(CALLS.indexOf(call)) }))).toBe('threw TypeError: bounded takes a text and the most UTF-16 units it may have');
  });

  it('gives answers that are frozen too', () => {
    const source = answering('').replace('({ text }) =>', '({ positionAt, bounded }) =>').replace('answer(text)', "[positionAt(0), bounded('ab', 1), bounded('a', 1)].map(Object.isFrozen)");
    expect(said(mapped(source))).toBe('true,true,true');
  });

  it('cuts a text to a length, never inside a code point', () => {
    const source = answering('').replace('({ text }) =>', '({ text, bounded }) =>').replace('answer(text)', '[2, 3, 4, 5].map((max) => { const b = bounded(text, max); return b.text.length + String(b.cut); })');
    expect(said(mapped(source, { text: 'ab\u{1F600}' }))).toBe('2true,2true,4false,4false');
    const whole = answering('').replace('({ text }) =>', '({ text, bounded }) =>').replace('answer(text)', 'bounded(text, 2).text.length');
    expect(said(mapped(whole, { text: '\u{1F600}a' }))).toBe('2');
  });
});

describe('a map that throws', () => {
  const NO_ERROR = 'It threw a value that is no `Error`, so VAT cannot tell its line';
  const REVOKED = 'const { proxy, revoke } = Proxy.revocable({}, {}); revoke();';
  const THROWS = `\n\ninterface Gone { a: string }\nfunction fail(text: string): never {\n  const wide = text as string;\n  throw new TypeError('found ' + wide);\n}\n`;

  it("is stopped at the author's line, with its own words apart from VAT's sentence", () => {
    expect(mapped(answering('fail(text);', THROWS))).toStrictEqual({
      outcome: 'stopped', problem: 'It threw an error', at: { path: ENTRY, line: 6 }, words: 'TypeError: found the text', printed: [],
    });
  });

  it('is stopped at the line of the module that threw', () => {
    expect(mapped(answering('fail(text);', "import { fail } from './fail.ts';"), { others: { 'fail.ts': `export ${THROWS.trim().split('\n').slice(1).join('\n')}` } })).toMatchObject({ at: { path: 'tools/fail.ts', line: 3 } });
  });

  it("is stopped at the author's line when a function of VAT's throws", () => {
    const source = answering('').replace('({ text }) =>', '({ positionAt }) =>\n').replace('answer(text)', 'positionAt(-1)');
    expect(mapped(source)).toMatchObject({ outcome: 'stopped', at: { path: ENTRY, line: 4 } });
  });

  it('sees no path and no frame in error.stack, while VAT names the line', () => {
    expect(answered("try { nosuch.x; } catch (error) { return error.stack; }", '')).toBe('ReferenceError: nosuch is not defined');
    expect(mapped(answering('\n\ntry { nosuch.x; } catch (error) { void error.stack; throw error; }'))).toMatchObject({ at: { path: ENTRY, line: 4 }, words: 'ReferenceError: nosuch is not defined' });
  });

  const THROWN = [
    ["throw 'plain';", 'plain', NO_ERROR], ['throw null;', 'null', NO_ERROR], ['throw { secret: text };', null, NO_ERROR],
    ["const e = new Error('x'); Object.defineProperty(e, 'message', { get() { throw 1; } }); throw e;", null, 'It threw an error'],
    ['throw new Proxy({}, { get() { throw 1; } });', null, NO_ERROR],
    ['throw new Proxy({}, { getPrototypeOf() { throw 1; } });', null, NO_ERROR],
    [`${REVOKED} throw proxy;`, null, NO_ERROR],
  ] as const;
  it.each(THROWN)('says what it can of what %s throws', (body, words, problem) => {
    const bodies = THROWN.map(([each]) => each);
    expect(mapped(answering(byText(bodies)), { text: String(bodies.indexOf(body)) })).toMatchObject({ outcome: 'stopped', problem, words });
  });

  it('is stopped by a revoked proxy as it loads, and late, but not by what a promise of another map throws', async () => {
    expect(new OpenProgram(programOf(answering('', `${REVOKED} throw proxy;`))).describe(DEFAULT_PARSE_LIMITS)).toMatchObject({ outcome: 'stopped', problem: NO_ERROR });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const [program, other] = ['one', 'other'].map((name) => new OpenProgram(programOf(answering('', `const ${name} = async () => {};`)))) as [OpenProgram, OpenProgram];
    const settled = (of: object | null): Promise<MapAnswer> => program.settled(program.map(mappedFile(''), DEFAULT_PARSE_LIMITS, false), () => Promise.resolve([{ reason: proxy, of }]), DEFAULT_PARSE_LIMITS);
    // A module may give its promise any prototype, so one that is nobody's is held to be that of the program that just ran.
    for (const of of [program.promises, null, {}]) expect(await settled(of)).toMatchObject({ outcome: 'stopped', problem: NO_ERROR });
    expect(await settled(other.promises)).toMatchObject({ outcome: 'rows' });
  });

  it('cuts its words to 1,000 UTF-16 units', () => {
    const answer = mapped(answering("throw new Error('x'.repeat(5000));"));
    expect(answer).toMatchObject({ outcome: 'stopped', words: `Error: ${'x'.repeat(993)}` });
  });

  it('that answers with a promise is told that a map is synchronous', () => {
    const source = answering('').replace('map: ({ text }) => (', 'map: async ({ text }) => (');
    expect(mapped(source)).toMatchObject({ outcome: 'stopped', problem: 'It returned a promise: a map is synchronous', words: null });
  });

  it('while its rows are read fails the same way', () => {
    const source = answering('').replace('{ value: String(answer(text)) }', "{ get value() { throw new Error('late'); } }");
    expect(mapped(source)).toMatchObject({ outcome: 'stopped', words: 'Error: late' });
  });

  it('while it loads names the line', () => {
    expect(new OpenProgram(programOf(answering('', "\nthrow new Error('early');"))).describe(DEFAULT_PARSE_LIMITS)).toStrictEqual({ outcome: 'stopped', problem: 'It threw an error', at: { path: ENTRY, line: 2 }, words: 'Error: early', printed: [] });
  });
});

describe('a map that runs out of stack', () => {
  it('is over the stack its thread was given', () => {
    const answer = new OpenProgram(programOf(answering('const f = () => f() + 1; return f();'))).map(mappedFile(''), { ...DEFAULT_PARSE_LIMITS, stackMb: 2 }, false);
    expect(answer).toStrictEqual({ outcome: 'over-limit', limit: 'stackMb', value: 2, printed: [] });
  });

  const DEEP = 'function deep(n) { return deep(n + 1) + 1; }';

  const OVERFLOWS = [
    ['throws', 'return deep(0);'],
    ['catches it by name', 'try { return deep(0); } catch (error) { return error.name; }'],
    ['catches it with no name', "try { return deep(0); } catch { return 'hidden'; }"],
    ['catches it in a `catch`', 'try { throw 1; } catch { try { return deep(0); } catch { return 1; } }'],
    ['catches a value that overflows as its name is read', 'try { throw { get name() { return deep(0); } }; } catch { return 1; }'],
    ['prints a value that overflows as it is read', "console.log({ get a() { return deep(0); } }); return 'hidden';"],
    ['catches parts of it', 'try { return deep(0); } catch ({ message }) { return message; }'],
  ] as const;
  it.each(OVERFLOWS)('is over the stack when it %s, and the next file is mapped', (_how, body) => {
    const bodies = OVERFLOWS.map(([, each]) => each);
    const source = answering(`${byText(bodies)} return text;`, DEEP);
    expect(said(mapped(source, { text: String(bodies.indexOf(body)) }))).toBe('over-limit');
    expect(said(mapped(source, { text: 'next' }))).toBe('next');
  });

  it.skipIf(!LANGUAGE_HAS_USING).each([['throw 1', 'return deep(0)'], ['deep(0)', 'throw 1']])('is over the stack when a resource fails as it is released: %s, then %s', (release, body) => {
    expect(mapping(answering(`try { using r = { [Symbol.dispose]() { ${release}; } }; void r; ${body}; } catch (error) { return error.name; }`, DEEP))('')).toBe('over-limit');
  });

  it('is over the stack when a JSON file it imports is nested too deep', () => {
    expect(mapping(answering('return typeof list;', "import list from './list.json';"), { 'list.json': '['.repeat(100_000) + ']'.repeat(100_000) })('')).toBe('over-limit');
  });

  const NO_ROOM = 'Invalid regular expression: /a$/u: Stack overflow';

  it.each([
    ['throws', 'return deep(0);'],
    ['catches', "try { return deep(0); } catch { return 'hidden'; }"],
  ])('is over the stack when it %s what the engine says of a pattern it had no room to compile', (_how, body) => {
    expect(mapping(answering(body, `function deep() { throw new SyntaxError('${NO_ROOM}'); }`))('')).toBe('over-limit');
  });

  it('is over the stack when the engine has no room for a pattern, whatever this engine says of that', () => {
    const map = mapping(answering("if (text !== 'deep') return text; try { return deep(0); } catch { return 'hidden'; }", 'function deep(n) { void new RegExp(`(.*?)(?<![ ])[ ]*x${String(n)}`, "su").test("a"); return deep(n + 1) + 1; }'));
    expect(map('next')).toBe('next');
    // Each call compiles a pattern of its own, so most of the stack is filled first by calls that compile none.
    let depth = 0;
    const below = (left: number): string => { depth += 1; return left === 0 ? map('deep') : String(below(left - 1)); };
    expect(() => below(Infinity)).toThrow(RangeError);
    const calls = Math.floor(depth * 0.8);
    expect(below(calls)).toBe('over-limit');
    expect(map('next')).toBe('next');
  });

  it('is over the stack when the engine has no room for a pattern as it compiles the module', () => {
    const program = new OpenProgram(programOf(answering('return 1;')));
    const engine = vi.spyOn(vm, 'compileFunction').mockImplementationOnce(() => { throw new SyntaxError(NO_ROOM); });
    try {
      expect(program.map(mappedFile(''), DEFAULT_PARSE_LIMITS, false)).toMatchObject({ outcome: 'over-limit', limit: 'stackMb' });
    } finally {
      engine.mockRestore();
    }
  });

  it('is not when a pattern is wrong as written, nor when what it catches only looks like one', () => {
    expect(answered("try { new RegExp('('); } catch ({ name }) { return name; }", '')).toBe('SyntaxError');
    expect(answered("try { throw { name: 'SyntaxError', message: { startsWith: () => true, endsWith: () => true } }; } catch { return 'caught'; }", '')).toBe('caught');
  });

  it('is not when it catches any other error', () => {
    expect(answered("try { null.x; } catch ({ name, message: said }) { return name + (said.length > 0); }", '')).toBe('TypeErrortrue');
    expect(answered("try { 'x'.repeat(-1); } catch ({ name }) { return name; }", '')).toBe('RangeError');
    expect(answered("try { throw new Proxy({}, { get() { throw 1; } }); } catch (error) { return typeof error; }", '')).toBe('object');
  });
});

describe('what a map returns', () => {
  const returning = (rows: string, head = ''): string => answering('return 1;', head).replace('[{ value: String(answer(text)) }]', rows);

  it('is read once: a getter cannot change its answer after the check', () => {
    expect(said(mapped(returning('[{ get value() { n += 1; return String(n); } }]', 'let n = 0;')))).toBe('1');
  });

  const NO_TEXTS = ['NaN', 'Infinity', 'undefined', '1n', 'Symbol()', '() => 1', 'new String("a")', '{}', '[]'];
  it.each(NO_TEXTS)('may not hold %s for a text', (value) => {
    expect(mapped(returning(`[{ value: [${NO_TEXTS.join()}][Number(text)] }]`), { text: String(NO_TEXTS.indexOf(value)) })).toMatchObject({ outcome: 'misfit', problem: 'The returned `answers[0].value` must be text' });
  });

  it.each([
    ["[{ value: 'a', SECRET: 1 }]", 'The returned `answers[0]` has a column its table does not declare'], ['[null]', 'The returned `answers[0]` is no object'], ["[['a']]", 'The returned `answers[0]` is no object'], ['Array(1)', 'The returned `answers[0]` is no object'],
    ['new Set()', 'It returned no list for its table `answers`'], ['[], SECRET: 1', 'It returned a table it does not declare'], ["[], ['__proto__']: []", 'It returned a table it does not declare'],
  ])('is held to what it declares: %s', (rows, problem) => {
    expect(mapped(returning(rows))).toMatchObject({ outcome: 'misfit', problem });
  });

  it('may hold any text its columns list, however long, and none that is longer', () => {
    const long = 'x'.repeat(2000);
    const listing = (value: string): string => returning(`[{ value: '${value}' }]`).replace(JSON.stringify({ type: 'text', max: 1024 }), `{ type: 'text', oneOf: ['${long}'] }`);
    const mappedBy = (value: string): MapAnswer => new OpenProgram(programOf(listing(value), {}, { answers: { value: { type: 'text', oneOf: [long] } } })).map(mappedFile(''), DEFAULT_PARSE_LIMITS, false);
    expect(said(mappedBy(long))).toBe(long);
    expect(mappedBy(`${long}x`)).toMatchObject({ outcome: 'misfit' });
  });

  it.each<readonly [string, TableSpecs, object, object]>([
    ['the longest column', { answers: { line: { type: 'integer' }, note: { type: 'text', max: 200 }, kind: { type: 'text', oneOf: ['a', 'ab'] } } }, { line: 1, note: 'n'.repeat(150), kind: 'ab' }, { kind: 'abx' }],
    ['the longest listed text', { answers: { kind: { type: 'text', oneOf: ['a', 'ab'] } } }, { kind: 'ab' }, { kind: 'abx' }],
  ])('is cut no shorter than %s, so a text is whole or a misfit, never a shorter one', (_what, tables, row, change) => {
    const mappedBy = (given: object): MapAnswer => new OpenProgram(programOf(returning(`[${JSON.stringify(given)}]`), {}, tables)).map(mappedFile(''), DEFAULT_PARSE_LIMITS, false);
    expect(mappedBy(row)).toMatchObject({ outcome: 'rows', rows: { answers: [row] } });
    expect(mappedBy({ ...row, ...change })).toMatchObject({ outcome: 'misfit', problem: 'The returned `answers[0].kind` is not one of the texts its column lists' });
  });

  it('is counted before any row is read, and may be as many rows as the limit', () => {
    const answer = new OpenProgram(programOf(returning('Object.defineProperty(Array(3), 0, { get() { throw 1; } })'))).map(mappedFile(''), { ...DEFAULT_PARSE_LIMITS, outputRows: 2 }, false);
    expect(answer).toStrictEqual({ outcome: 'over-limit', limit: 'outputRows', value: 2, found: 3, printed: [] });
    expect(new OpenProgram(programOf(returning("Array(2).fill({ value: '' })"))).map(mappedFile(''), { ...DEFAULT_PARSE_LIMITS, outputRows: 2 }, false)).toMatchObject({ outcome: 'rows' });
  });
});

describe('what a map prints', () => {
  const SAYS = answering("console.log('a', 1, { b: [text] }); console.error(new Error('c')); return '';");

  it('is kept, line by line, for the caller that asks', () => {
    expect(mapped(SAYS, { keepPrinted: true }).printed).toStrictEqual(['a 1 {"b":["the text"]}', 'Error: c']);
  });

  it('shows a function as one, in whatever holds it', () => {
    const says = answering("const own = { f() {}, list: [() => 1, undefined, 1n, NaN], deep: { m: new Map([['a', new Error('e')]]) } }; own.twice = own.deep; own.own = own; console.log(own, Object.create(null), class A {}); return '';");
    expect(mapped(says, { keepPrinted: true }).printed).toStrictEqual(['{"f":"[Function f]","list":["[Function]","undefined","1","NaN"],"deep":{"m":[["a","Error: e"]]},"twice":{"m":[["a","Error: e"]]},"own":"[circular]"} {} [Function A]']);
  });

  it('is each file\'s own, what a promise prints after the map returned among it', () => {
    const program = new OpenProgram(programOf(answering("const say = async () => { await null; console.log(text); }; say(); return '';")));
    expect(['a', 'b'].map((text) => program.map(mappedFile(text), DEFAULT_PARSE_LIMITS, true).printed)).toStrictEqual([['a'], ['b']]);
  });

  it('is kept of a map that then throws', () => {
    expect(mapped(answering("console.log('before'); throw 1;"), { keepPrinted: true })).toMatchObject({ outcome: 'stopped', printed: ['before'] });
  });

  it('is dropped otherwise', () => {
    expect(mapped(SAYS).printed).toStrictEqual([]);
  });

  it.each([true, false])('changes no row, whether it is kept or not: %s', (keepPrinted) => {
    const counts = answering('let n = 0; console.log({ get a() { n += 1; return n; } }, new Proxy({}, { ownKeys() { n += 1; return []; } })); return n;');
    expect(said(mapped(counts, { keepPrinted }))).toBe('2');
  });

  it('is cut to 65,536 characters, a line break for each line among them, and says so', () => {
    const { printed } = mapped(answering("for (let i = 0; i < 3; i += 1) console.log('x'.repeat(40000)); return '';"), { keepPrinted: true });
    expect(printed.map((line) => line.length === 40000 || line.length === 25535 ? line.length : line)).toStrictEqual([40000, 25535, 'VAT keeps the first 65536 characters that a module prints']);
  });

  it('has as much room in every file', () => {
    const program = new OpenProgram(programOf(answering("console.log('x'.repeat(40000)); return '';")));
    expect(['a', 'b'].map((text) => program.map(mappedFile(text), DEFAULT_PARSE_LIMITS, true).printed.map((line) => line.length))).toStrictEqual([[40000], [40000]]);
  });

  it('has an end, though each line of it is empty', () => {
    expect(mapped(answering("for (let i = 0; i < 100000; i += 1) console.log(''); return '';"), { keepPrinted: true }).printed).toHaveLength(65_537);
  });

  it('has an end, though what it shows has none', () => {
    const endless = "const endless = () => new Proxy({}, { ownKeys: () => ['a', 'b'], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }), get: (_, key) => (typeof key === 'symbol' ? undefined : endless()) });";
    const { printed } = mapped(answering(`${endless} console.log(endless(), new Uint8Array(1e6)); return '';`), { keepPrinted: true });
    expect(printed.at(-1)).toBe('VAT keeps the first 65536 characters that a module prints');
  });

  it('leaves out what cannot be read', () => {
    expect(mapped(answering("console.log('a', new Proxy({}, { ownKeys() { throw 1; } })); return '';"), { keepPrinted: true }).printed).toStrictEqual(['a [unreadable]']);
  });
});
