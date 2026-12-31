/** Loading a map: its files, what it declares and its parameters, each checked once, before any file is mapped. */

import { describe, expect, it } from 'vitest';

import { ADDED_COLUMNS } from '../src/modules/declaration.js';
import type { ModuleJob, RunModuleJob } from '../src/modules/jobs.js';
import { loadMap, type MapLoad, type ModuleRefusal, reads } from '../src/modules/load-map.js';
import { mapFile } from '../src/modules/map-file.js';
import { ParseLimitError, ParseWorkerDiedError } from '../src/parse-limits.js';

import { answering, ENTRY, filesOf, jobsHere, withLateFailures } from './helpers/map-modules.js';

const HEAD = "import { defineMap } from 'vibe-agent-toolkit/authoring';";
/** A module with `change` laid over a sound declaration, both as source text. */
const declaring = (change: string): string => `${HEAD}
export default defineMap({ input: { kinds: ['raw'] }, tables: { marks: { line: { type: 'integer' } } }, map: () => ({ marks: [] }), ...{ ${change} } });`;

interface Load { others?: Record<string, string>; parameters?: Record<string, unknown>; runJob?: RunModuleJob }
const load = (source: string, { others = {}, parameters = {}, runJob = jobsHere() }: Load = {}): Promise<MapLoad> =>
  loadMap({ files: filesOf({ [ENTRY]: source, ...others }), runJob }, { module: ENTRY, parameters });
async function refused(source: string, options?: Load): Promise<ModuleRefusal> {
  const answer = await load(source, options);
  if (answer.ok) throw new Error('The module was loaded');
  return answer.refusal;
}

describe('a module that loads', () => {
  it('names the kinds it reads', async () => {
    const answer = await load(declaring(''));
    if (!answer.ok) throw new Error(answer.refusal.message);
    expect(answer.map.kinds).toStrictEqual({ raw: true });
    expect(reads(answer.map, 'raw')).toBe(true);
    expect(reads({ ...answer.map, kinds: {} }, 'raw')).toBe(false);
  });

  it('gives a map its parameters', async () => {
    const answer = await load(answering('return 1;').replace('map:', "parameters: { most: { type: 'integer' }, names: { type: 'list', of: { type: 'text', oneOf: ['a', 'b'] } } }, map:").replace('({ text })', '({ parameters })').replace('answer(text)', "parameters.most + parameters.names.join() + Object.isFrozen(parameters.names)"), { parameters: { most: 7, names: ['b', 'a'] } });
    if (!answer.ok || !reads(answer.map, 'raw')) throw new Error('It was refused');
    expect(await mapFile(jobsHere(), [answer.map], { kind: 'raw', text: '', byteLength: 0 }, { keepPrinted: false })).toMatchObject([{ rows: { answers: [{ value: '7b,atrue' }] } }]);
  });

  it('may take the tables of another map', async () => {
    const more = `${HEAD} const other = defineMap({ input: { kinds: ['raw'] }, tables: { a: { b: { type: 'integer' } } }, map: () => ({ a: [] }) });
export default defineMap({ input: { kinds: ['raw'] }, tables: { ...other.tables, c: other.tables.a }, map: () => ({ a: [], c: [] }) });`;
    expect(await load(more)).toMatchObject({ ok: true, map: { tables: { a: { b: { type: 'integer' } }, c: { b: { type: 'integer' } } } } });
  });

  it('gives its tables, and its parameters with null for one left out', async () => {
    const source = declaring("parameters: { names: { type: 'list', of: { type: 'text' } }, most: { type: 'integer', nullable: true } }");
    expect(await load(source, { parameters: { names: ['a'] } })).toMatchObject({ ok: true, map: { tables: { marks: { line: { type: 'integer' } } }, parameters: { names: ['a'], most: null } } });
  });

  it('reads each file once, however often and in whatever circle it is imported', async () => {
    const compiled: string[] = [];
    const others = {
      'tools/a.ts': "import './b.ts'; import './lib/c.js'; export const a = 1;", 'tools/b.ts': "import './a.ts';",
      'tools/lib/c.js': "import '../a.ts'; import x from '../../data.json'; export default x;", 'data.json': '{}',
    };
    const runJob = jobsHere((job) => { if (job.task === 'compile') compiled.push(job.path); });
    expect(await load(`import { a } from './a.ts'; import './b.ts'; void a; ${declaring('')}`, { others, runJob })).toMatchObject({ ok: true });
    expect(compiled).toStrictEqual([ENTRY, 'tools/a.ts', 'tools/b.ts', 'tools/lib/c.js']);
  });

  it('has one id for one module, which its code, an import, a parameter or a table changes', async () => {
    const id = async (source: string, options: Load = {}): Promise<string> => {
      const answer = await load(source, options);
      if (!answer.ok) throw new Error(answer.refusal.message);
      return answer.map.program.id;
    };
    const source = `import x from './x.json'; void x; ${declaring("parameters: { most: { type: 'integer', nullable: true } }")}`;
    const others = { 'tools/x.json': '1' };
    const ids = await Promise.all([
      id(source, { others }), id(source, { others }), id(`${source} void 0;`, { others }), id(source, { others: { 'tools/x.json': '2' } }),
      id(source, { others, parameters: { most: 1 } }), id(source.replaceAll('marks', 'signs'), { others }),
    ]);
    expect(new Set(ids).size).toBe(5);
    expect(ids[0]).toBe(ids[1]);
  });
});

