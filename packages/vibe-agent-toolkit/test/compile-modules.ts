/** Compiles modules against a copy of the types, with this repository's own strict options. */

import { readFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';

import type { TypeSource, TypeSources } from './later-types.js';

export const REPO = resolveFromImportMeta(import.meta.url, '../../..');
const MODULES = safePath.join(REPO, 'packages/vibe-agent-toolkit/test/modules');
const SOURCES: Readonly<Record<TypeSource, string>> = {
  authoring: safePath.join(REPO, 'packages/vibe-agent-toolkit/src/authoring.ts'),
  'module-types': safePath.join(REPO, 'packages/schema/src/module-types.ts'),
};

/** The types as they are. */
export const TODAY: TypeSources = { authoring: readFileSync(SOURCES.authoring, 'utf8'), 'module-types': readFileSync(SOURCES['module-types'], 'utf8') };

const { options } = ts.parseJsonConfigFileContent(
  ts.readConfigFile(safePath.join(REPO, 'tsconfig.base.json'), (path) => ts.sys.readFile(path)).config,
  ts.sys,
  REPO,
  {
    noEmit: true, composite: false, declaration: false, declarationMap: false, types: [],
    paths: { 'vibe-agent-toolkit/authoring': [SOURCES.authoring], '@vibe-agent-toolkit/schema/module-types': [SOURCES['module-types']] },
  },
);

/** The language's own declarations, parsed once: no copy of the types changes them. */
const parsed = new Map<string, ts.SourceFile | undefined>();

/** What `vibe-agent-toolkit/authoring` exports, and the compiler that lists it. */
function authoringExports(): { readonly checker: ts.TypeChecker; readonly exported: readonly ts.Symbol[] } {
  const program = ts.createProgram([SOURCES.authoring], options);
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(SOURCES.authoring);
  const symbol = file === undefined ? undefined : checker.getSymbolAtLocation(file);
  return { checker, exported: symbol === undefined ? [] : checker.getExportsOfModule(symbol) };
}

/** Every name `vibe-agent-toolkit/authoring` exports, types included, as the compiler lists them. */
export const exportedNames = (): string[] => authoringExports().exported.map(({ name }) => name);

/** The names of the members of a type it exports. */
export function memberNames(type: string): string[] {
  const { checker, exported } = authoringExports();
  return exported.filter(({ name }) => name === type).flatMap((symbol) => checker.getDeclaredTypeOfSymbol(symbol).getProperties().map(({ name }) => name));
}

/** Every name the files `names` of `test/modules` import. One they do not use fails to compile. */
export function importedNames(names: readonly string[]): Set<string> {
  const files = names.map((name) => ts.createSourceFile(name, readFileSync(safePath.join(MODULES, name), 'utf8'), ts.ScriptTarget.ES2024));
  const bindings = files.flatMap(({ statements }) => statements.filter(ts.isImportDeclaration)).map(({ importClause }) => importClause?.namedBindings);
  return new Set(bindings.flatMap((each) => (each !== undefined && ts.isNamedImports(each) ? each.elements.map(({ name }) => name.text) : [])));
}

/** The program of the files `roots`, where `texts` has the text of each file that is not the one on disk. */
export function programOf(roots: readonly string[], texts: ReadonlyMap<string, string>, options: ts.CompilerOptions, resolve?: (host: ts.CompilerHost) => ts.CompilerHost['resolveModuleNameLiterals']): ts.Program {
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (path) => texts.has(toForwardSlash(path)) || fileExists(path);
  host.readFile = (path) => texts.get(toForwardSlash(path)) ?? readFile(path);
  host.getSourceFile = (path, version, ...rest) => {
    if (!path.endsWith('.d.ts')) return getSourceFile(path, version, ...rest);
    if (!parsed.has(path)) parsed.set(path, getSourceFile(path, version, ...rest));
    return parsed.get(path);
  };
  const resolver = resolve?.(host);
  if (resolver !== undefined) host.resolveModuleNameLiterals = resolver;
  return ts.createProgram(roots, options, host);
}

/**
 * What the compiler refuses, as `<file>: <message>`, one for each error.
 *
 * @param types - The copy of the types
 * @param modules - Files of `test/modules`, or the text of a module that stands there under that name
 */
export function refusals(types: TypeSources, modules: Readonly<Record<string, string | null>>): string[] {
  const texts = new Map(Object.entries(SOURCES).map(([source, path]) => [path, types[source as TypeSource]]));
  for (const [name, text] of Object.entries(modules)) if (text !== null) texts.set(safePath.join(MODULES, name), text);
  const program = programOf(Object.keys(modules).map((name) => safePath.join(MODULES, name)), texts, options);
  return ts.getPreEmitDiagnostics(program).map(({ file, messageText }) =>
    `${file === undefined ? 'options' : toForwardSlash(file.fileName).split('/').at(-1) ?? ''}: ${ts.flattenDiagnosticMessageText(messageText, ' ')}`);
}
