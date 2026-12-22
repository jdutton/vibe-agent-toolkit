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
 *   member: what is done with it can no longer be seen, so holding it is the use;
 * - `load`: a module that cannot be named (`import()`, `require()`, `process.getBuiltinModule()`
 *   with a computed argument, or `require` handed on), `import.meta.resolve()` or
 *   `require.resolve()`, which search the disk, and `utils`' test support, which does raw I/O.
 *
 * A module judged by member (`node:os`, `node:module`, `node:process`, `typescript`) is followed
 * through its import, its `require`, a `const` and a destructuring to the members used; handed on
 * whole, it is `#*`. VAT's vendored TypeScript is the `typescript` package under another path: the
 * file itself (`resources/src/vendor/typescript.cjs`) and what awaiting its loader,
 * `loadVendoredTypeScript()`, gives are followed as `typescript#...`. So is whatever is annotated as
 * holding TypeScript (`typescript-holders.ts`): a parameter, a variable, a field, a cast, what a
 * function declaration returns. Handing the module to one of those is therefore no use, because each
 * read is reported where it happens; handing it to anything else is `typescript#*`. A `require` made by
 * `createRequire` is followed the same way; its own `.resolve()` is covered by the file's
 * `node:module#createRequire`. Types are erased and are never uses. A local that shares a global's
 * name is not the global.
 *
 * What the scan does NOT see, by construction:
 * - code held in a string: `eval`, `new Function`, `node:vm`;
 * - a global reached without naming it: `this` in a sloppy function, the `constructor` of a
 *   function, a CommonJS `module.constructor`;
 * - what an object does with a value it is handed. The hand-over is the use: `ts.sys` passed to a
 *   function is reported where it is named, and `process` as a `value`;
 * - I/O inside a package listed as pure in `io-set.ts`, or through a method of an object an
 *   approved module returned;
 * - what is read off a field that holds TypeScript when the object's own type is inferred, inherited or
 *   nested in another's, and where such an object, or a function that returns TypeScript, is handed on;
 * - a relative import of any other file outside the scope ({@link inScope});
 * - I/O through a global that `io-set.ts` does not list.
 */

