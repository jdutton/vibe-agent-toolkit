/**
 * Every use of the I/O set in the code VAT ships, read off the syntax: {@link scanSources}.
 *
 * One {@link Use} per file, kind and member, whatever the number of calls:
 * - `builtin`: `node:fs#readFileSync` for a named import or re-export, `node:fs#*` for the whole
 *   module (namespace, default, `require()`, `import()`, `process.getBuiltinModule()`);
 * - `package`: the package name, or `typescript#sys` for a package judged by member;
 * - `global`: `fetch`, alone or as a member of `globalThis`;
 * - `process`: the member. `env:NAME` is a read, `env=:NAME` a write or a delete, `env` a computed
 *   name or the whole object;
 * - `value`: `process` or `globalThis` passed, assigned, defaulted, cast or read by a computed
 *   member, so holding it is the use. A member of `globalThis` used in place, even through a cast,
 *   is judged by its name; one named by a `const` made with `Symbol.for('...')` is no use;
 * - `load`: a module that cannot be named (`import()`, `require()`, `process.getBuiltinModule()`
 *   with a computed argument, or `require` handed on), `import.meta.resolve()` or
 *   `require.resolve()`, which search the disk, and `utils`' test support, which does raw I/O.
 *
 * A module judged by member (`node:os`, `node:module`, `node:process`, `typescript`) is followed
 * through its import, its `require`, a `const` and a destructuring to the members used; handed on
 * whole, it is `#*`. A `require` made by `createRequire` is followed the same way; its own
 * `.resolve()` is covered by the file's `node:module#createRequire`. A local that shares a global's
 * name is not the global.
 *
 * Types are erased and are never uses, with one exception: the type of the whole TypeScript module.
 * VAT's code holds the vendored copy (`resources/src/vendor/typescript.cjs`) as `VendoredTypeScript`,
 * which omits TypeScript's I/O members, so the compiler refuses `sys` off it in any shape of code.
 * `typeof ts` is how a cast gives them back, so naming it is `typescript#*`, and `typeof ts.sys` is
 * `typescript#sys`, everywhere but in the module that defines the narrowed type. TypeScript is the
 * `typescript` package, any file inside it, or the vendored copy and its declaration file. The type
 * is read off the file's own import declarations, so these are `typescript#*` themselves: a re-export of
 * the vendored module, of any name imported from it, or of the package's own type; and any
 * `import x = require()` of TypeScript, whatever it is for. An import declaration that takes it for its
 * node types (`ts.Node`) is no use.
 *
 * What the scan does NOT see, by construction:
 * - code held in a string: `eval`, `new Function`, `node:vm`;
 * - a global reached without naming it: `this` in a sloppy function, the `constructor` of a
 *   function, a CommonJS `module.constructor`;
 * - what an object does with a value it is handed. The hand-over is the use: `ts.sys` passed to a
 *   function is reported where it is named, and `process` as a `value`;
 * - I/O inside a package listed as pure in `io-set.ts`, or through a method of an object an
 *   approved module returned;
 * - the vendored TypeScript widened without naming its type: a cast to `any`, to a record, or to a
 *   type written by hand that declares `sys`, and a member read by reflection. ESLint refuses an
 *   explicit `any` in `src`; nothing refuses the others;
 * - what is read off the vendored TypeScript in the file that imports it. Only its loader,
 *   `resources/src/vendored-typescript.ts`, may (`parser-import-boundary.test.ts`), and that file may
 *   also name the whole type and export it;
 * - TypeScript by a specifier it does not know: the vendored declarations as
 *   `../vendor/typescript.d.cjs`, or a relative path into `node_modules/typescript`;
 * - the whole module inside another of TypeScript's own types, such as
 *   `Parameters<ts.server.PluginModuleFactory>[0]['typescript']`;
 * - a relative import of any other file outside the scope ({@link inScope});
 * - I/O through a global that `io-set.ts` does not list.
 */

