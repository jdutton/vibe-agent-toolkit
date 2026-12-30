/** What the loader refuses in a module's text, each by name and line, and what it hands on. */

import { describe, expect, it } from 'vitest';

import { compileModule } from '../src/modules/compile.js';
import type { CompileAnswer, CompiledModule } from '../src/modules/program.js';
import { sourceLineOf } from '../src/modules/source-lines.js';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

const typescript = await loadVendoredTypeScript();
const compile = (content: string, path = 'tools/rule.ts'): CompileAnswer => compileModule(typescript, path, content);
function compiled(content: string, path?: string): CompiledModule {
  const answer = compile(content, path);
  if (!answer.ok) throw new Error(answer.problem);
  return answer.compiled;
}

const PACKAGE = 'A module imports by relative path, and from a package only types and `defineMap` of `vibe-agent-toolkit/authoring`; mark a type with `import type`';

const KEPT = 'It uses the name `vat$passOn`: VAT keeps the names that start with `vat$`';

describe('a module the loader refuses', () => {
  it.each<readonly [string, string, string]>([
    ['a value from another package', "import { parse } from 'yaml';", `It imports \`yaml\`. ${PACKAGE}`],
    ['a built-in module of Node', "import fs from 'node:fs';", `It imports \`node:fs\`. ${PACKAGE}`],
    ['a package for its effects', "import 'side-effect';", `It imports \`side-effect\`. ${PACKAGE}`],
    ['a value passed on from another package', "export { parse } from 'yaml';", `It imports \`yaml\`. ${PACKAGE}`],
    ['everything of another package', "export * from 'yaml';", `It imports \`yaml\`. ${PACKAGE}`],
    ['a type not marked as one', "import { Node } from 'typescript';", `It imports \`typescript\`. ${PACKAGE}`],
    ['an absolute path', "import x from '/etc/x.ts';", `It imports \`/etc/x.ts\`. ${PACKAGE}`],
    ['a URL', "import x from 'file:///x.ts';", `It imports \`file:///x.ts\`. ${PACKAGE}`],
    ['another name of the authoring address', "import { defineCheck } from 'vibe-agent-toolkit/authoring';", '`vibe-agent-toolkit/authoring` gives a module `defineMap` and types: it has no `defineCheck`'],
    ['the whole of the authoring address', "import * as vat from 'vibe-agent-toolkit/authoring';", '`vibe-agent-toolkit/authoring` gives a module `defineMap` and types: import `defineMap` by name'],
    ['a reduce', "import { defineReduce } from 'vibe-agent-toolkit/authoring';", 'This version of VAT does not build `defineReduce`'],
    ['nothing of a package', "import {} from 'yaml';", `It imports \`yaml\`. ${PACKAGE}`],
    ['a type beside a value of a package', "import { type A, parse } from 'yaml';", `It imports \`yaml\`. ${PACKAGE}`],
    ['a deferred import', "import defer * as x from './x.ts';", 'It uses `import defer`'],
    ['a name of a JSON file', "import { a } from './x.json';", '`./x.json` has one export, its value: import it as the default'],
    ['another import attribute', "import x from './x.json' with { type: 'text' };", 'It uses an import attribute other than `type: \'json\'`'],
    ['an import attribute of another name', "import x from './x.json' with { kind: 'json' };", 'It uses an import attribute other than `type: \'json\'`'],
    ['a dynamic import', "const x = () => import('./x.ts');", 'It uses `import()`'],
    ['import.meta', 'const here = import.meta.url;', 'It uses `import.meta`'],
    ['a top-level await', 'const x = await 1;', 'It uses `await` at its top level: a module is synchronous'],
    ['a top-level for await', 'for await (const x of []) void x;', 'It uses `await` at its top level: a module is synchronous'],
    ['a top-level await using', 'await using x = null;', 'It uses `await` at its top level: a module is synchronous'],
    ['a dynamic import in what a class extends', "class C extends (import('./x.ts') as any) {}", 'It uses `import()`'],
    ['import.meta in what a class extends', 'class C extends (import.meta as any) {}', 'It uses `import.meta`'],
    ['a top-level return', 'if (1) return;', 'It uses `return` outside a function'],
    ['a top-level yield', 'yield 1;', 'It uses `yield` outside a function'],
    ['a top-level yield with nothing to give', 'yield;', 'It uses `yield` outside a function'],
    ["a yield in a method's name", 'const o = { [yield 1]() {} };', 'It uses `yield` outside a function'],
    ['`arguments` at the top level', 'const a = () => arguments[0];', 'It uses `arguments` outside a function'],
    ['`arguments` as a property', 'const a = { arguments };', 'It uses `arguments` outside a function'],
    ['`new.target` at the top level', 'const a = () => new.target;', 'It uses `new.target` outside a function'],
    ["a name of VAT's own", 'vat$passOn = 1;', KEPT], ["a name of VAT's own, declared", 'const vat$x = 1;', KEPT.replace('passOn', 'x')],
    ['a name imported twice', "import { a } from './b.ts'; import { a } from './c.ts';", 'It declares `a` twice'],
    ['a name imported as a whole and by itself', "import * as a from './b.ts'; import { c as a } from './c.ts';", 'It declares `a` twice'],
    ['a name imported and declared', "import { a } from './b.ts'; function a() {}", 'It declares `a` twice'],
    ['a name imported and declared by a `var` in a block', "import a from './b.ts'; if (1) { for (var a of []); }", 'It declares `a` twice'],
    ['two functions of one name', 'function a() {} function a() {}', 'It declares `a` twice'],
    ['a function and a variable of one name', 'var a; function a() {}', 'It declares `a` twice'],
    ['two constants of one name', 'const { a } = {}; const [a] = [];', 'It declares `a` twice'],
    ['a name exported twice', 'export const a = 1; const b = 2; export { b as a };', 'It exports `a` twice'],
    ['a name exported and passed on', "export const a = 1; export { a } from './b.ts';", 'It exports `a` twice'],
    ['a second default', 'export default 1; export default 2;', 'It exports `default` twice'],
    ['a second default function', 'export default function a() {} export default function b() {}', 'It exports `default` twice'],
    ['a default beside one by name', 'const a = 1; export default 1; export { a as default };', 'It exports `default` twice'],
    ['an export of nothing', 'export { nope };', 'It exports `nope`, which it does not declare'],
    ['a top-level await in what a class extends', 'class C extends (await 1 as any) {}', 'It uses `await` at its top level: a module is synchronous'],
    ['an enum', 'enum Kind { A }', 'It uses an enum. Its TypeScript must be erasable: types that can be taken out and leave JavaScript'],
    ['a namespace with values', 'namespace N { export const a = 1; }', 'It uses a namespace. Its TypeScript must be erasable: types that can be taken out and leave JavaScript'],
    ['a namespace in a namespace, with values', 'namespace A.B { export const c = 1; }', 'It uses a namespace. Its TypeScript must be erasable: types that can be taken out and leave JavaScript'],
    ['a parameter property', 'class C { constructor(readonly a: string) {} }', 'It uses a parameter property. Its TypeScript must be erasable: types that can be taken out and leave JavaScript'],
    ['an import alias', 'import a = N.b;', 'It uses `import =`. Its TypeScript must be erasable: types that can be taken out and leave JavaScript'],
    ['export =', 'export = 1;', 'It uses `export =`. Its TypeScript must be erasable: types that can be taken out and leave JavaScript'],
    ['a type in angle brackets', "const a = <string>'a';", 'It uses a type assertion in angle brackets. Its TypeScript must be erasable: types that can be taken out and leave JavaScript'],
    ['a decorator', 'class C { @d a = 1; }', 'It uses a decorator'],
    ['broken syntax', 'const = 1;', 'It does not parse: Variable declaration expected.'],
    ['`async` spelled with an escape', String.raw`const f = \u0061sync () => {};`, 'It does not parse: Keywords cannot contain escape characters.'],
  ])('for %s', (_what, line, problem) => {
    expect(compile(`\n\n${line}\n`)).toStrictEqual({ ok: false, line: 3, problem, threw: false });
  });

  it('for more nesting than the compiler has stack for', () => {
    expect(compile(`const a = ${'['.repeat(100_000)}${']'.repeat(100_000)};`)).toStrictEqual({ ok: false, line: null, problem: 'It is nested too deep to compile', threw: true });
  });

  it('for whatever makes TypeScript itself fail', () => {
    const failing = { ...typescript, transpileModule: () => { throw new Error('Debug Failure'); } };
    expect(compileModule(failing, 'tools/rule.ts', '')).toStrictEqual({ ok: false, line: null, problem: 'TypeScript cannot compile it', threw: true });
  });

  it('for types in a JavaScript file', () => {
    expect(compile('const a: string = "a";', 'tools/rule.js')).toMatchObject({ ok: false, line: 1, problem: 'It does not parse: Type annotations can only be used in TypeScript files.' });
  });
});

