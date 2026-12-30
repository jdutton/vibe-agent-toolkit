/** Runs a program beside a planted global, to see whether a use of that name reaches it. */

import vm from 'node:vm';

import ts from 'typescript';

import type { GridProgram } from './name-grid.js';
import type { NameProgram } from './name-programs.js';
import { parsedOf, programFrom } from './names-checker.js';
import { namesIn, type TypeScriptOfNames } from './names-in.js';

/** Plain JavaScript runs as it stands: nothing compiles it. */
type Program = Pick<NameProgram, 'text' | 'isModule'> & { readonly kind?: 'js' };
/** For each use, in order: whether it ran, and whether the global was read or written there. */
interface Seen { readonly ran: boolean[]; readonly reached: boolean[]; /** Whether a name read before its declaration had run ended it. */ tooSoon: boolean }

/** What is said of each use that `/*U*` + `/` marks. */
export function statusesOf({ text, kind }: { readonly text: string; readonly kind?: 'ts' | 'js' }, by?: TypeScriptOfNames): (string | null)[] {
  const { tree, names, all } = namesIn(kind ?? 'ts', text, by);
  return all.filter((name) => name.text === 'fetch' && tree.text.slice(0, name.getStart(tree)).endsWith('/*U*/')).map((name) => names.globalStatus(name));
}

/** What an older target has no form for: these are compiled for each target that treats one of them in its own way. */
const REWRITTEN = /\.\.\.|\basync\b|\busing\b|\?\./;

/** What TypeScript emits in each way that could keep the name apart from the global or not, each different text once. */
function emitted({ text, kind }: Program): Set<string> {
  // As a script, and in the function that Node wraps a CommonJS module in.
  if (kind === 'js') return new Set([text, `(function () { ${text}\n}).call(exports);`]);
  // A file compiled by itself keeps a `const enum`, and a name that stands for another's.
  const alone = /\b(?:enum|namespace)\b/.test(text) ? [true, false] : [true];
  const decorators = text.includes('@d') ? [true, false] : [false];
  const module = text.includes('export { /*U*/') ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext;
  const texts = new Set<string>();
  const parsed = parsedOf({ 'a.ts': text });
  const { ES2015, ES2017, ES2018, ES2022, ESNext } = ts.ScriptTarget;
  for (const target of REWRITTEN.test(text) ? [ES2015, ES2017, ES2018, ES2022, ESNext] : [ES2015, ES2022, ESNext]) for (const isolatedModules of alone) for (const experimentalDecorators of decorators) {
    const options = { target, module, isolatedModules, experimentalDecorators, emitDecoratorMetadata: experimentalDecorators, alwaysStrict: false, noLib: true, types: [], ignoreDeprecations: '6.0' };
    programFrom(parsed, options, (_name, written) => { texts.add(written); }).emit();
  }
  return texts;
}

/** A name read too soon, a constant assigned to, a function that calls itself, or text this Node cannot run: the program ends there, and reaches nothing more. */
const ENDS = new Set(['ReferenceError', 'TypeError', 'RangeError', 'SyntaxError']);

/** What stands for another module. */
const OTHER = (): object => Object.assign([1], { a: 1, b: { a: 1 }, fetch: 1, default: 1, __esModule: true });

/** @returns Whether it ran to its end */
function run(script: string, isModule: boolean, seen: Seen): boolean {
  let now = 0;
  const context = vm.createContext({
    exports: {}, module: { exports: {} }, require: OTHER, at: (use: number) => { now = use; }, see: () => { seen.ran[now] = true; return 1; },
    touched: () => { seen.ran[now] = true; seen.reached[now] = true; },
    // What a program waits for is done before its script returns.
  }, { microtaskMode: 'afterEvaluate' });
  new vm.Script("(() => { const [t, p] = [touched, () => 1]; Object.defineProperty(globalThis, 'fetch', { get() { t(); return p; }, set() { t(); }, configurable: true, enumerable: true }); })()").runInContext(context);
  try {
    // eslint-disable-next-line sonarjs/code-eval -- the programs are this suite's own, and only a script's top level shows whether its `var` is the global
    vm.runInContext(isModule ? `(function () { "use strict"; ${script.replaceAll('export {};', '')}\n}).call(undefined)` : script, context);
    return true;
  } catch (error) {
    const { name, message } = error as Error;
    if (!ENDS.has(name)) throw error;
    if (message.includes('before initialization')) seen.tooSoon = true;
    return false;
  }
}