import { globSync, readFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import ts from 'typescript';

import { PROJECT_ROOT } from '../common.js';
import { shippingCodeSources } from '../package-sources.js';
import { loadedSpecifier, sourceOf } from '../typescript-ast.js';
import type { WorkspacePackage } from '../workspace-graph.js';

import { classifyModule, IO_SET, memberDoesIo, type MemberRule, TEST_SUPPORT_LOAD } from './io-set.js';
import { type Declaration, isAmbient, type Scope, scopeInside } from './lexical-scope.js';
import { type Held, type HeldFields, isVendoredTypeScript, TypeScriptHolders } from './typescript-holders.js';

// Read off `ts` once: a walk asks these of every node, and the test runner makes each read of `ts` slow.
const {
  isArrayLiteralExpression, isAsExpression, isAwaitExpression, isBinaryExpression, isBindingElement, isCallExpression, isClassDeclaration, isClassLike, isComputedPropertyName,
  isDeleteExpression, isElementAccessExpression, isExportDeclaration, isExpressionStatement, isExpressionWithTypeArguments,
  isExternalModuleReference, isForOfStatement, isFunctionDeclaration, isFunctionLike, isHeritageClause, isIdentifier, isImportDeclaration, isImportEqualsDeclaration,
  isImportSpecifier, isInterfaceDeclaration, isMetaProperty, isNamedExports, isNamedImports, isNewExpression, isNonNullExpression,
  isObjectBindingPattern, isParameter, isParenthesizedExpression, isPostfixUnaryExpression, isPrefixUnaryExpression,
  isPropertyAccessExpression, isPropertyDeclaration, isQualifiedName, isReturnStatement, isShorthandPropertyAssignment, isSpreadElement, isStringLiteralLike,
  isTypeAliasDeclaration, isTypeNode, isTypeOfExpression, isTypeParameterDeclaration, isVariableDeclaration, isVariableDeclarationList,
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

/** The module that loads the vendored TypeScript, as written and as built. */
const VENDORED_LOADER_MODULE = /^packages\/resources\/(?:src|dist)\/vendored-typescript\.[jt]s$/;
const VENDORED_LOADER = 'loadVendoredTypeScript';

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
  | { readonly is: 'process' | 'env' | 'globalThis' | 'importMeta' | 'require' | 'createdRequire' | 'createRequire' | 'getBuiltinModule' | 'commonJsModule' | 'vendoredLoaderModule' | 'vendoredLoader' | 'promise' }
  | { readonly is: 'returns'; readonly held: Held }
  | { readonly is: 'holder'; readonly fields: HeldFields }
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
 * the caller already accounted for it; `typeof` only asks whether it exists; `statement` drops its value.
 */
type Consumer = 'whole' | 'followed' | 'typeof' | 'write' | 'update' | 'statement';

const PROCESS: Origin = { is: 'process' };
const GLOBAL_THIS: Origin = { is: 'globalThis' };
const REQUIRE: Origin = { is: 'require' };
const CREATE_REQUIRE: Origin = { is: 'createRequire' };
const CREATED_REQUIRE: Origin = { is: 'createdRequire' };
const GET_BUILTIN_MODULE: Origin = { is: 'getBuiltinModule' };
const VENDORED_LOADER_MODULE_ORIGIN: Origin = { is: 'vendoredLoaderModule' };
const VENDORED_LOADER_ORIGIN: Origin = { is: 'vendoredLoader' };
/** A promise of TypeScript. */
const PROMISE: Origin = { is: 'promise' };
const WHOLE_TYPESCRIPT: Found = ['package', 'typescript#*'];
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

/** The package or built-in `specifier` names, when it is judged by member; a wholly pure or I/O module is not followed. */
function moduleOrigin(specifier: string): Origin | undefined {
  const { table, name, rule } = classifyModule(specifier);
  if (rule === undefined || typeof rule === 'string') return undefined;
  if (table === 'packages') return { is: 'module', kind: 'package', label: name, rule };
  return name === 'process' ? PROCESS : { is: 'module', kind: 'builtin', label: `node:${name}`, rule };
}

/** The file at `path` (repo-relative), when it is the vendored TypeScript or its loader; no other file is followed. */
function fileOrigin(path: string): Origin | undefined {
  if (isVendoredTypeScript(path)) return moduleOrigin('typescript');
  return VENDORED_LOADER_MODULE.test(path) ? VENDORED_LOADER_MODULE_ORIGIN : undefined;
}

function originOfHeld(held: Held | undefined): Origin | undefined {
  if (held === undefined) return undefined;
  return held === 'module' ? moduleOrigin('typescript') : PROMISE;
}

/** What of TypeScript `origin` is. */
function heldIn(origin: Origin | undefined): Held | undefined {
  if (origin?.is === 'promise') return 'promise';
  return origin?.is === 'module' && origin.label === 'typescript' ? 'module' : undefined;
}

/** The expression under casts and parentheses: what a cast to TypeScript's own type is of. */
function uncast(node: ts.Expression): ts.Expression {
  return isAsExpression(node) || isParenthesizedExpression(node) ? uncast(node.expression) : node;
}

/** The strings of `[...] as const`, or undefined when `node` is anything else. */
function listedNames(node: ts.Expression | undefined): readonly string[] | undefined {
  if (node === undefined || !isAsExpression(node) || !isArrayLiteralExpression(node.expression)) return undefined;
  const { elements } = node.expression;
  const names = elements.filter((each) => isStringLiteralLike(each)).map(({ text }) => text);
  return names.length === elements.length ? names : undefined;
}

function isAsync(node: ts.FunctionDeclaration): boolean {
  return node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword) ?? false;
}

function isEither(node: ts.Node): node is ts.BinaryExpression {
  return isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken);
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
    case 'vendoredLoaderModule':
      return name === VENDORED_LOADER ? { origin: VENDORED_LOADER_ORIGIN } : {};
    case 'vendoredLoader':
    case 'promise':
      return { found: WHOLE_TYPESCRIPT };
    case 'holder': {
      const held = originOfHeld(origin.fields.get(name));
      return held === undefined ? {} : { origin: held };
    }
    case 'returns':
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
    case 'vendoredLoaderModule':
    case 'vendoredLoader':
    case 'promise':
      return WHOLE_TYPESCRIPT;
    // Where a function that returns TypeScript, or an object that holds it, goes is not followed; see the
    // module header. Reading either of the next two is already a use, and a CommonJS `module` handed on is
    // `module.exports` in practice.
    case 'returns':
    case 'holder':
    case 'createRequire':
    case 'getBuiltinModule':
    case 'commonJsModule':
      return undefined;
  }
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

