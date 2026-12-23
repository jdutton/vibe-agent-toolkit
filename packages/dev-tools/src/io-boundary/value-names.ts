/**
 * What the names in one source file stand for: which imported name an expression is, under any
 * alias, and which string literals an argument can hold. Syntax alone, on {@link Scope}.
 *
 * Followed: a named, renamed or namespace import, `await import()`, a `const`, an object
 * destructuring, a member access. Not followed: a `let`, a property of an object the file builds, a
 * value another file computes.
 */

import ts from 'typescript';

import { loadedSpecifier, nodesOf, sourceOf } from '../typescript-ast.cjs';

import { type Declaration, type Scope, scopeInside } from './lexical-scope.cjs';

// Read off `ts` once: a walk asks these of every node, and the test runner makes each read of `ts` slow.
const {
  isArrowFunction, isAsExpression, isAwaitExpression, isBindingElement, isConditionalExpression,
  isElementAccessExpression, isExpressionWithTypeArguments, isFunctionDeclaration, isFunctionExpression, isIdentifier,
  isImportSpecifier, isInterfaceDeclaration, isNamespaceImport, isNonNullExpression, isObjectBindingPattern,
  isParenthesizedExpression, isPropertyAccessExpression, isSatisfiesExpression, isStringLiteralLike,
  isTypeAliasDeclaration, isTypeNode, isVariableDeclaration, isVariableStatement,
} = ts;

/** What an expression refers to. */
export type Referent =
  /** A name of a VAT module, then the members read off it: `['outside', 'stat']`; `[]` is the module itself. */
  | { readonly is: 'imported'; readonly path: readonly string[] }
  /** A function this file declares. */
  | { readonly is: 'function'; readonly node: ts.SignatureDeclaration };

/** The strings an expression can evaluate to, and whether it can also be something unreadable. */
export interface StringValues {
  readonly texts: readonly string[];
  readonly computed: boolean;
}

/** Called for each node that exists when the file runs, before its children. */
export type Visitor = (node: ts.Node, parent: ts.Node, scope: Scope) => void;

/** A relative module, or a published one of this repository. */
const VAT_MODULE = /^\.|^@vibe-agent-toolkit\//;

const COMPUTED: StringValues = { texts: [], computed: true };

/** `node` without parentheses, `!`, casts and `satisfies`. */
export function unwrapped(node: ts.Expression): ts.Expression {
  return isParenthesizedExpression(node) || isNonNullExpression(node) || isAsExpression(node) || isSatisfiesExpression(node)
    ? unwrapped(node.expression)
    : node;
}

function isErased(node: ts.Node): boolean {
  return (isTypeNode(node) && !isExpressionWithTypeArguments(node)) || isInterfaceDeclaration(node) || isTypeAliasDeclaration(node);
}

/** The function `node` declares: itself, or the one a variable holds. */
export function functionOf(node: ts.Node): ts.SignatureDeclaration | undefined {
  if (isFunctionDeclaration(node)) return node;
  if (!isVariableDeclaration(node) || node.initializer === undefined) return undefined;
  const held = unwrapped(node.initializer);
  return isArrowFunction(held) || isFunctionExpression(held) ? held : undefined;
}

function vatModule(specifier: string | undefined): Referent | undefined {
  return specifier !== undefined && VAT_MODULE.test(specifier) ? { is: 'imported', path: [] } : undefined;
}

function memberOf(base: Referent | undefined, name: string | undefined): Referent | undefined {
  return base?.is === 'imported' && name !== undefined ? { is: 'imported', path: [...base.path, name] } : undefined;
}

function imported(binding: ts.Node, statement: ts.ImportDeclaration): Referent | undefined {
  const module = vatModule(loadedSpecifier(statement));
  if (isNamespaceImport(binding)) return module;
  return memberOf(module, isImportSpecifier(binding) ? (binding.propertyName ?? binding.name).text : 'default');
}

/** One file's names. */
export class ValueNames {
  readonly source: ts.SourceFile;
  /** The variable each top-level element of an object destructuring belongs to. */
  private holders: ReadonlyMap<ts.Node, ts.VariableDeclaration> | undefined;

  constructor(file: string, body: string) {
    this.source = sourceOf(body, file);
  }

  /** Worked out when a name first turns out to be destructured: it takes a walk of its own. */
  private get destructured(): ReadonlyMap<ts.Node, ts.VariableDeclaration> {
    if (this.holders !== undefined) return this.holders;
    const holders = new Map<ts.Node, ts.VariableDeclaration>();
    for (const node of nodesOf(this.source)) {
      if (!isVariableDeclaration(node) || !isObjectBindingPattern(node.name)) continue;
      for (const element of node.name.elements) holders.set(element, node);
    }
    this.holders = holders;
    return holders;
  }

