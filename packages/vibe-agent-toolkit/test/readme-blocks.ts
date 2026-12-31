/**
 * The `ts` blocks of every published package's README, as one program reads them.
 *
 * A README is read from the top: a block may use a name that an earlier block of the same README declares, the nearest one.
 * Any other name it uses and does not declare is an error, as it is for a reader who copies it.
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import ts from 'typescript';

import { publishedPackagesInDependencyOrder, type WorkspacePackage } from '../../dev-tools/src/workspace-graph.js';

import { programOf, REPO } from './compile-modules.js';
import { type Fence, fencesOf } from './readme-maps.js';

/** The line above a block that is no program by itself, which says why. */
const NOT_COMPILED = /^<!-- not compiled: (\S.*) -->$/;
const TS_FENCES = new Set(['ts', 'typescript', 'tsx', 'mts']);

/** As a strict project of an adopter's has them. */
const OPTIONS: ts.CompilerOptions = {
  strict: true, noEmit: true, skipLibCheck: true, resolveJsonModule: true, moduleDetection: ts.ModuleDetectionKind.Force,
  target: ts.ScriptTarget.ES2024, lib: ['lib.es2024.d.ts'], module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  types: ['node'], typeRoots: [safePath.join(REPO, 'node_modules/@types')],
};

export interface Block extends Fence {
  /** The README it is in, from the root. */
  readonly readme: string;
  /** The folder of its package. */
  readonly dir: string;
  /** Where the program has it: beside its README. */
  readonly path: string;
  /** Why it is no program, or undefined for one that has to compile. */
  readonly reason: string | undefined;
}

/** The name of the package a specifier leads into. */
const packageOf = (specifier: string): string => (specifier.startsWith('@') ? /^[^/]+\/[^/]+/ : /^[^/]+/).exec(specifier)?.[0] ?? '';
const PACKAGES = new Map(publishedPackagesInDependencyOrder(REPO).map((each) => [each.name, each]));

/** The `ts` blocks of `text`, as the README of a package has them. `name` is what their files are called. */
export function blocksIn(dir: string, text: string, name = 'README'): readonly Block[] {
  return fencesOf(text.replaceAll('\r\n', '\n')).filter(({ language }) => TS_FENCES.has(language)).map((fence) => ({
    ...fence, dir, readme: `packages/${dir}/README.md`, path: safePath.join(REPO, `packages/${dir}/${name}.${String(fence.line)}.ts`), reason: NOT_COMPILED.exec(fence.above)?.[1],
  }));
}

/** The README of every published package that has one, by the package's folder. */
export const READMES: ReadonlyMap<string, string> = new Map([...PACKAGES.values()].flatMap(({ dir }) => {
  const path = safePath.join(REPO, `packages/${dir}/README.md`);
  return existsSync(path) ? [[dir, readFileSync(path, 'utf8')] as const] : [];
}));

const namesIn = (name: ts.BindingName): string[] => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((each) => (ts.isOmittedExpression(each) ? [] : namesIn(each.name))));
function importedBy({ importClause }: ts.ImportDeclaration): string[] {
  const { name, namedBindings } = importClause ?? {};
  const bound = namedBindings === undefined || ts.isNamespaceImport(namedBindings) ? [namedBindings?.name] : namedBindings.elements.map((each) => each.name);
  return [name, ...bound].flatMap((each) => (each === undefined ? [] : [each.text]));
}
function declaredBy(statement: ts.Statement): string[] {
  if (ts.isImportDeclaration(statement)) return importedBy(statement);
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap(({ name }) => namesIn(name));
  const isNamed = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement);
  return isNamed && statement.name !== undefined ? [statement.name.text] : [];
}
const isType = (statement: ts.Statement): statement is ts.InterfaceDeclaration | ts.TypeAliasDeclaration => ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement);

/** What a block declares and uses. */
function read({ path, code }: Block): { readonly declared: Set<string>; readonly toExport: readonly string[]; readonly used: Set<string> } {
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.ES2024);
  const used = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  const isExported = (statement: ts.Statement): boolean => ts.canHaveModifiers(statement) && (ts.getModifiers(statement) ?? []).some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword);
  return {
    declared: new Set(file.statements.flatMap(declaredBy)), used,
    toExport: file.statements.filter((statement) => !isExported(statement)).flatMap(declaredBy),
  };
}