/** How a call loads a module, and which. */
interface Load {
  readonly by: 'import()' | 'require()' | 'process.getBuiltinModule()';
  /** Undefined when it is computed. */
  readonly specifier: string | undefined;
  /** What the loaded module is, when it is followed. */
  readonly origin: Origin | undefined;
}

/** What stays in sight under the name of a `const` that is given it. */
const FOLLOWED_BY_NAME: ReadonlySet<Origin['is']> = new Set(['module', 'createdRequire', 'promise', 'holder']);

function isNamed(node: ts.Node): node is ts.Node & { readonly name: ts.Identifier } {
  const { name } = node as { readonly name?: ts.Node };
  return name !== undefined && isIdentifier(name);
}

/** Whether a call by this name runs one known function: an import, a function, a class or a `const`. */
function isCallable({ node, importedBy, isConst }: Declaration): boolean {
  return importedBy !== undefined || isConst || isFunctionDeclaration(node) || isClassDeclaration(node);
}

/** The walk of one file. */
class FileScan {
  private readonly found = new Map<string, Use>();
  /** What each declaration holds, once worked out; `undefined` while it is, so a cycle ends. */
  private readonly held = new Map<ts.Node, Origin | undefined>();
  /** What each access, call and `await` is: asked again by every link of a chain around it. */
  private readonly origins = new Map<ts.Node, Origin | undefined>();
  /** The names a `for` loop over a listed set of strings gives its variable. */
  private readonly listed = new Map<ts.Node, readonly string[]>();
  private readonly source: ts.SourceFile;
  /** The members of the class being walked that hold TypeScript. */
  private fields: HeldFields = new Map();
  /** What the function being walked may return without letting it out of sight. */
  private returnable: readonly Held[] = [];

  constructor(
    private readonly file: string,
    body: string,
    private readonly specifiers: Map<string, string>,
    private readonly holders: TypeScriptHolders,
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
    // Storing into a holder reads nothing, and a dropped value goes nowhere.
    const isUnread = (consumer === 'write' || consumer === 'statement') && heldIn(origin) !== undefined;
    if (origin !== undefined && consumer !== 'followed' && consumer !== 'typeof' && !isUnread) this.report(wholeOf(origin), node);
  }

  /** The repo-relative path a relative `specifier` names here. */
  private pathOf(specifier: string): string {
    return safePath.join(this.file, '..', specifier);
  }

  /** The module `specifier` names here, when it is followed. */
  private moduleAt(specifier: string): Origin | undefined {
    return specifier.startsWith('.') ? fileOrigin(this.pathOf(specifier)) : moduleOrigin(specifier);
  }

  // What an expression is.

  private originOf(expression: ts.Expression, scope: Scope): Origin | undefined {
    const node = bare(expression);
    if (isIdentifier(node)) {
      const declaration = scope.lookup(node.text);
      return declaration === undefined ? AMBIENT.get(node.text) : this.heldBy(declaration);
    }
    if (isImportMeta(node)) return { is: 'importMeta' };
    if (node.kind === ts.SyntaxKind.ThisKeyword) return this.fields.size === 0 ? undefined : { is: 'holder', fields: this.fields };
    if (!this.origins.has(node)) this.origins.set(node, this.resultOf(node, scope));
    return this.origins.get(node);
  }

  private resultOf(node: ts.Expression, scope: Scope): Origin | undefined {
    if (isAccess(node)) {
      const [base, name] = [this.originOf(node.expression, scope), accessedName(node)];
      return base === undefined || name === undefined ? undefined : memberOf(base, name).origin;
    }
    if (isAwaitExpression(node)) return this.awaited(node, scope);
    if (isAsExpression(node)) return originOfHeld(this.holders.heldBy(node.type, this.file));
    if (isEither(node)) {
      const [left, right] = [this.originOf(node.left, scope), this.originOf(node.right, scope)];
      return heldIn(left) !== undefined && heldIn(left) === heldIn(right) ? left : undefined;
    }
    return isCallExpression(node) ? this.returned(node, scope) : undefined;
  }

