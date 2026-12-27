/**
 * `ts__exports.space` of the JavaScript forms, held to TypeScript's CHECKER through a file that
 * imports the module: the binder says what one file declares, never that `module.exports =
 * require('./b.js')` hands on the other module's types. Each case states whether the importer can
 * use a type, the checker is asked the same, and a `value` where it can is a wrong row unless the
 * case is one of the named bounds.
 */

import { describe, expect, it } from 'vitest';

import type { ExtractedTsExport } from '../src/projection/ts-extractor.js';
import type ts from '../src/vendor/typescript.cjs';

import { loadTypeScriptBeforeAll, tsRowsOf, vendoredTypeScript } from './helpers/ts-rows.js';

loadTypeScriptBeforeAll();

type Space = ExtractedTsExport['space'];

/** One `a.js`, the `space` of its first export row, and whether an importer can use a type from it. */
interface ImporterCase {
  readonly text: string;
  readonly space: Space;
  readonly typed: boolean;
}

/** The module every `require('./b.js')` reaches: a class `C`, and a namespace `ns` holding another. */
const DEPENDENCY = 'export class C { c = 1 }\nexport namespace ns { export class C { d = 1 } }\n';

/** Each way an importer names a type from `a.js`: the module, an export `C`, the default, and a member of each. */
const USES = [
  "import X = require('./a.js'); let t: X;",
  "import { C } from './a.js'; let t: C;",
  "import X = require('./a.js'); let t: X.C;",
  "import { C } from './a.js'; let t: C.C;",
  "import X from './a.js'; let t: X;",
];

/** TypeScript's program maker, outside the typing VAT's code holds the module by. */
type ProgramMaker = Pick<typeof ts, 'createProgram'>;

/** Whether any of {@link USES} type-checks against `text` as `a.js`, by a program over in-memory files. */
function importerCanUseType(text: string): boolean {
  const typescript = vendoredTypeScript();
  const uses = USES.map((use, index) => [`/use${String(index)}.cts`, use] as const);
  const files = new Map<string, string>([['/a.js', text], ['/b.ts', DEPENDENCY], ...uses]);
  const host: ts.CompilerHost = {
    getSourceFile: (name, options) => {
      const source = files.get(name);
      return source === undefined ? undefined : typescript.createSourceFile(name, source, options);
    },
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name),
    getDefaultLibFileName: () => '/lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };
  const program = (typescript as unknown as ProgramMaker).createProgram(uses.map(([name]) => name), {
    allowJs: true, noLib: true, noEmit: true, types: [], esModuleInterop: true, strict: true,
    module: typescript.ModuleKind.NodeNext, moduleResolution: typescript.ModuleResolutionKind.NodeNext, target: typescript.ScriptTarget.ESNext,
  }, host);
  return uses.some(([name]) => program.getSemanticDiagnostics(program.getSourceFile(name)).length === 0);
}

const FIRST_B = "const b = require('./b.js');\n";

/** A whole-module assignment whose shape comes from elsewhere: null, and the importer can use a type. */
const HANDED_ON = [
  "module.exports = require('./b.js');",
  "module.exports = { ...require('./b.js') };",
  "module.exports = require('./b.js').ns;",
  "module.exports = require('./b.js')['ns'];",
  "module.exports = (require('./b.js'));",
  "module.exports = exports = require('./b.js');",
  "module.exports = exports = { ...require('./b.js') };",
  "module.exports = c ? require('./b.js') : require('./b.js');",
  "module.exports = require('./b.js') || {};",
  "module.exports = (() => require('./b.js'))();",
  "function f() { return require('./b.js'); }\nmodule.exports = f();",
  `${FIRST_B}module.exports = b;`,
  `${FIRST_B}module.exports = (b);`,
  `${FIRST_B}module.exports = b.ns;`,
  `${FIRST_B}module.exports = { ...b };`,
  `${FIRST_B}module.exports = { a: 1, ...b };`,
  `${FIRST_B}module.exports = { b }.b;`,
  'class C {}\nmodule.exports = { C };',
  "const { C } = require('./b.js');\nmodule.exports = { C };",
];

/** Null though no type gets through: the rule reads one expression, and nulls all it cannot call self-contained. */
const UNKNOWN_WITHOUT_TYPE = [
  'class C {}\nmodule.exports = { C, a: 1 };',
  'class C {}\nmodule.exports = { C, m() {} };',
  'module.exports = { ...{ a: 1 } };',
  'module.exports = f();',
  'module.exports = new F();',
  'module.exports = -1;',
  'module.exports = ({ a: 1 });',
  'module.exports = exports = class {};',
];

/** Said whole by the assignment itself: `value`, and no type gets through. */
const VALUES = [
  'module.exports = {};',
  'module.exports = { C: class {} };',
  'class C {}\nmodule.exports = { C: C, m() {}, get g() { return 1; } };',
  "module.exports = { C: require('./b.js').C, b: require('./b.js') };",
  "module.exports = function () { return require('./b.js'); };",
  "module.exports = () => require('./b.js');",
  "module.exports = [require('./b.js')];",
  'module.exports = `a${1}`;',
  'module.exports = null;',
  'module.exports = true;',
  'module.exports = false;',
  // One export's own value is not the module: its type does not go with it.
  "exports.C = require('./b.js');",
  "exports.C = require('./b.js').C;",
  "exports.C = { ...require('./b.js') };",
  'exports.C = function () { this.x = 1; };',
  'exports.C = exports.D = class {};',
  'export function C() {}',
];

/** `value` though the importer can also use a type: only a JSDoc comment or the export's use as a constructor says so, which no row reads. */
const BOUNDS = [
  'export function C() { this.x = 1; }',
  '/** @constructor */\nexport function C() {}',
  'export function C() {}\nC.prototype.m = function () {};',
  'export default function C() { this.x = 1; }',
  'export const C = function () {};\nC.prototype.m = function () {};',
  'function make() { return function () {}; }\nexport const C = make();\nC.prototype.m = function () {};',
  'export const C = {};\nC.prototype = {};',
  'export const C = {};\nC.C = function () {};\nC.C.prototype.m = function () {};',
  "/** @type {typeof import('./b.js')} */\nmodule.exports = { C: 1 };",
  '/** @typedef {number} C */\nmodule.exports = {};',
];

const CASES: readonly ImporterCase[] = [
  ...HANDED_ON.map((text) => ({ text, space: null, typed: true })),
  ...UNKNOWN_WITHOUT_TYPE.map((text) => ({ text, space: null, typed: false })),
  ...VALUES.map((text) => ({ text, space: 'value' as const, typed: false })),
  { text: 'module.exports = class {};', space: 'both', typed: true },
  { text: 'exports = module.exports = class {};', space: 'both', typed: true },
  { text: 'exports.C = class {};', space: 'both', typed: true },
];

describe('ts__exports.space of a js file, against a file that imports it', () => {
  it.each(CASES)('$space, a type for the importer: $typed: $text', ({ text, space, typed }) => {
    expect(tsRowsOf(text, 'js').exports[0]?.space).toBe(space);
    expect(importerCanUseType(text)).toBe(typed);
  });

  it.each(BOUNDS)('says value, a documented bound, where the importer also has a type: %s', (text) => {
    expect(tsRowsOf(text, 'js').exports[0]?.space).toBe('value');
    expect(importerCanUseType(text)).toBe(true);
  });
});
