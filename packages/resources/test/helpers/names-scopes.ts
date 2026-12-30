/**
 * What a map is told of each name in plain JavaScript, against what ESLint's own scope analysis finds. TypeScript's type
 * checker is no judge there: its binder treats JavaScript in ways of its own, and the lookup would share each mistake.
 */

import { Linter, type Scope } from 'eslint';

import type ts from '../../src/vendor/typescript.cjs';

import { namesIn, typescript } from './names-in.js';

/** For each name that a scope decides, by where it starts: where the names that declare it start. */
function scopesOf(text: string, sourceType: 'module' | 'commonjs'): ReadonlyMap<number, readonly number[]> {
  const linter = new Linter();
  const failure = linter.verify(text, { languageOptions: { ecmaVersion: 'latest', sourceType }, linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' } }).find(({ fatal }) => fatal);
  if (failure !== undefined) throw new Error(`ESLint cannot read it: ${failure.message} at line ${String(failure.line)}`);
  const startOf = (name: unknown): number => (name as { readonly range: readonly [number, number] }).range[0];
  const declaring = ({ defs = [] }: Partial<Scope.Variable>): number[] => [...new Set(defs.map(({ name }) => startOf(name)))].toSorted((a, b) => a - b);
  const found = new Map<number, readonly number[]>();
  const scopes = linter.getSourceCode().scopeManager?.scopes ?? [];
  for (const { identifier, resolved } of scopes.flatMap(({ references }) => references)) found.set(startOf(identifier), declaring(resolved ?? {}));
  for (const variable of scopes.flatMap(({ variables }) => variables)) for (const start of declaring(variable)) found.set(start, declaring(variable));
  return found;
}

export interface Judged { names: number; readonly faults: string[] }
export const nothingJudged = (): Judged => ({ names: 0, faults: [] });

/** Adds to `sum` each name of `text` that the two do not say the same of. */
export function judgeScopes(sum: Judged, text: string, where = ''): void {
  const { tree, names, all } = namesIn('js', text);
  const theirs = scopesOf(text, typescript.isExternalModule(tree) ? 'module' : 'commonjs');
  for (const name of all) {
    const ours = names.declarationsOf(name)?.map((each) => ((each as ts.NamedDeclaration).name as ts.Node).getStart(tree)).toSorted((a, b) => a - b);
    const wanted = theirs.get(name.getStart(tree));
    const status = names.globalStatus(name);
    sum.names += 1;
    const isWrong = JSON.stringify(ours) !== JSON.stringify(wanted) || (wanted?.length === 0 && status !== 'possiblyGlobal');
    if (isWrong) sum.faults.push(`${where}:${String(tree.getLineAndCharacterOfPosition(name.getStart(tree)).line + 1)} ${name.text} (${String(status)}): ${JSON.stringify(ours)}, not ${JSON.stringify(wanted)}`);
  }
}