  /** What `await import('x')`, or awaiting a promise of TypeScript, gives. */
  private awaited(node: ts.AwaitExpression, scope: Scope): Origin | undefined {
    const call = bare(node.expression);
    const load = isCallExpression(call) ? this.loadOf(call, scope) : undefined;
    if (load?.by === 'import()') return load.origin;
    return this.originOf(call, scope)?.is === 'promise' ? originOfHeld('module') : undefined;
  }

  /** What a call returns: a module, a `require` of its own, or what the function's annotation says. */
  private returned(call: ts.CallExpression, scope: Scope): Origin | undefined {
    const load = this.loadOf(call, scope);
    if (load !== undefined) return load.by === 'import()' ? undefined : load.origin;
    const callee = this.originOf(call.expression, scope);
    if (callee?.is === 'returns') return originOfHeld(callee.held);
    if (callee?.is === 'vendoredLoader') return PROMISE;
    return callee?.is === 'createRequire' ? CREATED_REQUIRE : undefined;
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
    const module = specifier === undefined ? undefined : this.moduleAt(specifier);
    if (module === undefined && isNamed(binding)) return this.returnsHeld(this.holders.returnedBy(this.file, binding.name.text));
    if (module === undefined || !isImportSpecifier(binding)) return module;
    return memberOf(module, (binding.propertyName ?? binding.name).text).origin;
  }

  private returnsHeld(held: Held | undefined): Origin | undefined {
    return held === undefined ? undefined : { is: 'returns', held };
  }

  /** What a value annotated `type` is: TypeScript, a promise of it, or an object with a member that is. */
  private annotated(type: ts.TypeNode | undefined): Origin | undefined {
    const held = originOfHeld(this.holders.heldBy(type, this.file));
    if (held !== undefined) return held;
    const fields = this.holders.fieldsOf(type, this.file);
    return fields.size === 0 ? undefined : { is: 'holder', fields };
  }

  /**
   * What a declaration holds: what its annotation says, else what a `const` or an
   * `import x = require()` is given. Only a module, a made `require`, and what holds TypeScript are
   * followed under a new name: `const p = process` is a use of its own.
   */
  private assigned({ node, isConst, scope }: Declaration): Origin | undefined {
    if (isImportEqualsDeclaration(node)) return this.requiredBy(node);
    if (isFunctionDeclaration(node)) return this.returnsHeld(this.holders.returnedBy(this.file, '', node));
    const annotated = (isVariableDeclaration(node) || isParameter(node)) && isIdentifier(node.name) ? this.annotated(node.type) : undefined;
    if (annotated !== undefined) return annotated;
    if (!isConst || !isVariableDeclaration(node) || !isIdentifier(node.name) || node.initializer === undefined) return undefined;
    const origin = this.originOf(node.initializer, scope);
    return origin !== undefined && FOLLOWED_BY_NAME.has(origin.is) ? origin : undefined;
  }

  private requiredBy({ moduleReference }: ts.ImportEqualsDeclaration): Origin | undefined {
    return isExternalModuleReference(moduleReference) && isStringLiteralLike(moduleReference.expression)
      ? this.moduleAt(moduleReference.expression.text)
      : undefined;
  }

  private loadOf(call: ts.CallExpression, scope: Scope): Load | undefined {
    const callee = bare(call.expression);
    const by = this.loaderOf(callee, scope);
    if (by === undefined) return undefined;
    const [argument] = call.arguments;
    const specifier = argument !== undefined && isStringLiteralLike(argument) ? argument.text : undefined;
    return { by, specifier, origin: specifier === undefined ? undefined : this.moduleAt(specifier) };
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
    if (isErased(node)) return;
    if (this.moduleSyntax(node, outer) || this.expression(node, outer, consumer) || this.operator(node, outer, consumer) || this.holding(node, outer)) return;
    if (isVariableDeclaration(node) || isParameter(node) || isBindingElement(node)) this.declaration(node, outer);
    else this.children(node, scopeInside(node, outer));
  }

  /** What says who holds TypeScript, or hands it to one that says so. @returns Whether `node` was walked */
  private holding(node: ts.Node, scope: Scope): boolean {
    if (isExpressionStatement(node)) this.visit(node.expression, scope, 'statement');
    else if (isReturnStatement(node) && node.expression !== undefined) this.handOver(node.expression, this.returnable, scope);
    else if (isPropertyDeclaration(node) && node.initializer !== undefined) this.field(node, node.initializer, scope);
    else if (isClassLike(node)) {
      const around = this.fields;
      this.fields = this.holders.fieldsOfClass(node, this.file);
      this.children(node, scopeInside(node, scope));
      this.fields = around;
    } else if (isFunctionLike(node)) {
      const around = this.returnable;
      this.returnable = this.returnableFrom(node);
      this.children(node, scopeInside(node, scope));
      this.returnable = around;
    } else {
      if (isForOfStatement(node)) this.listNames(node, scope);
      return false;
    }
    return true;
  }