/** The text of each block's file: its own first, so that its lines stay its lines. */
function textsOf(blocks: readonly Block[]): Map<string, string> {
  const texts = new Map<string, string>();
  const homes = new Map<string, string>();
  for (const block of blocks) {
    const { declared, toExport, used } = read(block);
    const from = [...used].filter((name) => !declared.has(name)).flatMap((name) => {
      const home = homes.get(`${block.readme} ${name}`);
      return home === undefined ? [] : [`import { ${name} } from '${home}';`];
    });
    texts.set(block.path, [block.code, ...from, `export { ${toExport.join(', ')} };`].join('\n'));
    if (block.reason === undefined) for (const name of declared) homes.set(`${block.readme} ${name}`, `./${basename(block.path, '.ts')}.js`);
  }
  return texts;
}

/** The file that imports every entry point of a package that has types, for {@link shownWrongly} to look a name up in. */
const entriesPath = (dir: string): string => safePath.join(REPO, `packages/${dir}/README.entries.ts`);
function entriesOf({ name, manifest }: WorkspacePackage): string {
  const entries = Object.entries((manifest['exports'] ?? {}) as Readonly<Record<string, unknown>>);
  return entries.filter(([, target]) => typeof target === 'object' && target !== null && 'types' in target).map(([entry]) => `import '${name}${entry.slice(1)}';`).join('\n');
}

/**
 * What each type that `block` shows says otherwise than the type of that name its package, or the shared contracts, exports.
 * A field the README leaves out is not among it: a README may show a part.
 */
function shownWrongly(program: ts.Program, { path, dir }: Block): { readonly at: number; readonly says: string }[] {
  const checker = program.getTypeChecker();
  const exported = [dir, 'schema'].flatMap((each) => program.getSourceFile(entriesPath(each))?.statements.filter(ts.isImportDeclaration) ?? [])
    .flatMap(({ moduleSpecifier }) => checker.getSymbolAtLocation(moduleSpecifier) ?? []).flatMap((entry) => checker.getExportsOfModule(entry));
  const statements = program.getSourceFile(path)?.statements.filter((statement) => !ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) ?? [];
  return statements.filter(isType).flatMap((statement) => {
    const at = statement.getStart();
    const { name: { text: name }, typeParameters } = statement;
    const found = exported.find((each) => each.name === name);
    // A block of types alone documents the package's; beside code, a type may be the reader's own.
    if (found === undefined) return statements.every(isType) ? [{ at, says: `no entry point exports a type '${name}'` }] : [];
    const isAlias = (found.flags & ts.SymbolFlags.Alias) !== 0;
    const real = checker.getDeclaredTypeOfSymbol(isAlias ? checker.getAliasedSymbol(found) : found);
    const shown = checker.getTypeAtLocation(statement);
    const gone = (shown.isUnion() ? [] : shown.getProperties()).filter((property) => real.getProperty(property.name) === undefined).map((property) => ({ at, says: `'${name}' has no '${property.name}'` }));
    // The parameters of two generic types are two types, so only the names of their members are held.
    const isHeld = gone.length > 0 || typeParameters !== undefined || (checker.isTypeAssignableTo(real, shown) && (!real.isUnion() || checker.isTypeAssignableTo(shown, real)));
    return isHeld ? gone : [{ at, says: `'${name}' is not of the type the package has: ${checker.typeToString(real)}` }];
  });
}

/** What the compiler refuses of `blocks`, by block, each at its README's line. */
export function refusalsOf(blocks: readonly Block[]): ReadonlyMap<Block, readonly string[]> {
  // A package of VAT's is found by its own name, whichever README imports it: the reader installed it.
  const texts = textsOf(blocks);
  const showing = new Set(['schema', ...blocks.filter(({ code }) => /^(?:interface|type) /m.test(code)).map(({ dir }) => dir)]);
  for (const each of PACKAGES.values()) if (showing.has(each.dir)) texts.set(entriesPath(each.dir), entriesOf(each));
  const program = programOf([...texts.keys()], texts, OPTIONS, (host) => (names, containing, _redirected, options) => names.map(({ text }) => {
    const dir = PACKAGES.get(packageOf(text))?.dir;
    return ts.resolveModuleName(text, dir === undefined ? containing : safePath.join(REPO, `packages/${dir}/README.ts`), options, host, undefined, undefined, ts.ModuleKind.ESNext);
  }));
  return new Map(blocks.map((block) => {
    const file = program.getSourceFile(block.path);
    const refused = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
      .map(({ start = 0, messageText }) => ({ at: start, says: ts.flattenDiagnosticMessageText(messageText, ' ') }));
    return [block, [...refused, ...shownWrongly(program, block)].map(({ at, says }) =>
      `${block.readme}:${String(block.line + (file?.getLineAndCharacterOfPosition(at).line ?? 0))}: ${says}`)];
  }));
}
