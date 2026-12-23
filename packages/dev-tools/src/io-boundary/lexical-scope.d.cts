import type ts = require('typescript');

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

export declare class Scope {
  constructor(outer: Scope | undefined);
  lookup(name: string): Declaration | undefined;
  declare(name: ts.BindingName | undefined, node: ts.Node, extra?: { isConst?: boolean; importedBy?: ts.ImportDeclaration }): void;
}

export declare function isAmbient(node: ts.Node): boolean;
export declare function scopeInside(node: ts.Node, outer: Scope | undefined): Scope;
