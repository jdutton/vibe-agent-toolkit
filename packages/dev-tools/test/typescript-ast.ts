/**
 * TypeScript AST helpers for the import-boundary structure tests, which hold a
 * rule over what a `src` file loads at runtime.
 */

import { toForwardSlash } from '@vibe-agent-toolkit/utils';
import ts from 'typescript';

import { packageSources } from './package-sources.js';

/** Packages that ship nothing to a user, so no import boundary holds over them. */
const PRIVATE_PACKAGES = ['packages/dev-tools/', 'packages/lab/'] as const;

/** The shipping packages' sources, and the files among them where `detect` found something. */
interface ShippingImporters {
  /** Every shipping package source file, repo-relative, with its text. */
  readonly files: ReadonlyMap<string, string>;
  /** Each file `detect` reported a non-empty list for, with that list. */
  readonly importers: ReadonlyMap<string, string[]>;
}

/**
 * Run `detect` over every shipping package's source (the private packages
 * excluded) and keep the files it found something in.
 *
 * @param detect - What one file's text (at its repo-relative path) imports that the boundary guards
 * @param sources - The sources to scan; {@link packageSources} unless a boundary needs a wider crawl
 * @returns The shipping sources and their importers
 */
export function shippingImporters(
  detect: (body: string, file: string) => string[],
  sources: ReadonlyMap<string, string> = packageSources(),
): ShippingImporters {
  const files = new Map(
    [...sources].filter(([file]) => !PRIVATE_PACKAGES.some((prefix) => toForwardSlash(file).startsWith(prefix))),
  );
  const importers = new Map(
    [...files].map(([file, body]) => [file, detect(body, file)] as [string, string[]]).filter(([, found]) => found.length > 0),
  );
  return { files, importers };
}

/** Each text's AST per script kind, once parsed — see {@link sourceOf}. */
const parsed = new Map<ts.ScriptKind, Map<string, ts.SourceFile>>();

/** A JavaScript file's extension: parsed as JS, where TypeScript syntax is an error rather than a type. */
const JAVASCRIPT = /\.[cm]?js$/;

/**
 * `body` as a TypeScript AST. Comments are trivia, so a JSDoc example is never an import.
 * `file`'s extension picks the script kind: a `.js`, `.cjs` or `.mjs` body parses as JavaScript.
 *
 * Parsed once per text and kind per test file: several structure tests scan
 * every shipping source, and the parse is the bulk of each scan's cost.
 */
export function sourceOf(body: string, file = 'module.ts'): ts.SourceFile {
  const kind = JAVASCRIPT.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  let byBody = parsed.get(kind);
  if (byBody === undefined) {
    byBody = new Map();
    parsed.set(kind, byBody);
  }
  let source = byBody.get(body);
  if (source === undefined) {
    source = ts.createSourceFile(kind === ts.ScriptKind.JS ? 'module.js' : 'module.ts', body, ts.ScriptTarget.Latest, false, kind);
    byBody.set(body, source);
  }
  return source;
}

/** Every node of `source`, depth first. */
export function nodesOf(source: ts.SourceFile): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return nodes;
}

/** Whether an import clause loads nothing at runtime: `import type`, or `{ type A, type B }`. */
export function importIsTypeOnly(clause: ts.ImportClause | undefined): boolean {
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
function reexportIsTypeOnly(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  return clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly);
}

/** The specifier a node value-loads, or undefined: a value import, a re-export, or `import('x')` with a literal. */
export function loadedSpecifier(node: ts.Node): string | undefined {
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
export function valueSpecifiers(body: string, file = 'module.ts'): string[] {
  return nodesOf(sourceOf(body, file))
    .map((node) => loadedSpecifier(node))
    .filter((specifier): specifier is string => specifier !== undefined);
}