  /** Only a function declaration: its callers are followed by its name, a method's or a callback's are not. */
  private returnableFrom(node: ts.Node): readonly Held[] {
    const held = isFunctionDeclaration(node) ? this.holders.returnedBy(this.file, '', node) : undefined;
    if (held === undefined) return [];
    return held === 'promise' && isAsync(node as ts.FunctionDeclaration) ? ['promise', 'module'] : [held];
  }

  private field(node: ts.PropertyDeclaration, initializer: ts.Expression, scope: Scope): void {
    this.handOver(initializer, [this.holders.heldBy(node.type, this.file)], scope);
    ts.forEachChild(node, (child) => {
      if (child !== initializer && !onlyNames(node, child)) this.visit(child, scope, 'whole');
    });
  }

  /** Give the variable of `for (const name of NAMES)` the names listed in the constant `NAMES`. */
  private listNames({ initializer, expression }: ts.ForOfStatement, scope: Scope): void {
    const declaration = isIdentifier(expression) ? scope.lookup(expression.text) : undefined;
    const names = declaration?.isConst === true && isVariableDeclaration(declaration.node) ? listedNames(declaration.node.initializer) : undefined;
    const isConst = isVariableDeclarationList(initializer) && (initializer.flags & ts.NodeFlags.Const) !== 0;
    const [variable] = isConst ? initializer.declarations : [];
    if (names !== undefined && variable !== undefined) this.listed.set(variable, names);
  }

  /** Visit an expression whose value goes where only the `accepted` stay in sight. */
  private handOver(expression: ts.Expression, accepted: readonly (Held | undefined)[], scope: Scope): void {
    const held = heldIn(this.originOf(expression, scope));
    this.visit(expression, scope, held !== undefined && accepted.includes(held) ? 'followed' : 'whole');
  }

  /** Visit a call's arguments, each against the annotation of the parameter that takes it. */
  private handArguments(callee: ts.Expression, given: readonly ts.Expression[], scope: Scope): void {
    const declaration = isIdentifier(callee) ? scope.lookup(callee.text) : undefined;
    let takes: readonly (Held | undefined)[] = [];
    if (isIdentifier(callee) && declaration !== undefined && isCallable(declaration)) {
      takes = this.holders.parametersHeld(this.file, callee.text, declaration.importedBy === undefined ? declaration.node : undefined);
    }
    for (const [index, argument] of given.entries()) {
      // What follows a spread lands on a parameter nobody can name.
      if (isSpreadElement(argument)) takes = [];
      this.handOver(argument, [takes[index]], scope);
    }
  }

  /** An import, an export or an `import x =`. @returns Whether `node` was one */
  private moduleSyntax(node: ts.Node, scope: Scope): boolean {
    if (isImportDeclaration(node)) {
      const specifier = loadedSpecifier(node);
      if (specifier !== undefined) this.take(specifier, importedNames(node.importClause), node);
    } else if (isExportDeclaration(node)) this.exported(node, scope);
    else if (isImportEqualsDeclaration(node)) this.importEquals(node, scope);
    else return false;
    return true;
  }

  private exported(node: ts.ExportDeclaration, scope: Scope): void {
    const elements = node.exportClause !== undefined && isNamedExports(node.exportClause) ? node.exportClause.elements : undefined;
    if (node.moduleSpecifier === undefined && !node.isTypeOnly) {
      for (const { isTypeOnly, propertyName, name } of elements ?? []) if (!isTypeOnly) this.visit(propertyName ?? name, scope, 'whole');
    }
    this.reexported(node, elements);
  }

  private reexported(node: ts.ExportDeclaration, elements: ts.NodeArray<ts.ExportSpecifier> | undefined): void {
    const specifier = loadedSpecifier(node);
    if (specifier === undefined) return;
    const names = elements === undefined ? ['*'] : takenNames(elements);
    this.take(specifier, names, node);
    const origin = this.moduleAt(specifier);
    if (origin === undefined) return;
    for (const name of names) this.release(name === '*' ? origin : memberOf(origin, name).origin, 'whole', node);
  }

