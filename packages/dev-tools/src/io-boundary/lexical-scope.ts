/**
 * Which declaration a name in a source file refers to, so a local called `process` or `fetch` is
 * never read as the global, and the global is still seen everywhere the local is not in scope.
 *
 * Built from the AST alone: no program and no checker, so a scan of every source stays one parse.
 * Value names only. An ambient `declare` declares the global, so it makes no local.
 */

import ts from 'typescript';

/** One name's declaration. */
export interface Declaration {
  /** The node that declares it: an import binding, a variable declaration, a function. */
  readonly node: ts.Node;
  /** The import statement an import binding belongs to. */
  readonly importedBy: ts.ImportDeclaration | undefined;
  /** Whether it is a `const`, which holds one value for its whole life. */
  readonly isConst: boolean;
  /** The scope the declaration is in. */
  readonly scope: Scope;
}

/** The names one scope declares, inside the scopes around it. */
export class Scope {
  private readonly names = new Map<string, Declaration>();

  constructor(private readonly outer: Scope | undefined) {}

  /** The declaration `name` refers to here, or undefined when no scope declares it: a global. */
  lookup(name: string): Declaration | undefined {
    return this.names.get(name) ?? this.outer?.lookup(name);
  }

  /** Declare every identifier `name` binds, patterns included. */
  declare(name: ts.BindingName | undefined, node: ts.Node, extra: { isConst?: boolean; importedBy?: ts.ImportDeclaration } = {}): void {
    if (name === undefined) return;
    if (ts.isIdentifier(name)) {
      this.names.set(name.text, { node, importedBy: extra.importedBy, isConst: extra.isConst ?? false, scope: this });
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) this.declare(element.name, element);
    }
  }
}

/** Whether a statement carries `declare`: it is erased, and names something that exists elsewhere. */
export function isAmbient(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword);
}

/** Whether `node` keeps the `var`s inside it: a function, a static block, a namespace body. */
function holdsVars(node: ts.Node): boolean {
  return ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node) || ts.isModuleBlock(node);
}

function declareList(scope: Scope, list: ts.VariableDeclarationList): void {
  const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
  for (const declaration of list.declarations) scope.declare(declaration.name, declaration, { isConst });
}

/** Declare every `var` under `node` in `scope`, wherever it is nested, short of another function. */
function declareVars(scope: Scope, node: ts.Node): void {
  ts.forEachChild(node, (child) => {
    if (holdsVars(child) || isAmbient(child)) return;
    if (ts.isVariableDeclarationList(child) && (child.flags & ts.NodeFlags.BlockScoped) === 0) declareList(scope, child);
    declareVars(scope, child);
  });
}

function declareImport(scope: Scope, statement: ts.ImportDeclaration): void {
  const clause = statement.importClause;
  if (clause === undefined) return;
  const extra = { importedBy: statement };
  scope.declare(clause.name, clause, extra);
  const bindings = clause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) scope.declare(bindings.name, bindings, extra);
  else for (const element of bindings.elements) scope.declare(element.name, element, extra);
}

/** Declare what the statements of one block declare. */
function declareStatements(scope: Scope, statements: readonly ts.Statement[]): void {
  for (const statement of statements) {
    if (isAmbient(statement)) continue;
    if (ts.isImportDeclaration(statement)) declareImport(scope, statement);
    else if (ts.isVariableStatement(statement)) declareList(scope, statement.declarationList);
    else if (ts.isImportEqualsDeclaration(statement) || ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      scope.declare(statement.name, statement);
    } else if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name)) scope.declare(statement.name, statement);
  }
}

/** Declare what `node` itself brings into scope for its children, statements apart. */
function declareOwn(scope: Scope, node: ts.Node): void {
  if (ts.isFunctionLike(node)) {
    if (ts.isFunctionExpression(node)) scope.declare(node.name, node);
    for (const parameter of node.parameters) scope.declare(parameter.name as ts.BindingName, parameter);
  } else if (ts.isClassExpression(node)) scope.declare(node.name, node);
  else if (ts.isCatchClause(node)) scope.declare(node.variableDeclaration?.name, node);
  else if ((ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) && node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer)) {
    declareList(scope, node.initializer);
  }
}

/** The statements `node` holds directly, when it is a block of them. */
function statementsOf(node: ts.Node): readonly ts.Statement[] {
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) return node.statements;
  return ts.isCaseBlock(node) ? node.clauses.flatMap((clause) => [...clause.statements]) : [];
}

/** Whether `node` opens a scope of its own. */
function opensScope(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) || ts.isBlock(node) || ts.isCaseBlock(node) || holdsVars(node) || ts.isClassExpression(node) ||
    ts.isCatchClause(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
  );
}

/** The scope `node`'s children are in: a new one inside `outer` when `node` opens one, else `outer`. */
export function scopeInside(node: ts.Node, outer: Scope | undefined): Scope {
  if (outer !== undefined && !opensScope(node)) return outer;
  const scope = new Scope(outer);
  if (ts.isSourceFile(node) || holdsVars(node)) declareVars(scope, node);
  declareOwn(scope, node);
  declareStatements(scope, statementsOf(node));
  return scope;
}
