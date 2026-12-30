/**
 * What a map is told of each name agrees with TypeScript's type checker: over the cases written by hand, over whole
 * packages with their imports resolved, and over a part of what every package ships, each file alone.
 */

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { NAME_CASES } from '../helpers/name-cases.js';
import { comparePackage, compareShippedFiles } from '../helpers/name-files.js';
import { TYPES } from '../helpers/name-programs.js';
import { compareFile, compareText, nothingCompared, programOf, type SetApart } from '../helpers/names-checker.js';
import { namesIn } from '../helpers/names-in.js';

const NONE_APART = nothingCompared().apart;

/** What is said of each name in the last of `files`. */
function compared(files: Readonly<Record<string, string>>): { readonly faults: readonly string[]; readonly apart: Partial<Record<SetApart, number>> } {
  const program = programOf(files);
  const sum = nothingCompared();
  const last = `/${String(Object.keys(files).at(-1))}`;
  compareFile(sum, program.getTypeChecker(), program.getSourceFile(last) ?? expect.fail(last), 'ts');
  return { faults: sum.faults, apart: Object.fromEntries(Object.entries(sum.apart).filter(([, count]) => count > 0)) };
}

describe('the checker finds for each name what a map is told', () => {
  it('in every case written by hand, but where it looks no name up, answers in part or with what it then calls an error, or reads JavaScript wrong', () => {
    const differing = [...NAME_CASES].filter(([, { kind = 'ts', text }]) => {
      const sum = nothingCompared();
      compareText(sum, kind, text);
      return sum.faults.length > 0;
    });
    expect(differing.map(([title]) => title)).toStrictEqual([
      // The two are one variable, and it gives the parameter alone.
      "a parameter that is also a property, and a var of its constructor's",
      'a type-only import does not end the search for a value', 'an attribute of an import, by a name', 'a parameter of a JSDoc function type',
      // It puts these where no program has them: `names-in-javascript.system.test.ts` has another judge.
      ...[...NAME_CASES.keys()].filter((title) => title.startsWith('plain JavaScript, ')), 'a parameter, inside `with`',
    ]);
  });

  it.each([['schema', 3000], ['utils', 32_000], ['resources', 95_000]] as const)('in every file of `%s`, its imports resolved', (name, least) => {
    const { names, faults, apart } = comparePackage(name);
    expect({ faults, apart }).toStrictEqual({ faults: [], apart: NONE_APART });
    expect(names).toBeGreaterThan(least);
  });

  it('in half of the files that ship, alone', () => {
    const { files, exporting, names, apart, faults } = compareShippedFiles(2);
    expect({ faults, apart }).toStrictEqual({ faults: [], apart: { ...NONE_APART, assigned: expect.any(Number) as number } });
    // The checker reads the `module` of `module.exports =` as declared there, unless what it exports is a list of names.
    expect(apart.assigned).toBeLessThanOrEqual(exporting);
    expect(exporting).toBeGreaterThan(25);
    expect(files).toBeGreaterThan(450);
    expect(names).toBeGreaterThan(130_000);
  });
});

describe('a type called hidden is not the global one, as the compiler finds beside a global of that name', () => {
  it('in every place a type can stand to what declares it, in a module and in a script', () => {
    const wrong: string[] = [];
    let [hidden, global] = [0, 0];
    for (const text of TYPES.flatMap((each) => [each, `export {}; ${each}`])) {
      const program = programOf({ 'a.ts': text, 'g.d.ts': 'interface R { planted: 1 } declare namespace R { type Q = 1 }' });
      const file = program.getSourceFile('/a.ts') ?? expect.fail(text);
      const start = text.indexOf('/*U*/') + '/*U*/'.length;
      const { names, all } = namesIn('ts', text);
      const asked = all.find((name) => name.end === start + 1) ?? expect.fail(text);
      const use = ts.forEachChild(file, function find(node): ts.Node | undefined { return ts.isIdentifier(node) && node.end === start + 1 ? node : ts.forEachChild(node, find); });
      const from = (program.getTypeChecker().getSymbolAtLocation(use ?? expect.fail(text))?.declarations ?? []).map((each) => each.getSourceFile());
      const isGlobal = from.some((each) => each !== file);
      const isHidden = names.globalStatus(asked) === 'hidden';
      if (isHidden && isGlobal) wrong.push(text);
      hidden += Number(isHidden);
      global += Number(isGlobal);
    }
    expect(wrong).toStrictEqual([]);
    expect(Math.min(hidden, global)).toBeGreaterThan(10);
  });
});

describe('the two are apart only where the file alone cannot tell, or the program and the checker differ', () => {
  const USE = '\nexport const f = (r: Response) => new Response(String(r.a));';
  const [TYPE, VALUE] = ['export interface Response { a: 1 }', 'export const Response = 1;'];
  it.each<readonly [string, Readonly<Record<string, string>>, Partial<Record<SetApart, number>>]>([
    ['a type-only import of a type', { 'x.ts': TYPE, 'a.ts': `import type { Response } from './x.ts';${USE}` }, {}],
    ['one name of a list that is type-only', { 'x.ts': TYPE, 'a.ts': `import { type Response } from './x.ts';${USE}` }, {}],
    ['a plain import that turns out to be a type', { 'x.ts': TYPE, 'a.ts': `import { Response } from './x.ts';${USE}` }, { undecided: 1 }],
    ['a plain import that turns out to be a value', { 'x.ts': VALUE, 'a.ts': "import { Response } from './x.ts';\nexport const f = (r: Response) => r;" }, { undecided: 1 }],
    ['a type-only import that a program would run', { 'x.ts': 'export class Response {}', 'a.ts': "import type { Response } from './x.ts';\nnew Response();" }, { erased: 1 }],
    ['a name for a type of a namespace, used as a value', { 'a.ts': 'class R { a = 1 }\nnamespace T { export interface I { b: 1 } }\nexport namespace M { import R = T.I; export const n = new R().a; }' }, { undecided: 1 }],
    ["a body's function, for a default in its parameters", { 'a.ts': 'export {}; function g(a = p) { function p() {} return a }' }, { body: 1 }],
    ['imports of every form, resolved', { 'v.ts': 'export class V {}\nexport const w = 1;\nexport default function d() {}\nexport namespace N { export const x = 1; }', 'u.ts': "import d, { V, w as y, N } from './v.ts';\nimport * as all from './v.ts';\nimport e = N.x;\nd(); new V(); y; e; all.w;\nlet v: V;\n{ const V = 1; V; }\nexport { V as W, d };\nexport { w } from './v.ts';" }, {}],
  ])('%s', (_what, files, apart) => {
    expect(compared(files)).toStrictEqual({ faults: [], apart });
  });
});