  walk(visit: Visitor): void {
    const inside = (node: ts.Node, outer: Scope | undefined): void => {
      const scope = scopeInside(node, outer);
      ts.forEachChild(node, (child) => {
        if (isErased(child)) return;
        visit(child, node, scope);
        inside(child, scope);
      });
    };
    inside(this.source, undefined);
  }

  /** 1-based line of `node`. */
  lineOf(node: ts.Node): number {
    return this.source.getLineAndCharacterOfPosition(node.getStart(this.source)).line + 1;
  }

  /** What `expression` refers to, or undefined when it is neither a VAT module's name nor a function of this file. */
  referentOf(expression: ts.Expression, scope: Scope, following: ReadonlySet<ts.Node> = new Set()): Referent | undefined {
    const node = unwrapped(expression);
    if (isIdentifier(node)) {
      const declaration = scope.lookup(node.text);
      return declaration === undefined || following.has(declaration.node) ? undefined : this.declared(declaration, new Set([...following, declaration.node]));
    }
    if (isPropertyAccessExpression(node)) return memberOf(this.referentOf(node.expression, scope, following), node.name.text);
    if (isElementAccessExpression(node)) {
      const { argumentExpression: name } = node;
      return memberOf(this.referentOf(node.expression, scope, following), isStringLiteralLike(name) ? name.text : undefined);
    }
    return isAwaitExpression(node) ? vatModule(loadedSpecifier(unwrapped(node.expression))) : undefined;
  }

  private declared({ node, importedBy, isConst, scope }: Declaration, following: ReadonlySet<ts.Node>): Referent | undefined {
    if (importedBy !== undefined) return imported(node, importedBy);
    const local = functionOf(node);
    if (local !== undefined) return { is: 'function', node: local };
    if (isVariableDeclaration(node)) return isConst && node.initializer !== undefined ? this.referentOf(node.initializer, scope, following) : undefined;
    const holder = this.destructured.get(node);
    if (holder?.initializer === undefined || !isBindingElement(node) || node.dotDotDotToken !== undefined) return undefined;
    const name = node.propertyName ?? node.name;
    return memberOf(this.referentOf(holder.initializer, scope, following), isIdentifier(name) || isStringLiteralLike(name) ? name.text : undefined);
  }

  /**
   * The strings `expression` can be. `null` is none, and is read.
   *
   * @param constants - The string each exported VAT constant holds, by its exported name
   */
  stringsOf(expression: ts.Expression | undefined, scope: Scope, constants: ReadonlyMap<string, string>, following: ReadonlySet<ts.Node> = new Set()): StringValues {
    if (expression === undefined) return COMPUTED;
    const node = unwrapped(expression);
    if (isStringLiteralLike(node)) return { texts: [node.text], computed: false };
    if (node.kind === ts.SyntaxKind.NullKeyword) return { texts: [], computed: false };
    if (isConditionalExpression(node)) {
      const [yes, no] = [node.whenTrue, node.whenFalse].map((branch) => this.stringsOf(branch, scope, constants, following)) as [StringValues, StringValues];
      return { texts: [...yes.texts, ...no.texts], computed: yes.computed || no.computed };
    }
    const referent = this.referentOf(node, scope);
    const constant = referent?.is === 'imported' ? constants.get(referent.path.at(-1) ?? '') : undefined;
    if (constant !== undefined) return { texts: [constant], computed: false };
    const declaration = isIdentifier(node) ? scope.lookup(node.text) : undefined;
    if (declaration === undefined || !declaration.isConst || !isVariableDeclaration(declaration.node) || following.has(declaration.node)) return COMPUTED;
    return this.stringsOf(declaration.node.initializer, declaration.scope, constants, new Set([...following, declaration.node]));
  }
}

/** The initializer of the top-level `const name` in `source`, unwrapped. */
export function constantIn(source: ts.SourceFile, name: string): ts.Expression | undefined {
  const declared = topLevelVariables(source).find((variable) => isIdentifier(variable.name) && variable.name.text === name);
  return declared?.initializer === undefined ? undefined : unwrapped(declared.initializer);
}

/** Every variable `source` declares at its top level. */
export function topLevelVariables(source: ts.SourceFile): ts.VariableDeclaration[] {
  return source.statements.flatMap((statement) => (isVariableStatement(statement) ? [...statement.declarationList.declarations] : []));
}