describe('a module that is refused', () => {
  const A_MODULE = 'A module is a .ts, .mts, .js, .mjs or .json file';
  const TYPES = 'It is a declaration file, which has only types: take them with `import type`';

  it.each([
    ['rule.md', A_MODULE], ['rule.yaml', A_MODULE], ['rule', A_MODULE], ['rule.cjs', A_MODULE], ['rule.cts', A_MODULE], ['rule.tsx', A_MODULE], ['rule.jsx', A_MODULE], ['rule.TS', A_MODULE],
    ['rule.d.ts', TYPES], ['rule.d.mts', TYPES], ['rule.d.css.ts', TYPES], ['.d.ts', TYPES],
  ])('for its name, whoever names it: %s', async (name, problem) => {
    const path = `tools/${name}`;
    const files = filesOf({ [ENTRY]: `\nimport './${name}'; ${declaring('')}`, [path]: declaring('') });
    const from = (module: string): Promise<MapLoad> => loadMap({ files, runJob: jobsHere() }, { module, parameters: {} });
    expect(await from(path)).toStrictEqual({ ok: false, refusal: { code: 'CONFIG_INVALID', at: { path, line: null }, message: `${path}: ${problem}`, thrown: null, printed: [] } });
    expect(await from(ENTRY)).toMatchObject({ ok: false, refusal: { at: { path, line: null }, message: `${path}: ${problem}. tools/rule.ts:2 imports it` } });
  });

  it.each(['tools/rule.mts', 'tools/rule.js', 'tools/rule.mjs', 'tools/d.ts', 'x.d.ts/rule.ts'])('but not for this one: %s', async (module) => {
    expect(await loadMap({ files: filesOf({ [module]: declaring('') }), runJob: jobsHere() }, { module, parameters: {} })).toMatchObject({ ok: true });
  });

  it.each<[string, string, string, string | null, Record<string, string>?]>([
    ['syntax', '\nenum A { B }', 'tools/rule.ts:2: It uses an enum. Its TypeScript must be erasable: types that can be taken out and leave JavaScript', null],
    ['an import', "import './a.ts';", 'tools/a.ts:1: It uses `import()`', null, { 'tools/a.ts': "import('./b.ts');" }],
    ['a file that is not there', "\nimport './gone.ts';", 'tools/gone.ts: It is not there. tools/rule.ts:2 imports it', null],
    ['a name its file does not export', "\nimport { a, b } from './a.ts';", 'tools/rule.ts:2: `./a.ts` exports no `b`. If it is a type, mark it with `import type`', null, { 'tools/a.ts': 'export const a = 1; export interface b {}' }],
    ['a module that JavaScript cannot parse', 'interface Gone {\n}\nexport default () => {\n  let a; let a; };', 'tools/rule.ts:4: It does not parse', "SyntaxError: Identifier 'a' has already been declared"],
    ['a regular expression that no engine takes, which it does not quote', 'const r = /tok_ABC(/;', 'tools/rule.ts:1: It does not parse', 'SyntaxError: Invalid regular expression: /tok_ABC(/: Unterminated group'],
    ['a constant declared twice', '\nconst a = 1;\nconst a = 2;', 'tools/rule.ts:3: It declares `a` twice', null],
    ['tables read above their line', `${HEAD}\nexport default defineMap({\n  tables: T });\nconst T = {};`, 'tools/rule.ts:3: It threw an error', "ReferenceError: Cannot access 'T' before initialization"],
    ['a circle read too early, at the line that reads', "import './b.ts'; export const LIMIT = 5;", 'tools/b.ts:2: It threw an error', "ReferenceError: Cannot access 'LIMIT' before initialization", { 'tools/b.ts': "import { LIMIT } from './rule.ts';\nexport const seen = LIMIT;" }],
    ['a name that two files behind one give', "import { a } from './all.ts';", 'tools/rule.ts:1: `./all.ts` gives `a` from two files', null, { 'tools/all.ts': "export * from './a.ts'; export * from './b.ts';", 'tools/a.ts': 'export const a = 1;', 'tools/b.ts': 'export const a = 2;' }],
    ['JSON that is not', "import x from './x.json'; void x; export default 1;", 'tools/x.json: It is not valid JSON', null, { 'tools/x.json': 'SECRET' }],
    ['a value that is no error', '\nthrow 1;', 'tools/rule.ts: It threw a value that is no `Error`, so VAT cannot tell its line', '1'],
    ['a module that throws', "\nthrow new Error('no');", 'tools/rule.ts:2: It threw an error', 'Error: no'],
    ['a module that throws above its import', "\nthrow new Error('no');\nimport './a.ts';", 'tools/rule.ts:2: It threw an error', 'Error: no', { 'tools/a.ts': '' }],
    ['a global that is absent', '\nconst now = Date.now();', 'tools/rule.ts:2: It threw an error', 'ReferenceError: Date is not defined'],
    ['a module that writes to a built-in', '\nArray.prototype.last = 1;', 'tools/rule.ts:2: It threw an error', 'TypeError: Cannot add property last, object is not extensible'],
    ['what is not an object given', `${HEAD} export default defineMap(null);`, 'tools/rule.ts: It gives `defineMap` no `map` function', null],
    ['a default passed on by `export *`', "import d from './all.ts';", 'tools/rule.ts:1: `./all.ts` exports no `default`. If it is a type, mark it with `import type`', null, { 'tools/all.ts': "export * from './a.ts';", 'tools/a.ts': 'export default 1;' }],
    ['no default export', 'export const a = 1;', 'tools/rule.ts: Its default export is not what `defineMap` or `defineReduce` returns', null],
    ['a default export of its own', 'export default { map: () => ({}) };', 'tools/rule.ts: Its default export is not what `defineMap` or `defineReduce` returns', null],
  ])('for %s', async (_what, source, message, thrown, others = {}) => {
    const refusal = await refused(source, { others });
    expect(refusal).toMatchObject({ code: 'CONFIG_INVALID', message, thrown });
    expect(message.startsWith(refusal.at.line === null ? refusal.at.path : `${refusal.at.path}:${String(refusal.at.line)}`)).toBe(true);
  });

  it('with what it printed before', async () => {
    expect(await refused("console.log('here', 1); throw 1;")).toMatchObject({ printed: ['here 1'] });
    expect(await refused(`console.log('here'); ${declaring('tables: {}')}`)).toMatchObject({ printed: ['here'] });
  });

  it('with what it printed before its parameters were refused', async () => {
    expect(await refused(`console.log('here'); ${declaring("parameters: { most: { type: 'integer' } }")}`)).toMatchObject({ printed: ['here'] });
  });

  it.each([
    ['throws', String.raw`throw new Error('\u001b[2J\u0007 gone');`, { thrown: String.raw`Error: \u001b[2J\u0007 gone` }],
    ['declares', declaring(String.raw`'\u001b[2J\u0007': 1`), { message: expect.stringContaining(String.raw`\u001b[2J\u0007`) as unknown }],
  ])('showing a terminal nothing it would act on, in what it %s', async (_what, source, shown) => {
    expect(await refused(source)).toMatchObject(shown);
  });

  it('for the first of its files in order, whichever compiles first', async () => {
    const here = jobsHere();
    const runJob: RunModuleJob = async (job, byteLength) => {
      if (job.task === 'compile' && job.path === 'tools/a.ts') await new Promise((resolve) => { setImmediate(resolve); });
      return here(job, byteLength);
    };
    expect(await refused("import './a.ts'; import './b.ts';", { runJob, others: { 'tools/a.ts': 'enum A {}', 'tools/b.ts': 'enum B {}' } })).toMatchObject({ at: { path: 'tools/a.ts' } });
  });

  it('for what an async helper throws as it loads', async () => {
    const refusal = await withLateFailures((next) => refused(`const go = async () => { throw new Error('late'); }; go(); ${declaring('')}`, { runJob: jobsHere(undefined, next) }));
    expect(refusal).toMatchObject({ message: 'tools/rule.ts:1: It threw an error', thrown: 'Error: late' });
  });

  it('finds a name through `export * from`, in a circle too', async () => {
    const others = { 'tools/a.ts': "export * from './b.ts';", 'tools/b.ts': "export * from './a.ts'; export const deep = 1;" };
    expect(await load(`import { deep } from './a.ts'; void deep; ${declaring('')}`, { others })).toMatchObject({ ok: true });
    expect(await refused("import { gone } from './a.ts';", { others })).toMatchObject({ message: 'tools/rule.ts:1: `./a.ts` exports no `gone`. If it is a type, mark it with `import type`' });
  });
});