  private importEquals(node: ts.ImportEqualsDeclaration, scope: Scope): void {
    if (node.isTypeOnly) return;
    const reference = node.moduleReference;
    if (!isExternalModuleReference(reference)) {
      let root: ts.EntityName = reference;
      while (isQualifiedName(root)) root = root.left;
      this.visit(root, scope, 'whole');
    } else if (isStringLiteralLike(reference.expression)) this.take(reference.expression.text, ['*'], node);
  }

  /** Record that `specifier` is loaded for `names`, and the uses that alone makes. */
  private take(specifier: string, names: readonly string[], node: ts.Node): void {
    const isRelative = specifier.startsWith('.');
    if (specifier === TEST_SUPPORT_ENTRY || (isRelative && TEST_SUPPORT.test(this.pathOf(specifier)))) this.report(['load', TEST_SUPPORT_LOAD], node);
    const origin = this.moduleAt(specifier);
    if (origin !== undefined) for (const taken of names) if (taken !== '*') this.report(memberOf(origin, taken).found, node);
    if (isRelative) return;
    if (!this.specifiers.has(specifier)) this.specifiers.set(specifier, this.file);
    const { table, name, rule } = classifyModule(specifier);
    if (rule !== 'io') return;
    for (const taken of names) this.report(table === 'packages' ? ['package', name] : ['builtin', `node:${name}#${taken}`], node);
  }

  /** An expression that can be, or lead to, an {@link Origin}. @returns Whether `node` was one */
  private expression(node: ts.Node, scope: Scope, consumer: Consumer): boolean {
    if (isIdentifier(node)) this.identifier(node, scope, consumer);
    else if (isAccess(node)) this.access(node, scope, consumer);
    else if (isCallExpression(node)) this.call(node, scope, consumer);
    else if (isNewExpression(node)) {
      this.visit(node.expression, scope, 'whole');
      this.handArguments(node.expression, node.arguments ?? [], scope);
    } else if (isParenthesizedExpression(node) || isNonNullExpression(node)) this.visit(node.expression, scope, consumer);
    else if (isAsExpression(node) || isEither(node)) return this.keptWhole(node, scope, consumer);
    else if (isMetaProperty(node)) this.release(this.originOf(node, scope), consumer, node);
    else if (isAwaitExpression(node)) {
      const origin = this.originOf(node, scope);
      this.visit(node.expression, scope, origin === undefined ? 'whole' : 'followed');
      this.release(origin, consumer, node);
    } else return false;
    return true;
  }

  /** A cast to TypeScript's own type, or a choice between two of it. @returns Whether `node` was one */
  private keptWhole(node: ts.AsExpression | ts.BinaryExpression, scope: Scope, consumer: Consumer): boolean {
    const origin = this.originOf(node, scope);
    const held = heldIn(origin);
    if (held === undefined) return false;
    for (const part of isAsExpression(node) ? [uncast(node)] : [node.left, node.right]) this.handOver(part, [held], scope);
    this.release(origin, consumer, node);
    return true;
  }

  private identifier(node: ts.Identifier, scope: Scope, consumer: Consumer): void {
    if (consumer !== 'typeof' && IO_SET.globals.includes(node.text) && scope.lookup(node.text) === undefined) this.report(['global', node.text], node);
    this.release(this.originOf(node, scope), consumer, node);
  }

  private access(node: Access, scope: Scope, consumer: Consumer): void {
    if (isElementAccessExpression(node)) this.visit(node.argumentExpression, scope, 'whole');
    const [origin, name] = [this.originOf(node.expression, scope), accessedName(node)];
    const listed = name === undefined && origin?.is === 'module' && isElementAccessExpression(node) ? this.listedAt(node.argumentExpression, scope) : undefined;
    if (origin === undefined || (name === undefined && listed === undefined)) {
      const isAsked = consumer === 'typeof' && heldIn(origin) === 'module';
      this.visit(node.expression, scope, isAsked ? 'followed' : 'whole');
      return;
    }
    this.visit(node.expression, scope, 'followed');
    for (const each of listed ?? [name ?? '']) this.member(node, origin, each, consumer);
  }