describe('a module the loader takes', () => {
  it('may import types from anywhere, and declare what is only a type', () => {
    const { specifiers, imports, exports } = compiled(`
import type { A } from 'some-package';
import { type B } from './types.ts';
import type C from './gone';
import { type Marked, type Other } from 'some-package';
import { type MapInput } from 'vibe-agent-toolkit/authoring';
export { type Passed } from 'some-package';
export type { D } from './types.ts';
import type { Shared } from './types.ts'; const Shared = 1; void Shared;
declare function declared(): 1; export { declared }; export { A };
function own() { return [arguments, new.target, { arguments: 1 }.arguments]; } void own;
interface Local { a: 1 } export { type Local as Mine }; interface Unmarked { a: 1 } export { Unmarked };
class Kept extends Array<Marked> implements Iterable<Other> {} void Kept;
declare const e: A; declare enum F { G } declare module 'x' { export const y: 1; }
namespace OnlyTypes { export type T = B | C; }
const y = { yield: 1 }.yield; function* g() { yield; return y; } void g;
export const h = (async () => { await null; for await (const x of []) void x; }) satisfies unknown;
`);
    expect(imports).toStrictEqual([]);
    expect(specifiers).toStrictEqual([]);
    expect(exports.map(({ name }) => name)).toStrictEqual(['h']);
  });

  it('names what it asks of each file, and the line', () => {
    const { imports } = compiled("import a, { b as c, type D } from './x.mjs';\nimport * as e from './y.js';\nexport { f as g } from './z.mts';\nexport * as i from './w.ts';\nimport './v.ts';\nimport { defineMap } from 'vibe-agent-toolkit/authoring';\nimport { default as j } from './k.json';\n");
    expect(imports).toStrictEqual([
      { specifier: './x.mjs', names: ['default', 'b'], line: 1 }, { specifier: './y.js', names: [], line: 2 }, { specifier: './z.mts', names: ['f'], line: 3 },
      { specifier: './w.ts', names: [], line: 4 }, { specifier: './v.ts', names: [], line: 5 }, { specifier: './k.json', names: ['default'], line: 7 },
    ]);
  });

  it('names what it exports', () => {
    const { exports, stars } = compiled("export const a = 1, { b, c: [d, ...e] } = x; export function f() {} export class G {} export default 1; const h = 1; export { h as i, type J }; export * as k from './k.ts'; export * from './l.ts'; export type M = 1; export interface N {} export declare const o: 1;");
    expect(new Set(exports.map(({ name }) => name))).toStrictEqual(new Set(['G', 'a', 'b', 'd', 'default', 'e', 'f', 'i', 'k']));
    expect(exports.filter(({ from }) => from !== null)).toStrictEqual([{ name: 'k', from: './k.ts', as: '*' }]);
    expect(stars).toStrictEqual(['./l.ts']);
  });

  it('keeps every line where it was, whatever is taken out', () => {
    const { code, mappings } = compiled("import type {\n  A,\n} from './a.ts';\nexport type {\r\n  B } from './b.ts';\nexport {\n};\nconst here = 1;\n");
    const lines = code.split('\n');
    const line = lines.findIndex((each) => each.includes('here'));
    expect(sourceLineOf(mappings, line + 1, (lines[line] as string).indexOf('here') + 1)).toBe(8);
  });

  it('maps a place in the compiled code to the line the author wrote', () => {
    const { code, mappings } = compiled('interface Gone {\n  a: string;\n}\n\nconst here = 1;\n\n\nfunction f(a: string) {\n  return [here, a].find((x) => x === there);\n}\n');
    const places = (word: string): [line: number, column: number] => {
      const lines = code.split('\n');
      const line = lines.findIndex((each) => each.includes(word));
      return [line + 1, (lines[line] as string).indexOf(word) + 1];
    };
    expect(sourceLineOf(mappings, ...places('there'))).toBe(9);
    expect(sourceLineOf(mappings, ...places('here = 1'))).toBe(5);
    expect(sourceLineOf(mappings, 1, 1)).toBeNull();
    expect(sourceLineOf(mappings, 9999, 1)).toBeNull();
  });

  it('maps a place that a source map says is of no source to no line', () => {
    expect(sourceLineOf('AACA,C,CACA', 1, 1)).toBe(2);
    expect(sourceLineOf('AACA,C,CACA', 1, 2)).toBeNull();
  });
});
