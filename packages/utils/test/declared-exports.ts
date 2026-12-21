/**
 * What each published `@vibe-agent-toolkit/utils` entry exports, read from its built `.d.ts` with the
 * TypeScript compiler: one source for the tests that pin or cite an entry's names.
 */

import { readFileSync } from 'node:fs';

import ts from 'typescript';

import { compareCodeUnits } from '../src/compare-code-units.js';
import { resolveFromImportMeta } from '../src/io.js';

export const PACKAGE_DIR = resolveFromImportMeta(import.meta.url, '..');

export interface DeclarationEntry {
  readonly key: string;
  /** The entry's built declaration file, relative to the package directory. */
  readonly types: string;
}

/**
 * Every `exports` key whose types path is a built declaration anywhere under `./dist/` (nested paths
 * included, so no entry escapes), the root `.` first.
 */
export function declarationEntries(): DeclarationEntry[] {
  const manifest = JSON.parse(readFileSync(`${PACKAGE_DIR}/package.json`, 'utf8')) as { exports: Record<string, { types?: string }> };
  return Object.entries(manifest.exports)
    .filter(([, entry]) => /^\.\/dist\/.+\.d\.ts$/u.test(entry.types ?? ''))
    .map(([key, entry]) => ({ key, types: entry.types ?? '' }))
    .sort((a, b) => compareCodeUnits(a.key, b.key));
}

export interface EntryNames {
  /** Every exported name, runtime or type. */
  readonly all: ReadonlySet<string>;
  /** The names whose declaration has no runtime value, sorted. */
  readonly typeOnly: readonly string[];
}

/** Each entry's exported names, from its built `.d.ts`: one program over every declaration file. */
export function declaredNamesByEntry(): Map<string, EntryNames> {
  const entries = declarationEntries();
  const program = ts.createProgram(
    entries.map(({ types }) => `${PACKAGE_DIR}/${types}`),
    { noEmit: true, skipLibCheck: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2024, types: [] },
  );
  const checker = program.getTypeChecker();
  const byEntry = new Map<string, EntryNames>();
  for (const { key, types } of entries) {
    const file = program.getSourceFile(`${PACKAGE_DIR}/${types}`);
    const moduleSymbol = file === undefined ? undefined : checker.getSymbolAtLocation(file);
    if (moduleSymbol === undefined) throw new Error(`${types} is not a module the compiler can read`);
    const all = new Set<string>();
    const typeOnly: string[] = [];
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      all.add(symbol.name);
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      if ((target.flags & ts.SymbolFlags.Value) === 0) typeOnly.push(symbol.name);
    }
    byEntry.set(key, { all, typeOnly: typeOnly.toSorted(compareCodeUnits) });
  }
  return byEntry;
}