  /** The names an element access by a loop variable reads. */
  private listedAt(argument: ts.Expression, scope: Scope): readonly string[] | undefined {
    const declaration = isIdentifier(argument) ? scope.lookup(argument.text) : undefined;
    return declaration && this.listed.get(declaration.node);
  }

  private member(node: Access, origin: Origin, name: string, consumer: Consumer): void {
    const member = memberOf(origin, name);
    if (origin.is !== 'env' || consumer !== 'write') this.report(member.found, node);
    if (origin.is === 'env' && (consumer === 'write' || consumer === 'update')) this.report(['process', `env=:${name}`], node);
    this.release(member.origin, consumer, node);
  }

  private call(node: ts.CallExpression, scope: Scope, consumer: Consumer): void {
    const load = this.loadOf(node, scope);
    const isFollowed = load !== undefined || this.originOf(node.expression, scope) === VENDORED_LOADER_ORIGIN;
    this.visit(node.expression, scope, isFollowed ? 'followed' : 'whole');
    this.handArguments(node.expression, node.arguments, scope);
    if (load === undefined) {
      this.release(this.originOf(node, scope), consumer, node);
      return;
    }
    if (load.specifier === undefined) this.report(['load', load.by], node);
    else this.take(load.specifier, ['*'], node);
    this.release(load.origin, consumer, node);
  }

  /** An operator that decides what happens to its operand. @returns Whether `node` was one */
  private operator(node: ts.Node, scope: Scope, consumer: Consumer): boolean {
    if (isDeleteExpression(node)) this.visit(node.expression, scope, 'write');
    else if (isTypeOfExpression(node)) this.visit(node.expression, scope, 'typeof');
    else if (isPostfixUnaryExpression(node)) this.visit(node.operand, scope, 'update');
    else if (isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) this.visit(node.operand, scope, 'update');
    else if (isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
      const isPlain = node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      this.visit(node.left, scope, isPlain ? 'write' : 'update');
      this.handOver(node.right, isPlain && consumer === 'statement' ? [heldIn(this.originOf(node.left, scope))] : [], scope);
    } else return false;
    return true;
  }

  private declaration(node: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, scope: Scope): void {
    if (!isBindingElement(node) && isObjectBindingPattern(node.name)) {
      const annotated = this.annotated(node.type);
      if (annotated !== undefined) this.destructured(annotated, node.name);
    }
    if (node.initializer !== undefined) this.initialized(node.name, node.initializer, node, scope);
    if (isParameter(node)) for (const modifier of node.modifiers ?? []) this.visit(modifier, scope, 'whole');
    this.children(node.name, scope);
    if (isBindingElement(node) && node.propertyName !== undefined && isComputedPropertyName(node.propertyName)) this.visit(node.propertyName, scope, 'whole');
  }

  private initialized(name: ts.BindingName, initializer: ts.Expression, node: ts.Node, scope: Scope): void {
    const origin = this.originOf(initializer, scope);
    if (isObjectBindingPattern(name) && origin !== undefined) {
      this.visit(initializer, scope, 'followed');
      this.destructured(origin, name);
      return;
    }
    const held = isIdentifier(name) ? this.followedAs(name.text, node, scope) : undefined;
    const isSame = held !== undefined && (held === origin || heldIn(held) !== undefined) && heldIn(held) === heldIn(origin);
    this.visit(initializer, scope, isSame ? 'followed' : 'whole');
  }

  /** What `name`, declared by `node`, is followed as, so holding it is no use. */
  private followedAs(name: string, node: ts.Node, scope: Scope): Origin | undefined {
    const declaration = scope.lookup(name);
    return declaration?.node === node ? this.heldBy(declaration) : undefined;
  }

  private destructured(origin: Origin, pattern: ts.ObjectBindingPattern): void {
    for (const element of pattern.elements) {
      const name = element.dotDotDotToken === undefined ? staticName(element.propertyName ?? element.name) : undefined;
      if (name === undefined) {
        if (origin.is === 'holder') this.report(WHOLE_TYPESCRIPT, element);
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
  const holders = new TypeScriptHolders(sources);
  const uses = [...sources].flatMap(([file, body]) => {
    const found = new FileScan(file, body, specifiers, holders).uses();
    return APPROVED.test(file) ? [] : found;
  });
  return { uses: uses.toSorted(byIdentity), specifiers };
}