describe('a declaration that is refused', () => {
  it.each<readonly [string, string, string]>([
    ['a kind this version does not build', "input: { kinds: ['raw', 'data'] }", '`input.kinds[1]`: This version of VAT builds only the kinds `json`, `jsonc`, `jsonl`, `yaml`, `ts`, `tsx`, `dts`, `js`, `markdown`, `raw`, not `data`'],
    ['no kinds', 'input: { kinds: [] }', '`input.kinds`: List a kind'],
    ['rows for a map', "input: { kinds: ['raw'], rows: {} }", '`input`: This version of VAT does not know the key `rows`'],
    ['a key of its own', 'reads: 1', 'This version of VAT does not know the key `reads`'],
    ['no map', 'map: 1', 'It gives `defineMap` no `map` function'],
    ['a key the types lack', "tables: { marks: { line: { type: 'integer', nulable: true } } }", '`tables.marks.line`: This version of VAT does not know the key `nulable`'],
    ['nullable: false', "tables: { marks: { line: { type: 'integer', nullable: false } } }", '`tables.marks.line.nullable`: Use `true`'],
    ['an unknown type', "tables: { marks: { line: { type: 'date' } } }", '`tables.marks.line.type`: Use one of `integer`, `real`, `boolean`, `text`'],
    ['text with no bound', "tables: { marks: { name: { type: 'text' } } }", '`tables.marks.name`: Give text either `max` or `oneOf`'],
    ['text with both', "tables: { marks: { name: { type: 'text', max: 1, oneOf: ['a'] } } }", '`tables.marks.name`: Give text either `max` or `oneOf`'],
    ['a max over 1,024', "tables: { marks: { name: { type: 'text', max: 1025 } } }", '`tables.marks.name.max`: Use a whole number from 1 to 1024'],
    ['a max for a number', "tables: { marks: { line: { type: 'integer', max: 5 } } }", '`tables.marks.line`: This version of VAT does not know the key `max`'],
    ['no value to choose', "tables: { marks: { name: { type: 'text', oneOf: [] } } }", '`tables.marks.name.oneOf`: List a text'],
    ['a value SQLite would change', String.raw`tables: { marks: { name: { type: 'text', oneOf: ['a\0'] } } }`, '`tables.marks.name.oneOf[0]`: SQLite would change a text with a NUL or half of a surrogate pair'],
    ['no table', 'tables: {}', '`tables`: Declare a table'],
    ['a table with no column', 'tables: { marks: {} }', '`tables.marks`: Declare a column'],
    ['a table called routes', "tables: { routes: { line: { type: 'integer' } } }", '`tables.routes`: VAT keeps the name `routes` for its own table of each map'],
    ['a table name in capitals', "tables: { Marks: { line: { type: 'integer' } } }", '`tables.Marks`: Use only lower-case letters, digits and `_`, starting with a letter'],
    ['a column name with two underscores', "tables: { marks: { a__b: { type: 'integer' } } }", '`tables.marks.a__b`: Use a single `_`: two together separate a module from its table in SQL'],
    ['a parameter of an unknown type', "parameters: { most: { type: 'map' } }", '`parameters.most.type`: Use one of `integer`, `real`, `boolean`, `text`, `list`'],
    ['a key a parameter lacks', "parameters: { most: { type: 'integer', default: 1 } }", '`parameters.most`: This version of VAT does not know the key `default`'],
    ['a max of 0', "tables: { marks: { name: { type: 'text', max: 0 } } }", '`tables.marks.name.max`: Use a whole number from 1 to 1024'],
    ['a max of 1.5', "tables: { marks: { name: { type: 'text', max: 1.5 } } }", '`tables.marks.name.max`: Use a whole number from 1 to 1024'],
    ['half of a pair to choose', String.raw`tables: { marks: { name: { type: 'text', oneOf: ['\ud800'] } } }`, '`tables.marks.name.oneOf[0]`: SQLite would change a text with a NUL or half of a surrogate pair'],
    ['a symbol, which no thread can post', 'reads: Symbol()', 'This version of VAT does not know the key `reads`'],
    ['a circle, which has no end', 'reads: (() => { const a = {}; a.a = a; return a; })()', 'This version of VAT does not know the key `reads`'],
    ['a function for a value', 'tables: { marks: { line: () => 1 } }', '`tables.marks.line`: Give an object'],
  ])('for %s', async (_what, change, problem) => {
    expect(await refused(declaring(change))).toStrictEqual({ code: 'CONFIG_INVALID', at: { path: ENTRY, line: null }, message: `${ENTRY}: ${problem}`, thrown: null, printed: [] });
  });

  it.each([...ADDED_COLUMNS])('for the column %s, which VAT adds', async (column) => {
    expect((await refused(declaring(`tables: { marks: { ${column}: { type: 'integer' } } }`))).message).toBe(`${ENTRY}: \`tables.marks.${column}\`: VAT adds a column of this name to the row`);
  });

  it('names everything wrong at once', async () => {
    expect((await refused(declaring("reads: 1, tables: { marks: { line: { type: 'integer', nulable: true } } }"))).message)
      .toBe(`${ENTRY}: \`tables.marks.line\`: This version of VAT does not know the key \`nulable\`; This version of VAT does not know the key \`reads\``);
  });
});