export function seenIn(program: Program): Seen {
  const seen: Seen = { ran: [], reached: [], tooSoon: false };
  for (const script of emitted(program)) {
    const isWhole = run(script, program.isModule, seen);
    // `export { fetch }` runs with the module, and calls nothing.
    if (isWhole && program.text.includes('export { /*U*/')) seen.ran[0] = true;
  }
  return seen;
}

const MODULE_M = 'export declare const fetch: any; export declare const b: any; declare const d: any; export default d; export type T = any;';
/** An ES module's text for a function: no script can hold its imports and exports. What it imports is there before all else runs. */
function inFunction(text: string): string {
  const isImport = (line: string): boolean => line.startsWith('import ');
  const lines = text.split('\n');
  const imports = lines.filter(isImport).map((line) => line
    .replace(/^import \{ (.*) \} from .*$/, (_, names: string) => `const { ${names.replaceAll(' as ', ': ')} } = require();`)
    .replace(/^import (?:\* as )?(\w+) from .*$/, 'const $1 = require();')
    .replace(/^import "m";$/, ''));
  const rest = lines.filter((line) => !isImport(line)).map((line) => line
    .replace(/^export \{[^}]*\};$/, '')
    .replace(/^export default (?!function|class)/, 'void ')
    .replace(/^export (?:default )?/, ''));
  return [...imports, ...rest].join('\n');
}

/** The same for one of the grid, as either kind of module: CommonJS leaves no local for what is exported or imported, and an ES module does. */
export function seenAsModule({ text, kind, target, isChecked }: Pick<GridProgram, 'text' | 'kind' | 'target' | 'isChecked'>): Seen {
  const seen: Seen = { ran: [], reached: [], tooSoon: false };
  const { CommonJS, ESNext } = ts.ModuleKind;
  const parsed = parsedOf(isChecked ? { [`a.${kind}`]: text, 'm.d.ts': MODULE_M } : { [`a.${kind}`]: text });
  // Only CommonJS has a form for these.
  for (const module of /import fetch = require|export =/.test(text) ? [CommonJS] : [CommonJS, ESNext]) {
    const options = {
      target: ts.ScriptTarget[target], module, isolatedModules: !isChecked, noCheck: !isChecked, moduleResolution: ts.ModuleResolutionKind.Bundler, esModuleInterop: true, allowJs: true, outDir: '/o', alwaysStrict: false, noLib: true, types: [],
      ignoreDeprecations: '6.0', experimentalDecorators: text.includes('@d'),
    };
    programFrom(parsed, options, (name, written) => {
      if (name === '/o/a.js') run(module === ESNext ? inFunction(written) : `(function () { ${written}\n}).call(exports);`, module === ESNext, seen);
    }).emit();
  }
  return seen;
}

const isClaimed = (status: string | null): boolean => status === 'hidden' || status === 'imported';

/** @returns Each use that is called hidden or imported where a program reached the global, how many that are called so ran, each that never did, for such a program tests nothing, and how many never did because a name was read too soon */
export function judged<One extends Pick<Program, 'text'> & { readonly kind?: 'ts' | 'js' }>(programs: readonly One[], seenOf: (program: One) => Seen): { readonly wrong: string[]; readonly hidden: number; readonly unrun: string[]; readonly tooSoonToRun: number } {
  const wrong: string[] = [];
  const unrun: string[] = [];
  let [hidden, tooSoonToRun] = [0, 0];
  for (const program of programs) {
    // Only these two can be wrong, so only their programs are run.
    const claimed = statusesOf(program).flatMap((status, use) => (isClaimed(status) ? [use] : []));
    if (claimed.length === 0) continue;
    const { ran, reached, tooSoon } = seenOf(program);
    for (const use of claimed) {
      if (ran[use] === true) hidden += 1;
      else if (tooSoon) tooSoonToRun += 1;
      else unrun.push(`use ${String(use)} of ${program.text}`);
      if (reached[use] === true) wrong.push(`use ${String(use)} of ${program.text}`);
    }
  }
  return { wrong, hidden, unrun, tooSoonToRun };
}
