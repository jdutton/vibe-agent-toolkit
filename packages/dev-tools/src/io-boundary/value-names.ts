/**
 * What the names in one source file stand for: which imported name an expression is, under any
 * alias, and which string literals an argument can hold. Syntax alone, on {@link Scope}.
 *
 * Followed: a named, renamed or namespace import, `await import()`, a `const`, an object
 * destructuring, a member access. Not followed: a `let`, a property of an object the file builds, a
 * value another file computes.
 */

import ts from 'typescript';

import { loadedSpecifier, sourceOf } from '../typescript-ast.js';

import { type Declaration, type Scope, scopeInside } from './lexical-scope.js';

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
  return ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    ? unwrapped(node.expression)
    : node;
}

function isErased(node: ts.Node): boolean {
  return (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
}

/** The function `node` declares: itself, or the one a variable holds. */
export function functionOf(node: ts.Node): ts.SignatureDeclaration | undefined {
  if (ts.isFunctionDeclaration(node)) return node;
  if (!ts.isVariableDeclaration(node) || node.initializer === undefined) return undefined;
  const held = unwrapped(node.initializer);
  return ts.isArrowFunction(held) || ts.isFunctionExpression(held) ? held : undefined;
}

function vatModule(specifier: string | undefined): Referent | undefined {
  return specifier !== undefined && VAT_MODULE.test(specifier) ? { is: 'imported', path: [] } : undefined;
}

function memberOf(base: Referent | undefined, name: string | undefined): Referent | undefined {
  return base?.is === 'imported' && name !== undefined ? { is: 'imported', path: [...base.path, name] } : undefined;
}

function imported(binding: ts.Node, statement: ts.ImportDeclaration): Referent | undefined {
  const module = vatModule(loadedSpecifier(statement));
  if (ts.isNamespaceImport(binding)) return module;
  return memberOf(module, ts.isImportSpecifier(binding) ? (binding.propertyName ?? binding.name).text : 'default');
}

/** One file's names. */
export class ValueNames {
  readonly source: ts.SourceFile;
  /** The variable each top-level element of an object destructuring belongs to. */
  private readonly destructured = new Map<ts.Node, ts.VariableDeclaration>();

  constructor(file: string, body: string) {
    this.source = sourceOf(body, file);
    this.walk((node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isObjectBindingPattern(node.name)) return;
      for (const element of node.name.elements) this.destructured.set(element, node);
    });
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
    if (ts.isIdentifier(node)) {
      const declaration = scope.lookup(node.text);
      return declaration === undefined || following.has(declaration.node) ? undefined : this.declared(declaration, new Set([...following, declaration.node]));
    }
    if (ts.isPropertyAccessExpression(node)) return memberOf(this.referentOf(node.expression, scope, following), node.name.text);
    if (ts.isElementAccessExpression(node)) {
      const { argumentExpression: name } = node;
      return memberOf(this.referentOf(node.expression, scope, following), ts.isStringLiteralLike(name) ? name.text : undefined);
    }
    return ts.isAwaitExpression(node) ? vatModule(loadedSpecifier(unwrapped(node.expression))) : undefined;
  }

  private declared({ node, importedBy, isConst, scope }: Declaration, following: ReadonlySet<ts.Node>): Referent | undefined {
    if (importedBy !== undefined) return imported(node, importedBy);
    const local = functionOf(node);
    if (local !== undefined) return { is: 'function', node: local };
    if (ts.isVariableDeclaration(node)) return isConst && node.initializer !== undefined ? this.referentOf(node.initializer, scope, following) : undefined;
    const holder = this.destructured.get(node);
    if (holder?.initializer === undefined || !ts.isBindingElement(node) || node.dotDotDotToken !== undefined) return undefined;
    const name = node.propertyName ?? node.name;
    return memberOf(this.referentOf(holder.initializer, scope, following), ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined);
  }

  /**
   * The strings `expression` can be.
   *
   * @param constants - The string each exported VAT constant holds, by its exported name
   */
  stringsOf(expression: ts.Expression | undefined, scope: Scope, constants: ReadonlyMap<string, string>, following: ReadonlySet<ts.Node> = new Set()): StringValues {
    if (expression === undefined) return COMPUTED;
    const node = unwrapped(expression);
    if (ts.isStringLiteralLike(node)) return { texts: [node.text], computed: false };
    if (ts.isConditionalExpression(node)) {
      const [yes, no] = [node.whenTrue, node.whenFalse].map((branch) => this.stringsOf(branch, scope, constants, following)) as [StringValues, StringValues];
      return { texts: [...yes.texts, ...no.texts], computed: yes.computed || no.computed };
    }
    const referent = this.referentOf(node, scope);
    const constant = referent?.is === 'imported' ? constants.get(referent.path.at(-1) ?? '') : undefined;
    if (constant !== undefined) return { texts: [constant], computed: false };
    const declaration = ts.isIdentifier(node) ? scope.lookup(node.text) : undefined;
    if (declaration === undefined || !declaration.isConst || !ts.isVariableDeclaration(declaration.node) || following.has(declaration.node)) return COMPUTED;
    return this.stringsOf(declaration.node.initializer, declaration.scope, constants, new Set([...following, declaration.node]));
  }
}

/** The initializer of the top-level `const name` in `source`, unwrapped. */
export function constantIn(source: ts.SourceFile, name: string): ts.Expression | undefined {
  const declared = topLevelVariables(source).find((variable) => ts.isIdentifier(variable.name) && variable.name.text === name);
  return declared?.initializer === undefined ? undefined : unwrapped(declared.initializer);
}

/** Every variable `source` declares at its top level. */
export function topLevelVariables(source: ts.SourceFile): ts.VariableDeclaration[] {
  return source.statements.flatMap((statement) => (ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []));
}