import { globSync, readFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import ts from 'typescript';

import { PROJECT_ROOT } from '../common.js';
import { shippingCodeSources } from '../package-sources.js';
import { isTypeScript, isVendoredTypeScript, loadedSpecifier, sourceOf } from '../typescript-ast.js';
import type { WorkspacePackage } from '../workspace-graph.js';

import { classifyModule, IO_SET, memberDoesIo, type MemberRule, TEST_SUPPORT_LOAD } from './io-set.js';
import { type Declaration, isAmbient, type Scope, scopeInside } from './lexical-scope.js';

// Read off `ts` once: a walk asks these of every node, and the test runner makes each read of `ts` slow.
const {
  isAsExpression, isAwaitExpression, isBinaryExpression, isBindingElement, isCallExpression, isComputedPropertyName,
  isDeleteExpression, isElementAccessExpression, isExportAssignment, isExportDeclaration, isExpressionWithTypeArguments,
  isExternalModuleReference, isHeritageClause, isIdentifier, isImportDeclaration, isImportEqualsDeclaration,
  isImportSpecifier, isImportTypeNode, isInterfaceDeclaration, isLiteralTypeNode, isMetaProperty, isNamedExports, isNamedImports, isNonNullExpression,
  isObjectBindingPattern, isParameter, isParenthesizedExpression, isPostfixUnaryExpression, isPrefixUnaryExpression,
  isPropertyAccessExpression, isQualifiedName, isSatisfiesExpression, isShorthandPropertyAssignment, isStringLiteralLike,
  isTypeAssertionExpression,
  isTypeAliasDeclaration, isTypeNode, isTypeOfExpression, isTypeParameterDeclaration, isTypeQueryNode, isVariableDeclaration,
} = ts;

/** How a use reaches I/O; see the module header. */
export type UseKind = 'builtin' | 'package' | 'global' | 'process' | 'value' | 'load';

/** One use of the I/O set. `file`, `kind` and `member` identify it; `line` is where it first appears. */
export interface Use {
  /** Repo-relative, forward slashes. */
  readonly file: string;
  readonly kind: UseKind;
  readonly member: string;
  /** 1-based, for a message. Never part of the identity. */
  readonly line: number;
}

/** What a set of sources uses and loads. */
export interface Scan {
  /** One per file, kind and member, sorted by them. */
  readonly uses: readonly Use[];
  /** Every non-relative specifier loaded at run time, with the first file that loads it. */
  readonly specifiers: ReadonlyMap<string, string>;
}

/** What the scope needs to know of a workspace package. */
export type ScopePackage = Pick<WorkspacePackage, 'dir' | 'isPrivate' | 'manifest'>;

/** The one place in the io module, per area, that may call Node, and the one that reads the environment. */
const APPROVED = /^packages\/utils\/src\/io\/(?:[^/]+\/primitives|env)\.ts$/;

/** `utils`' shipped test support: out of scope, because loading it from a scanned file is a use. */
const TEST_SUPPORT = /^packages\/utils\/(?:src|dist)\/(?:testing\/|testing\.[jt]s$|test-helpers\.[jt]s$)/;
const TEST_SUPPORT_ENTRY = '@vibe-agent-toolkit/utils/testing';

/** The module that defines `VendoredTypeScript`, so the one that names the type it narrows. */
const NARROWS_TYPESCRIPT = 'packages/resources/src/vendored-typescript.ts';

const SOURCE_FILE = /^packages\/([^/]+)\/src\/.*\.[cm]?[jt]s$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const BUILD_OUTPUT = /^packages\/[^/]+\/dist\//;

/** @returns Repo-relative path of each `bin` a published package ships as written, not as build output */
export function publishedBins(packages: readonly ScopePackage[]): string[] {
  return packages.filter((each) => !each.isPrivate).flatMap(({ dir, manifest }) => {
    const bin = manifest['bin'] ?? {};
    const targets = typeof bin === 'string' ? [bin] : Object.values(bin as Record<string, string>);
    return targets.map((target) => safePath.join('packages', dir, target)).filter((file) => !BUILD_OUTPUT.test(file));
  });
}

/** Whether the scan covers `file`: a source or a hand-written bin of a published package. */
export function inScope(file: string, packages: readonly ScopePackage[]): boolean {
  if (publishedBins(packages).includes(file)) return true;
  const dir = SOURCE_FILE.exec(file)?.[1];
  if (dir === undefined || DECLARATION_FILE.test(file) || TEST_SUPPORT.test(file)) return false;
  return packages.some((each) => each.dir === dir && !each.isPrivate);
}

/** Why `files` cannot all be scanned: the JSX sources of published packages among them, or undefined when there is none. */
export function jsxRefusal(files: readonly string[], packages: readonly ScopePackage[]): string | undefined {
  const unread = files.filter((file) => /\.[jt]sx$/.test(file) && inScope(file.slice(0, -1), packages));
  if (unread.length === 0) return undefined;
  return `io-boundary: the scan does not read JSX, so these would ship unchecked: ${unread.join(', ')}; teach scan.ts and typescript-ast.ts to read them`;
}

/**
 * The real tree's sources in scope, bins included.
 *
 * @returns Repo-relative path to text
 * @throws {Error} When a published package has a JSX source ({@link jsxRefusal})
 */
export function readScanSources(packages: readonly ScopePackage[]): ReadonlyMap<string, string> {
  const refusal = jsxRefusal(globSync('packages/*/src/**/*.{tsx,jsx}', { cwd: PROJECT_ROOT }).map((file) => toForwardSlash(file)), packages);
  if (refusal !== undefined) throw new Error(refusal);
  const sources = new Map([...shippingCodeSources()].filter(([file]) => inScope(file, packages)));
  for (const bin of publishedBins(packages)) sources.set(bin, readFileSync(safePath.join(PROJECT_ROOT, bin), 'utf8'));
  return sources;
}

/** What an expression evaluates to, when that is something the scan follows. */
type Origin =
  | { readonly is: 'process' | 'env' | 'globalThis' | 'importMeta' | 'require' | 'createdRequire' | 'createRequire' | 'getBuiltinModule' | 'commonJsModule' }
  | { readonly is: 'module'; readonly kind: 'builtin' | 'package'; readonly label: string; readonly rule: MemberRule };

/** A use without its place. */
type Found = readonly [kind: UseKind, member: string];

/** What reading one member of an {@link Origin} is: a use, something else to follow, or neither. */
interface Member {
  readonly found?: Found;
  readonly origin?: Origin;
}

/**
 * What the code around an expression does with it. `whole` lets it out of sight; `followed` means
 * the caller already accounted for it; `typeof` only asks whether it exists.
 */
type Consumer = 'whole' | 'followed' | 'typeof' | 'write' | 'update';

const PROCESS: Origin = { is: 'process' };
const GLOBAL_THIS: Origin = { is: 'globalThis' };
const REQUIRE: Origin = { is: 'require' };
const CREATE_REQUIRE: Origin = { is: 'createRequire' };
const CREATED_REQUIRE: Origin = { is: 'createdRequire' };
const GET_BUILTIN_MODULE: Origin = { is: 'getBuiltinModule' };
const LOADED_BY_REQUIRE = ['load', 'require()'] as const satisfies Found;
const RESOLVED_BY_META: Found = ['load', 'import.meta.resolve()'];

/** What an undeclared name refers to. */
const AMBIENT: ReadonlyMap<string, Origin> = new Map<string, Origin>([
  ['process', PROCESS],
  ['globalThis', GLOBAL_THIS],
  ['global', GLOBAL_THIS],
  ['require', REQUIRE],
  ['module', { is: 'commonJsModule' }],
]);

/** The module `specifier` names, when it is judged by member; a wholly pure or I/O module is not followed. */
function moduleOrigin(specifier: string): Origin | undefined {
  if (specifier.startsWith('.')) return undefined;
  const { table, name, rule } = classifyModule(specifier);
  if (rule === undefined || typeof rule === 'string') return undefined;
  if (table === 'packages') return { is: 'module', kind: 'package', label: name, rule };
  return name === 'process' ? PROCESS : { is: 'module', kind: 'builtin', label: `node:${name}`, rule };
}

function processMember(name: string): Member {
  if (name === 'env') return { origin: { is: 'env' } };
  const { rule } = classifyModule('node:process');
  if (!memberDoesIo(rule as MemberRule, name)) return {};
  const found: Found = ['process', name];
  return name === 'getBuiltinModule' ? { found, origin: GET_BUILTIN_MODULE } : { found };
}

function globalMember(name: string): Member {
  const origin = name === 'process' || name === 'global' || name === 'globalThis' ? AMBIENT.get(name) : undefined;
  if (origin !== undefined) return { origin };
  return IO_SET.globals.includes(name) ? { found: ['global', name] } : {};
}

function moduleMember(origin: Extract<Origin, { is: 'module' }>, name: string): Member {
  if (name === 'default') return { origin };
  if (!memberDoesIo(origin.rule, name)) return {};
  const found: Found = [origin.kind, `${origin.label}#${name}`];
  return origin.label === 'node:module' && name === 'createRequire' ? { found, origin: CREATE_REQUIRE } : { found };
}

/** Member `name` of `origin`. A module's `default` is the module again. */
function memberOf(origin: Origin, name: string): Member {
  switch (origin.is) {
    case 'process':
      return name === 'default' ? { origin } : processMember(name);
    case 'env':
      return { found: ['process', `env:${name}`] };
    case 'globalThis':
      return globalMember(name);
    case 'importMeta':
      return name === 'resolve' ? { found: RESOLVED_BY_META } : {};
    case 'require':
      return { found: name === 'resolve' ? ['load', 'require.resolve()'] : LOADED_BY_REQUIRE };
    case 'createdRequire':
      return name === 'resolve' ? {} : { found: LOADED_BY_REQUIRE };
    case 'commonJsModule':
      return name === 'require' ? { origin: REQUIRE } : {};
    case 'module':
      return moduleMember(origin, name);
    case 'createRequire':
    case 'getBuiltinModule':
      return {};
  }
}

/** The use that letting `origin` out of sight is, if it is one. */
function wholeOf(origin: Origin): Found | undefined {
  switch (origin.is) {
    case 'process':
    case 'globalThis':
      return ['value', origin.is];
    case 'env':
      return ['process', 'env'];
    case 'importMeta':
      return RESOLVED_BY_META;
    case 'require':
    case 'createdRequire':
      return LOADED_BY_REQUIRE;
    case 'module':
      return [origin.kind, `${origin.label}#*`];
    // Reading either is already a use, and a CommonJS `module` handed on is `module.exports` in practice.
    case 'createRequire':
    case 'getBuiltinModule':
    case 'commonJsModule':
      return undefined;
  }
}

/** The module an `import('x')` type names. */
function literalOf({ argument }: ts.ImportTypeNode): string | undefined {
  return isLiteralTypeNode(argument) && isStringLiteralLike(argument.literal) ? argument.literal.text : undefined;
}

/** The names of `a.b.c`, outermost first. */
function namesOf(name: ts.EntityName | undefined): string[] {
  if (name === undefined) return [];
  return isIdentifier(name) ? [name.text] : [...namesOf(name.left), name.right.text];
}

/** What an import binds a name to: `members` of the module `specifier` names, the whole of it when there is none. */
interface Imported {
  readonly specifier: string;
  readonly members: readonly string[];
}

/** What `name` is imported as, when an import binds it. */
function importOf(name: string, scope: Scope): Imported | undefined {
  const declaration = scope.lookup(name);
  const specifier = declaration?.importedBy?.moduleSpecifier;
  if (declaration === undefined || specifier === undefined || !isStringLiteralLike(specifier)) return undefined;
  const { node: binding } = declaration;
  return { specifier: specifier.text, members: isImportSpecifier(binding) ? [(binding.propertyName ?? binding.name).text] : [] };
}

type Access = ts.PropertyAccessExpression | ts.ElementAccessExpression;

function isAccess(node: ts.Node): node is Access {
  return isPropertyAccessExpression(node) || isElementAccessExpression(node);
}

/** The member an access or a destructured property names, or undefined when it is computed. */
function staticName(name: ts.Node): string | undefined {
  if (isComputedPropertyName(name)) return staticName(name.expression);
  return isIdentifier(name) || isStringLiteralLike(name) ? name.text : undefined;
}

function accessedName(node: Access): string | undefined {
  if (isPropertyAccessExpression(node)) return node.name.text;
  return isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
}

/** `node` without parentheses and `!`. A cast stays: it hides the members read through it. */
function bare(node: ts.Expression): ts.Expression {
  return isParenthesizedExpression(node) || isNonNullExpression(node) ? bare(node.expression) : node;
}

type Cast = ts.AsExpression | ts.SatisfiesExpression | ts.TypeAssertion;

function isCast(node: ts.Node): node is Cast {
  return isAsExpression(node) || isSatisfiesExpression(node) || isTypeAssertionExpression(node);
}

function uncast(expression: ts.Expression): ts.Expression {
  const node = bare(expression);
  return isCast(node) ? uncast(node.expression) : node;
}

/** Whether `node` is erased when the file runs. */
function isErased(node: ts.Node): boolean {
  if (isTypeNode(node)) return !isExpressionWithTypeArguments(node);
  return (
    isInterfaceDeclaration(node) || isTypeAliasDeclaration(node) || isTypeParameterDeclaration(node) || isAmbient(node) ||
    (isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword)
  );
}

/** Whether `child` only names something in `node`: a member, a declaration, a label. `{ process }` reads it too. */
function onlyNames(node: ts.Node, child: ts.Node): boolean {
  if (!isIdentifier(child) || isShorthandPropertyAssignment(node)) return false;
  const named = node as { name?: ts.Node; propertyName?: ts.Node; label?: ts.Node };
  return named.name === child || named.propertyName === child || named.label === child;
}

/** `import.meta`, against `import.defer`, which is a way to call `import()`. */
function isImportMeta(node: ts.Node): boolean {
  return isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'meta';
}

function isAssignment(operator: ts.SyntaxKind): boolean {
  return operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
}

/** The names an import or re-export takes; `*` is the whole module. */
function takenNames(elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): string[] {
  if (elements.length === 0) return ['*'];
  const names = elements.filter((element) => !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text);
  return names.map((name) => (name === 'default' ? '*' : name));
}

function importedNames(clause: ts.ImportClause | undefined): string[] {
  const bindings = clause?.namedBindings;
  const named = bindings !== undefined && isNamedImports(bindings) ? takenNames(bindings.elements) : ['*'];
  return clause?.name === undefined || bindings === undefined ? named : ['*', ...named];
}

/** How a call loads a module, and which: no specifier when it is computed. */
interface Load {
  readonly by: 'import()' | 'require()' | 'process.getBuiltinModule()';
  readonly specifier: string | undefined;
}

/** The walk of one file. */
class FileScan {
  private readonly found = new Map<string, Use>();
  /** What each declaration holds, once worked out; `undefined` while it is, so a cycle ends. */
  private readonly held = new Map<ts.Node, Origin | undefined>();
  /** What each access, call and `await` is: asked again by every link of a chain around it. */
  private readonly origins = new Map<ts.Node, Origin | undefined>();
  private readonly source: ts.SourceFile;

  constructor(
    private readonly file: string,
    body: string,
    private readonly specifiers: Map<string, string>,
  ) {
    this.source = sourceOf(body, file);
  }

  uses(): Use[] {
    this.children(this.source, scopeInside(this.source, undefined));
    return [...this.found.values()];
  }

  private report(found: Found | undefined, node: ts.Node): void {
    if (found === undefined) return;
    const [kind, member] = found;
    const key = `${kind} ${member}`;
    const line = this.source.getLineAndCharacterOfPosition(node.getStart(this.source)).line + 1;
    if (line < (this.found.get(key)?.line ?? Infinity)) this.found.set(key, { file: this.file, kind, member, line });
  }

  /** Report `origin` when `consumer` lets it out of sight. */
  private release(origin: Origin | undefined, consumer: Consumer, node: ts.Node): void {
    if (origin !== undefined && consumer !== 'followed' && consumer !== 'typeof') this.report(wholeOf(origin), node);
  }

  // What an expression is.

  private originOf(expression: ts.Expression, scope: Scope): Origin | undefined {
    const node = bare(expression);
    if (isIdentifier(node)) {
      const declaration = scope.lookup(node.text);
      return declaration === undefined ? AMBIENT.get(node.text) : this.heldBy(declaration);
    }
    if (isImportMeta(node)) return { is: 'importMeta' };
    if (!this.origins.has(node)) this.origins.set(node, this.resultOf(node, scope));
    return this.origins.get(node);
  }

  private resultOf(node: ts.Expression, scope: Scope): Origin | undefined {
    if (isAccess(node)) {
      const [base, name] = [this.baseOf(node, scope), accessedName(node)];
      return base === undefined || name === undefined ? undefined : memberOf(base, name).origin;
    }
    if (isAwaitExpression(node)) return this.awaited(node, scope);
    return isCallExpression(node) ? this.returned(node, scope) : undefined;
  }

  /** What `node` reads a member of. A cast hides what it is around, except `globalThis`. */
  private baseOf(node: Access, scope: Scope): Origin | undefined {
    const origin = this.originOf(node.expression, scope);
    if (origin !== undefined || !isCast(bare(node.expression))) return origin;
    return this.originOf(uncast(node.expression), scope) === GLOBAL_THIS ? GLOBAL_THIS : undefined;
  }

  /** Whether `node` is a `const` made with `Symbol.for('...')`. */
  private isOwnSymbol(node: ts.Expression, scope: Scope): boolean {
    const declaration = isIdentifier(node) ? scope.lookup(node.text) : undefined;
    if (declaration?.isConst !== true || !isVariableDeclaration(declaration.node)) return false;
    const { initializer } = declaration.node;
    if (initializer === undefined || !isCallExpression(initializer) || !isPropertyAccessExpression(initializer.expression)) return false;
    const { expression: owner, name } = initializer.expression;
    const [key] = initializer.arguments;
    return isIdentifier(owner) && owner.text === 'Symbol' && declaration.scope.lookup('Symbol') === undefined
      && name.text === 'for' && key !== undefined && isStringLiteralLike(key);
  }

  /** What `await import('x')` gives. */
  private awaited(node: ts.AwaitExpression, scope: Scope): Origin | undefined {
    const call = bare(node.expression);
    const load = isCallExpression(call) ? this.loadOf(call, scope) : undefined;
    return load?.by === 'import()' && load.specifier !== undefined ? moduleOrigin(load.specifier) : undefined;
  }

  /** What a call returns: a module, or a `require` of its own. A promise of a module is neither. */
  private returned(call: ts.CallExpression, scope: Scope): Origin | undefined {
    const load = this.loadOf(call, scope);
    if (load !== undefined) return load.by === 'import()' || load.specifier === undefined ? undefined : moduleOrigin(load.specifier);
    return this.originOf(call.expression, scope) === CREATE_REQUIRE ? CREATED_REQUIRE : undefined;
  }

  private heldBy(declaration: Declaration): Origin | undefined {
    const { node } = declaration;
    if (this.held.has(node)) return this.held.get(node);
    this.held.set(node, undefined);
    const origin = declaration.importedBy === undefined ? this.assigned(declaration) : this.imported(node, declaration.importedBy);
    if (origin !== undefined) this.held.set(node, origin);
    return origin;
  }

  private imported(binding: ts.Node, statement: ts.ImportDeclaration): Origin | undefined {
    const specifier = loadedSpecifier(statement);
    const module = specifier === undefined ? undefined : moduleOrigin(specifier);
    if (module === undefined || !isImportSpecifier(binding)) return module;
    return memberOf(module, (binding.propertyName ?? binding.name).text).origin;
  }

  /**
   * What a `const` or an `import x = require()` holds. Only a module and a made `require` are
   * followed under a new name: `const p = process` is a use of its own.
   */
  private assigned({ node, isConst, scope }: Declaration): Origin | undefined {
    if (isImportEqualsDeclaration(node)) return this.requiredBy(node);
    if (!isConst || !isVariableDeclaration(node) || !isIdentifier(node.name) || node.initializer === undefined) return undefined;
    const origin = this.originOf(node.initializer, scope);
    return origin?.is === 'module' || origin?.is === 'createdRequire' ? origin : undefined;
  }

  private requiredBy({ moduleReference }: ts.ImportEqualsDeclaration): Origin | undefined {
    return isExternalModuleReference(moduleReference) && isStringLiteralLike(moduleReference.expression)
      ? moduleOrigin(moduleReference.expression.text)
      : undefined;
  }

  private loadOf(call: ts.CallExpression, scope: Scope): Load | undefined {
    const callee = bare(call.expression);
    const by = this.loaderOf(callee, scope);
    const [argument] = call.arguments;
    return by && { by, specifier: argument !== undefined && isStringLiteralLike(argument) ? argument.text : undefined };
  }

  private loaderOf(callee: ts.Expression, scope: Scope): Load['by'] | undefined {
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (isMetaProperty(callee) && callee.keywordToken === ts.SyntaxKind.ImportKeyword && !isImportMeta(callee))) return 'import()';
    const origin = this.originOf(callee, scope);
    if (origin === REQUIRE || origin === CREATED_REQUIRE) return LOADED_BY_REQUIRE[1];
    return origin === GET_BUILTIN_MODULE ? 'process.getBuiltinModule()' : undefined;
  }

  // The walk.

  private children(node: ts.Node, scope: Scope): void {
    ts.forEachChild(node, (child) => {
      if (!onlyNames(node, child)) this.visit(child, scope, 'whole');
    });
  }

  private visit(node: ts.Node, outer: Scope, consumer: Consumer): void {
    if (isErased(node)) {
      this.erased(node, outer);
      return;
    }
    if (this.moduleSyntax(node, outer) || this.expression(node, outer, consumer) || this.operator(node, outer)) return;
    if (isVariableDeclaration(node) || isParameter(node) || isBindingElement(node)) this.declaration(node, outer);
    else this.children(node, scopeInside(node, outer));
  }

  /** Report each type under `node` that is the whole TypeScript module's, or one of its I/O members'. */
  private erased(node: ts.Node, scope: Scope): void {
    if (this.file === NARROWS_TYPESCRIPT) return;
    if (isTypeQueryNode(node)) this.typeQuery(node, scope);
    else if (isImportTypeNode(node) && node.isTypeOf) this.moduleType(literalOf(node), namesOf(node.qualifier), node);
    ts.forEachChild(node, (child) => this.erased(child, scope));
  }

  private typeQuery(node: ts.TypeQueryNode, scope: Scope): void {
    const [root = '', ...members] = namesOf(node.exprName);
    const imported = importOf(root, scope);
    this.moduleType(imported?.specifier, [...(imported?.members ?? []), ...members], node);
  }

  /** Report a type that leaves the file, or enters it by `import x =`: anything of the vendored copy, or the package's own type or I/O member. */
  private typeRoute({ specifier, members }: Imported, node: ts.Node): void {
    if (this.file !== NARROWS_TYPESCRIPT) this.moduleType(specifier, isVendoredTypeScript(specifier, this.file) ? [] : members, node);
  }

  /** The type of `members` of the module `specifier` names, when that module is TypeScript. */
  private moduleType(specifier: string | undefined, members: readonly string[], node: ts.Node): void {
    if (specifier === undefined || !isTypeScript(specifier, this.file)) return;
    const name = members.find((member) => member !== 'default');
    const origin = moduleOrigin('typescript');
    if (origin !== undefined) this.report(name === undefined ? wholeOf(origin) : memberOf(origin, name).found, node);
  }

  /** An import, an export or an `import x =`. @returns Whether `node` was one */
  private moduleSyntax(node: ts.Node, scope: Scope): boolean {
    if (isImportDeclaration(node)) {
      const specifier = loadedSpecifier(node);
      if (specifier !== undefined) this.take(specifier, importedNames(node.importClause), node);
    } else if (isExportDeclaration(node)) this.exported(node, scope);
    else if (isImportEqualsDeclaration(node)) this.importEquals(node, scope);
    else {
      if (isExportAssignment(node) && isIdentifier(node.expression)) this.localExported(node.expression.text, scope, node);
      return false;
    }
    return true;
  }

  private localExported(name: string, scope: Scope, node: ts.Node): void {
    const imported = importOf(name, scope);
    if (imported !== undefined) this.typeRoute(imported, node);
  }

  private exported(node: ts.ExportDeclaration, scope: Scope): void {
    const elements = node.exportClause !== undefined && isNamedExports(node.exportClause) ? node.exportClause.elements : undefined;
    if (node.moduleSpecifier === undefined && !node.isTypeOnly) {
      for (const { isTypeOnly, propertyName, name } of elements ?? []) if (!isTypeOnly) this.visit(propertyName ?? name, scope, 'whole');
    }
    this.typesExported(node, elements, scope);
    this.reexported(node, elements);
  }

  /** TypeScript's type leaving the file by an export declaration, marked `type` or not. */
  private typesExported(node: ts.ExportDeclaration, elements: readonly ts.ExportSpecifier[] | undefined, scope: Scope): void {
    const { moduleSpecifier } = node;
    const names = elements?.map(({ propertyName, name }) => (propertyName ?? name).text);
    if (moduleSpecifier === undefined) {
      for (const name of names ?? []) this.localExported(name, scope, node);
    } else if (isStringLiteralLike(moduleSpecifier)) {
      const { text: specifier } = moduleSpecifier;
      for (const members of names?.map((name) => [name]) ?? [[]]) this.typeRoute({ specifier, members }, node);
    }
  }

  private reexported(node: ts.ExportDeclaration, elements: ts.NodeArray<ts.ExportSpecifier> | undefined): void {
    const specifier = loadedSpecifier(node);
    if (specifier === undefined) return;
    const names = elements === undefined ? ['*'] : takenNames(elements);
    this.take(specifier, names, node);
    const origin = moduleOrigin(specifier);
    if (origin === undefined) return;
    for (const name of names) this.release(name === '*' ? origin : memberOf(origin, name).origin, 'whole', node);
  }

  private importEquals(node: ts.ImportEqualsDeclaration, scope: Scope): void {
    const reference = node.moduleReference;
    if (isExternalModuleReference(reference) && isStringLiteralLike(reference.expression)) {
      this.typeRoute({ specifier: reference.expression.text, members: [] }, node);
    }
    if (node.isTypeOnly) return;
    if (!isExternalModuleReference(reference)) {
      let root: ts.EntityName = reference;
      while (isQualifiedName(root)) root = root.left;
      this.visit(root, scope, 'whole');
    } else if (isStringLiteralLike(reference.expression)) this.take(reference.expression.text, ['*'], node);
  }

  /** Record that `specifier` is loaded for `names`, and the uses that alone makes. */
  private take(specifier: string, names: readonly string[], node: ts.Node): void {
    const target = specifier.startsWith('.') ? safePath.join(this.file, '..', specifier) : specifier;
    if (target === TEST_SUPPORT_ENTRY || TEST_SUPPORT.test(target)) this.report(['load', TEST_SUPPORT_LOAD], node);
    if (specifier.startsWith('.')) return;
    if (!this.specifiers.has(specifier)) this.specifiers.set(specifier, this.file);
    const { table, name, rule } = classifyModule(specifier);
    const origin = moduleOrigin(specifier);
    for (const taken of names) {
      if (rule === 'io') this.report(table === 'packages' ? ['package', name] : ['builtin', `node:${name}#${taken}`], node);
      else if (origin !== undefined && taken !== '*') this.report(memberOf(origin, taken).found, node);
    }
  }

  /** An expression that can be, or lead to, an {@link Origin}. @returns Whether `node` was one */
  private expression(node: ts.Node, scope: Scope, consumer: Consumer): boolean {
    if (isIdentifier(node)) this.identifier(node, scope, consumer);
    else if (isAccess(node)) this.access(node, scope, consumer);
    else if (isCallExpression(node)) this.call(node, scope, consumer);
    else if (isParenthesizedExpression(node) || isNonNullExpression(node)) this.visit(node.expression, scope, consumer);
    else if (isMetaProperty(node)) this.release(this.originOf(node, scope), consumer, node);
    else if (isAwaitExpression(node)) {
      const origin = this.originOf(node, scope);
      this.visit(node.expression, scope, origin === undefined ? 'whole' : 'followed');
      this.release(origin, consumer, node);
    } else return false;
    return true;
  }

  private identifier(node: ts.Identifier, scope: Scope, consumer: Consumer): void {
    if (consumer !== 'typeof' && IO_SET.globals.includes(node.text) && scope.lookup(node.text) === undefined) this.report(['global', node.text], node);
    this.release(this.originOf(node, scope), consumer, node);
  }

  private access(node: Access, scope: Scope, consumer: Consumer): void {
    if (isElementAccessExpression(node)) this.visit(node.argumentExpression, scope, 'whole');
    const [origin, name] = [this.baseOf(node, scope), accessedName(node)];
    if (origin === GLOBAL_THIS && isElementAccessExpression(node) && this.isOwnSymbol(node.argumentExpression, scope)) {
      this.followed(node.expression, scope);
      return;
    }
    if (origin === undefined || name === undefined) {
      this.visit(node.expression, scope, 'whole');
      return;
    }
    this.followed(node.expression, scope);
    const member = memberOf(origin, name);
    if (origin.is !== 'env' || consumer !== 'write') this.report(member.found, node);
    if (origin.is === 'env' && (consumer === 'write' || consumer === 'update')) this.report(['process', `env=:${name}`], node);
    this.release(member.origin, consumer, node);
  }

  /** Visit what an access accounted for, and its casts' types. */
  private followed(expression: ts.Expression, scope: Scope): void {
    const node = bare(expression);
    if (isCast(node)) {
      this.erased(node.type, scope);
      this.followed(node.expression, scope);
    }
    else {this.visit(node, scope, 'followed');}
  }

  private call(node: ts.CallExpression, scope: Scope, consumer: Consumer): void {
    const load = this.loadOf(node, scope);
    this.visit(node.expression, scope, load === undefined ? 'whole' : 'followed');
    for (const argument of [...(node.typeArguments ?? []), ...node.arguments]) this.visit(argument, scope, 'whole');
    if (load !== undefined && load.specifier === undefined) this.report(['load', load.by], node);
    if (load?.specifier === undefined) {
      this.release(this.originOf(node, scope), consumer, node);
      return;
    }
    this.take(load.specifier, ['*'], node);
    this.release(moduleOrigin(load.specifier), consumer, node);
  }

  /** An operator that decides what happens to its operand. @returns Whether `node` was one */
  private operator(node: ts.Node, scope: Scope): boolean {
    if (isDeleteExpression(node)) this.visit(node.expression, scope, 'write');
    else if (isTypeOfExpression(node)) this.visit(node.expression, scope, 'typeof');
    else if (isPostfixUnaryExpression(node)) this.visit(node.operand, scope, 'update');
    else if (isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) this.visit(node.operand, scope, 'update');
    else if (isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
      this.visit(node.left, scope, node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write' : 'update');
      this.visit(node.right, scope, 'whole');
    } else return false;
    return true;
  }

  private declaration(node: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, scope: Scope): void {
    if (node.initializer !== undefined) this.initialized(node.name, node.initializer, node, scope);
    if (isParameter(node)) for (const modifier of node.modifiers ?? []) this.visit(modifier, scope, 'whole');
    this.children(node.name, scope);
    if (!isBindingElement(node)) {
      if (node.type !== undefined) this.erased(node.type, scope);
    } else if (node.propertyName !== undefined && isComputedPropertyName(node.propertyName)) this.visit(node.propertyName, scope, 'whole');
  }

  private initialized(name: ts.BindingName, initializer: ts.Expression, node: ts.Node, scope: Scope): void {
    const origin = this.originOf(initializer, scope);
    if (isObjectBindingPattern(name) && origin !== undefined) {
      this.visit(initializer, scope, 'followed');
      this.destructured(origin, name);
      return;
    }
    const followed = isIdentifier(name) && this.isFollowedAs(name.text, node, scope);
    this.visit(initializer, scope, followed ? 'followed' : 'whole');
  }

  /** Whether `name`, declared by `node`, is followed to its members, so holding it is no use. */
  private isFollowedAs(name: string, node: ts.Node, scope: Scope): boolean {
    const declaration = scope.lookup(name);
    return declaration?.node === node && this.heldBy(declaration) !== undefined;
  }

  private destructured(origin: Origin, pattern: ts.ObjectBindingPattern): void {
    for (const element of pattern.elements) {
      const name = element.dotDotDotToken === undefined ? staticName(element.propertyName ?? element.name) : undefined;
      if (name === undefined) {
        this.release(origin, 'whole', element);
        continue;
      }
      const member = memberOf(origin, name);
      this.report(member.found, element);
      if (member.origin !== undefined && isObjectBindingPattern(element.name)) this.destructured(member.origin, element.name);
      else this.release(member.origin, 'whole', element);
    }
  }
}

function byIdentity(left: Use, right: Use): number {
  return compareCodeUnits(left.file, right.file) || compareCodeUnits(left.kind, right.kind) || compareCodeUnits(left.member, right.member);
}

/**
 * Scan `sources`, which the caller has already limited to the scope ({@link readScanSources} for
 * the real tree). The io module's primitives and `env.ts` are where the I/O set may be used, so
 * they make no uses; what they load is still listed.
 *
 * @param sources - Repo-relative path to text
 */
export function scanSources(sources: ReadonlyMap<string, string>): Scan {
  const specifiers = new Map<string, string>();
  const uses = [...sources].flatMap(([file, body]) => {
    const found = new FileScan(file, body, specifiers).uses();
    return APPROVED.test(file) ? [] : found;
  });
  return { uses: uses.toSorted(byIdentity), specifiers };
}
