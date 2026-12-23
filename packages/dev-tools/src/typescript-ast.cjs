/**
 * TypeScript AST helpers for the checks that hold a rule over what a `src` file
 * loads at runtime.
 *
 * CommonJS so `eslint.config.js` can load it with nothing built. Types: `typescript-ast.d.cts`.
 */

'use strict';

const path = require('node:path');

const ts = require('typescript');

/** Each text's AST per script kind, once parsed — see {@link sourceOf}. */
const parsed = new Map();

/** A JavaScript file's extension: parsed as JS, where TypeScript syntax is an error rather than a type. */
const JAVASCRIPT = /\.[cm]?js$/;

/**
 * `body` as a TypeScript AST. Comments are trivia, so a JSDoc example is never an import.
 * `file`'s extension picks the script kind: a `.js`, `.cjs` or `.mjs` body parses as JavaScript.
 */
function parse(body, file) {
  const isJavaScript = JAVASCRIPT.test(file);
  return ts.createSourceFile(isJavaScript ? 'module.js' : 'module.ts', body, ts.ScriptTarget.Latest, false, isJavaScript ? ts.ScriptKind.JS : ts.ScriptKind.TS);
}

/**
 * {@link parse}, kept for the life of the process: for a check that reads a fixed set of files, never for
 * an editor, whose every edit is a new text.
 *
 * Parsed once per text and kind per test file: several structure tests scan
 * every shipping source, and the parse is the bulk of each scan's cost.
 */
function sourceOf(body, file = 'module.ts') {
  const kind = JAVASCRIPT.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  let byBody = parsed.get(kind);
  if (byBody === undefined) {
    byBody = new Map();
    parsed.set(kind, byBody);
  }
  let source = byBody.get(body);
  if (source === undefined) {
    source = parse(body, file);
    byBody.set(body, source);
  }
  return source;
}

/** VAT's vendored copy of TypeScript or its declaration file, as written and as built. */
const VENDORED_TYPESCRIPT = /(?:^|\/)vendor\/typescript(?:\.cjs|\.d\.cts)?$/;

/** Whether `specifier`, written in `file`, names VAT's vendored copy of TypeScript. */
function isVendoredTypeScript(specifier, file) {
  return specifier.startsWith('.') && VENDORED_TYPESCRIPT.test(path.posix.join(file, '..', specifier));
}

/** Whether `specifier`, written in `file`, names TypeScript: the package, a file inside it, or VAT's vendored copy. */
function isTypeScript(specifier, file) {
  return specifier === 'typescript' || specifier.startsWith('typescript/') || isVendoredTypeScript(specifier, file);
}

/** Every node of `source`, depth first. */
function nodesOf(source) {
  const nodes = [];
  const visit = (node) => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return nodes;
}

/** Whether an import clause loads nothing at runtime: `import type`, or `{ type A, type B }`. */
function importIsTypeOnly(clause) {
  if (clause === undefined) return false;
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  const bindings = clause.namedBindings;
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

/** Whether a re-export loads nothing at runtime: `export type`, or `{ type A, type B }`. */
function reexportIsTypeOnly(node) {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  return clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly);
}

/** The specifier a node value-loads, or undefined: a value import, a re-export, or `import('x')` with a literal. */
function loadedSpecifier(node) {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    return importIsTypeOnly(node.importClause) ? undefined : node.moduleSpecifier.text;
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
    return reexportIsTypeOnly(node) ? undefined : node.moduleSpecifier.text;
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const [argument] = node.arguments;
    return argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : undefined;
  }
  return undefined;
}

/**
 * Every specifier `body` loads at runtime, in source order: value imports, value re-exports and
 * literal dynamic imports. A type-only import or re-export is erased and loads nothing.
 * `file`'s extension picks the script kind, as for {@link sourceOf}.
 */
function valueSpecifiers(body, file = 'module.ts') {
  return nodesOf(sourceOf(body, file))
    .map((node) => loadedSpecifier(node))
    .filter((specifier) => specifier !== undefined);
}

/** The package a bare specifier names: `glob/x` is `glob`, `@a/b/x` is `@a/b`. */
function packageNameOf(specifier) {
  const first = specifier.indexOf('/');
  const end = specifier.startsWith('@') && first !== -1 ? specifier.indexOf('/', first + 1) : first;
  return end === -1 ? specifier : specifier.slice(0, end);
}

module.exports = {
  importIsTypeOnly, isTypeScript, isVendoredTypeScript, loadedSpecifier, nodesOf, packageNameOf, parse, sourceOf, valueSpecifiers,
};
