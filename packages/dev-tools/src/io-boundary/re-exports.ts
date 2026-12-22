/**
 * What one module passes on from others, by its syntax: {@link passedOnBy}. Re-exports, imports it
 * exports again, and a constant that is an import or a member of one (`export const j = safePath.join`).
 * A function that calls an import is the module's own.
 */

import ts from 'typescript';

/** Where a name comes from: a module and its name there, undefined for the whole module. */
export interface Origin {
  readonly specifier: string;
  readonly name: string | undefined;
}

/** Each name a module exports with its origin (undefined for its own), and the modules it re-exports whole. */
export interface PassedOn {
  readonly names: ReadonlyMap<string, Origin | undefined>;
  readonly stars: readonly string[];
}

type Names = Map<string, Origin | undefined>;

function specifierOf({ moduleSpecifier }: ts.ImportDeclaration | ts.ExportDeclaration): string | undefined {
  return moduleSpecifier !== undefined && ts.isStringLiteral(moduleSpecifier) ? moduleSpecifier.text : undefined;
}

/** Whether `node` is its operand's value, or a member of it. */
function leadsOn(node: ts.Expression): node is ts.Expression & { readonly expression: ts.Expression } {
  return (
    ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)
  );
}

/** The identifier a chain of members starts from, or undefined. */
function rootName(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (leadsOn(node)) return rootName(node.expression);
  return ts.isIdentifier(node) ? node.text : undefined;
}

/** Every name a binding declares. */
function boundNames(name: ts.BindingName): string[] {
  return ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((each) => (ts.isOmittedExpression(each) ? [] : boundNames(each.name)));
}

function addImports(names: Names, statement: ts.ImportDeclaration): void {
  const specifier = specifierOf(statement);
  const clause = statement.importClause;
  if (specifier === undefined || clause === undefined) return;
  const whole = { specifier, name: undefined };
  if (clause.name !== undefined) names.set(clause.name.text, whole);
  const bindings = clause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) names.set(bindings.name.text, whole);
  else for (const { propertyName, name } of bindings.elements) names.set(name.text, { specifier, name: (propertyName ?? name).text });
}

/** Each constant that is an import, or a member of one, under its own name. */
function addAliases(names: Names, statement: ts.VariableStatement): void {
  for (const { name, initializer } of statement.declarationList.declarations) {
    const origin = names.get(rootName(initializer) ?? '');
    if (origin !== undefined) for (const each of boundNames(name)) names.set(each, origin);
  }
}

/** Each file's {@link importsOf}, once read. */
const imported = new WeakMap<ts.SourceFile, PassedOn['names']>();

/** @returns Each name `source` imports, types included, with its origin */
export function importsOf(source: ts.SourceFile): PassedOn['names'] {
  const known = imported.get(source);
  if (known !== undefined) return known;
  const names: Names = new Map();
  for (const statement of source.statements) if (ts.isImportDeclaration(statement)) addImports(names, statement);
  imported.set(source, names);
  return names;
}

/** Each local name that leads out of the module. */
function importedNames(source: ts.SourceFile): Names {
  const names: Names = new Map(importsOf(source));
  for (const statement of source.statements) if (ts.isVariableStatement(statement)) addAliases(names, statement);
  return names;
}

/** The names a statement exports by declaring them. */
function declaredExports(statement: ts.Statement): string[] {
  if (!ts.canHaveModifiers(statement) || ts.getModifiers(statement)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) !== true) return [];
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap(({ name }) => boundNames(name));
  return [(statement as { readonly name?: ts.Identifier }).name?.text ?? 'default'];
}

/** The names `export { ... }` or `export * as name` gives, with their origins. */
function clauseExports(statement: ts.ExportDeclaration, clause: ts.NamedExportBindings, local: Names): Names {
  const specifier = specifierOf(statement);
  if (ts.isNamespaceExport(clause)) return new Map([[clause.name.text, specifier === undefined ? undefined : { specifier, name: undefined }]]);
  return new Map(clause.elements.map(({ propertyName, name }) => {
    const there = (propertyName ?? name).text;
    return [name.text, specifier === undefined ? local.get(there) : { specifier, name: there }];
  }));
}

/** @returns What `source` passes on; see the module header */
export function passedOnBy(source: ts.SourceFile): PassedOn {
  const local = importedNames(source);
  const names: Names = new Map();
  const stars: string[] = [];
  for (const statement of source.statements) {
    for (const each of declaredExports(statement)) names.set(each, local.get(each));
    if (ts.isExportAssignment(statement)) names.set('default', local.get(rootName(statement.expression) ?? ''));
    if (!ts.isExportDeclaration(statement)) continue;
    if (statement.exportClause === undefined) stars.push(specifierOf(statement) ?? '');
    else for (const [name, origin] of clauseExports(statement, statement.exportClause, local)) names.set(name, origin);
  }
  return { names, stars };
}