describe('parameters that are refused', () => {
  it('are named together, and no value is', async () => {
    const source = declaring("parameters: { names: { type: 'list', of: { type: 'text' } }, most: { type: 'integer' } }");
    expect(await refused(source, { parameters: { most: 'SECRET', other: 'SECRET' } })).toMatchObject({
      message: `${ENTRY}: Config gives parameters that do not fit it: \`other\` is not declared; \`names\` is missing: it must be a list; \`most\` must be an integer`,
    });
  });
});

describe('a module that stops its thread as it loads', () => {
  const failing = (task: ModuleJob['task'], error: Error): RunModuleJob => {
    const here = jobsHere();
    return (job, byteLength) => (job.task === task ? Promise.reject(error) : here(job, byteLength));
  };

  it.each<readonly [string, ModuleJob['task'], Error, string]>([
    ['time', 'describe', new ParseLimitError('timeMs', 30_000), 'It could not be loaded: it ran longer than 30 s'],
    ['size', 'compile', new ParseLimitError('inputBytes', 8, 9), 'It could not be loaded: it is larger than the 8 bytes VAT reads'],
    ['a dead thread', 'describe', new ParseWorkerDiedError({ cause: new Error('/Users/host/secret') }), 'Its thread died as it was loaded'],
  ])('by %s is refused, and names no host path', async (_what, task, error, problem) => {
    expect(await refused(answering(''), { runJob: failing(task, error) })).toStrictEqual({ code: 'CONFIG_INVALID', at: { path: ENTRY, line: null }, message: `${ENTRY}: ${problem}`, thrown: null, printed: [] });
  });

  it('by a full stack is refused', async () => {
    expect(await refused('const f = (): number => f() + 1; f();')).toMatchObject({ message: `${ENTRY}: It could not be loaded: it ran out of its 4 MiB of stack: it called itself too deep, or passed too many arguments at once` });
  });

  it('by a fault of VAT stays an error', async () => {
    await expect(load(answering(''), { runJob: failing('describe', new Error('broken install')) })).rejects.toThrow('broken install');
  });
});
