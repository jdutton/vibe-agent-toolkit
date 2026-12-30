/**
 * Every use of the I/O set in one file, read off the syntax: {@link scanFile}. The one scanner: the lint
 * rule hands it the file ESLint is on, and `scan.ts` every file VAT ships.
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
 *   is judged by its name; one named by a `const` made with `Symbol.for('vat....')` is no use;
 * - `load`: a module that cannot be named (`import()`, `require()`, `process.getBuiltinModule()`
 *   with a computed argument, or `require` handed on), `import.meta.resolve()` or
 *   `require.resolve()`, which search the disk, and `utils`' test support, which does raw I/O.
 *
 * A module judged by member (`node:os`, `node:module`, `node:process`, `typescript`) is followed
 * through its import, its `require` (one made by `createRequire` too), a `const` and a destructuring
 * to the members used; handed on whole, it is `#*`. A local that shares a global's name is not it.
 *
 * Types are erased and are never uses, with one exception: the type of the whole TypeScript module.
 * VAT's code holds the vendored copy (`resources/src/vendor/typescript.cjs`) as `VendoredTypeScript`,
 * which omits TypeScript's I/O members, so the compiler refuses `sys` off it in any shape of code.
 * `typeof ts` is how a cast gives them back, so naming it is `typescript#*`, and `typeof ts.sys` is
 * `typescript#sys`, everywhere but in the module that defines the narrowed type. The one that publishes
 * TypeScript's types to a project's maps may export them as `ts` and make `TsApi` of them, by a `Pick` of the names in `PICKED`
 * and by the names that start with `is`, and in no other form; its `ts`, and all of it re-exported, is TypeScript to any other file. TypeScript is the `typescript` package, any file
 * inside it, or the vendored copy and its declaration file. The type is read off the file's own import declarations, so these are `typescript#*` themselves:
 * a re-export of the vendored module, of any name imported from it, or of the package's own type; and any
 * `import x = require()` of TypeScript, whatever it is for. An import declaration that takes it for its
 * node types (`ts.Node`) is no use.
 *
 * What the scan does NOT see, by construction:
 * - code held in a string: `eval`, `new Function`, `node:vm`;
 * - a global reached without naming it: `this` in a sloppy function, the `constructor` of a
 *   function, a CommonJS `module.constructor`;
 * - what an object does with a value it is handed. The hand-over is the use: `ts.sys` passed to a
 *   function is reported where it is named, and `process` as a `value`;
 * - I/O inside a package listed as pure in `io-set.cjs`, or through a method of an object an
 *   approved module returned;
 * - the vendored TypeScript widened without naming its type: a cast to `any` (which ESLint refuses),
 *   to a record or a hand-written type that declares `sys`, and a member read by reflection;
 * - what is read off the vendored TypeScript in the one file that may import it, its loader
 *   (`parser-import-boundary.test.ts`), which may also name the whole type and export it;
 * - TypeScript by a specifier it does not know: the vendored declarations as
 *   `../vendor/typescript.d.cjs`, or a relative path into `node_modules/typescript`;
 * - the whole module inside another of TypeScript's own types, such as
 *   `Parameters<ts.server.PluginModuleFactory>[0]['typescript']`;
 * - a relative import of any other file outside the scope (`inScope` in `scan.ts`);
 * - I/O through a global that `io-set.cjs` does not list.
 *
 * CommonJS so `eslint.config.js` can load it with nothing built. Types: `scan-file.d.cts`.
 */

'use strict';

const path = require('node:path');

const ts = require('typescript');

const { isTypeScript, isVendoredTypeScript, loadedSpecifier, nodesOf } = require('../typescript-ast.cjs');

const { classifyModule, IO_SET, memberDoesIo, TEST_SUPPORT_LOAD } = require('./io-set.cjs');
const { isAmbient, scopeInside } = require('./lexical-scope.cjs');

// Read off `ts` once: a walk asks these of every node, and the test runner makes each read of `ts` slow.
const {
  isAsExpression, isAwaitExpression, isBinaryExpression, isBindingElement, isCallExpression, isComputedPropertyName,
  isDeleteExpression, isElementAccessExpression, isExportAssignment, isExportDeclaration, isExpressionWithTypeArguments,
  isExternalModuleReference, isHeritageClause, isIdentifier, isImportDeclaration, isImportEqualsDeclaration,
  isImportSpecifier, isImportTypeNode, isInterfaceDeclaration, isLiteralTypeNode, isMetaProperty, isNamedExports, isNamedImports, isNonNullExpression,
  isObjectBindingPattern, isParameter, isParenthesizedExpression, isPostfixUnaryExpression, isPrefixUnaryExpression,
  isPropertyAccessExpression, isQualifiedName, isSatisfiesExpression, isShorthandPropertyAssignment, isStringLiteralLike,
  isConditionalTypeNode, isIndexedAccessTypeNode, isMappedTypeNode, isParenthesizedTypeNode, isTemplateLiteralTypeNode, isTypeAssertionExpression,
  isTypeOperatorNode, isTypeReferenceNode, isUnionTypeNode,
  isTypeAliasDeclaration, isTypeNode, isTypeOfExpression, isTypeParameterDeclaration, isTypeQueryNode, isVariableDeclaration,
} = ts;

/** `utils`' shipped test support: out of scope, because loading it from a scanned file is a use. */
const TEST_SUPPORT = /^packages\/utils\/(?:src|dist)\/(?:testing\/|testing\.[jt]s$|test-helpers\.[jt]s$)/;
const TEST_SUPPORT_ENTRY = '@vibe-agent-toolkit/utils/testing';

/** The module that defines `VendoredTypeScript`, so the one that names the type it narrows. */
const NARROWS_TYPESCRIPT = 'packages/resources/src/vendored-typescript.ts';
/** The module a project's map takes TypeScript's types from, by the names {@link PUBLISHED}. */
const PUBLISHES_TYPESCRIPT = 'packages/vibe-agent-toolkit/src/authoring.ts';
/** What that module exports TypeScript's types as, the type it makes of the part a map is given, and how the names of the tests in it start: no I/O member's does. */
const PUBLISHED = { types: 'ts', narrowed: 'TsApi', tests: 'is' };
/** The members a map is given beside the tests. A list of what may be picked: any other name, `default` among them, may lead to all of TypeScript. */
const PICKED = new Set(['SyntaxKind', 'NodeFlags', 'canHaveModifiers', 'canHaveDecorators', 'getNameOfDeclaration', 'tokenToString', 'getLeadingCommentRanges', 'getTrailingCommentRanges']);
/** That module, as written and as built. */
const PUBLISHER = /^packages\/vibe-agent-toolkit\/(?:src|dist)\/authoring(?:\.[jt]s|\.d\.ts)?$/;

/** Whether `specifier`, imported by `file`, is the module that publishes TypeScript's types. */
function publishesTypeScript(specifier, file) {
  if (!specifier.startsWith('.')) return specifier === 'vibe-agent-toolkit/authoring';
  return PUBLISHER.test(path.posix.join(file, '..', specifier));
}

const isWhole = (node) => isTypeQueryNode(node) && isIdentifier(node.exprName);
const refersTo = (node, name) => isTypeReferenceNode(node) && isIdentifier(node.typeName) && node.typeName.text === name;

/** `Pick<typeof ts, 'a' | 'b'>`, of {@link PICKED} alone. @returns Its `typeof ts`, or none */
function pickedFrom(node) {
  const [whole, keys] = refersTo(node, 'Pick') && node.typeArguments !== undefined ? node.typeArguments : [];
  if (whole === undefined || keys === undefined || !isWhole(whole)) return [];
  const names = (isUnionTypeNode(keys) ? keys.types : [keys]).map((key) => (isLiteralTypeNode(key) && isStringLiteralLike(key.literal) ? key.literal.text : undefined));
  return names.every((name) => PICKED.has(name)) ? [whole] : [];
}

/** ``[K in keyof typeof ts as K extends `is${string}` ? ... : never]``, and each `(typeof ts)[K]` in it. @returns Every `typeof ts` of those forms, or none */
function mappedFrom(node) {
  if (!isMappedTypeNode(node) || node.nameType === undefined || !isConditionalTypeNode(node.nameType)) return [];
  const { typeParameter: { name: key, constraint: keys }, nameType: { checkType, extendsType, falseType } } = node;
  const isTests = isTypeOperatorNode(keys) && isWhole(keys.type) && refersTo(checkType, key.text)
    && isTemplateLiteralTypeNode(extendsType) && extendsType.head.text === PUBLISHED.tests && falseType.kind === ts.SyntaxKind.NeverKeyword;
  const inside = nodesOf(node);
  // Another parameter could take the key's name.
  if (!isTests || inside.some((each) => isTypeParameterDeclaration(each) && each !== node.typeParameter)) return [];
  const members = inside.filter((each) => isIndexedAccessTypeNode(each) && refersTo(each.indexType, key.text)).map(({ objectType }) => (isParenthesizedTypeNode(objectType) ? objectType.type : objectType));
  return [keys.type, ...members.filter(isWhole)];
}

/** Each `typeof ts` by which `source`, the module that publishes it, makes {@link PUBLISHED}'s part of it. */
function narrowingIn(source) {
  const { statements } = source;
  const isOf = (name) => (statement) => statement.name?.text === name;
  const narrowed = statements.find((statement) => isTypeAliasDeclaration(statement) && isOf(PUBLISHED.narrowed)(statement) && statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword));
  // A `Pick` that is named anywhere but where it is used is another type by that name.
  const all = nodesOf(source);
  const isOwnPick = all.filter((node) => isIdentifier(node) && node.text === 'Pick').length !== all.filter((node) => refersTo(node, 'Pick')).length;
  if (narrowed === undefined || isOwnPick) return new Set();
  return new Set(nodesOf(narrowed).flatMap((node) => [...pickedFrom(node), ...mappedFrom(node)]));
}

/** Whether `file` is part of `utils`' test support, as written or as built. */
function isTestSupport(file) {
  return TEST_SUPPORT.test(file);
}

/**
 * What an expression evaluates to, when that is something the scan follows.
 *
 * @typedef {{ is: 'process' | 'env' | 'globalThis' | 'importMeta' | 'require' | 'createdRequire' | 'createRequire' | 'getBuiltinModule' | 'commonJsModule' }
 *   | { is: 'module', kind: 'builtin' | 'package', label: string, rule: import('./io-set.cjs').MemberRule }} Origin
 */

/**
 * A use without its place.
 *
 * @typedef {readonly [kind: import('./scan-file.cjs').UseKind, member: string]} Found
 */

/**
 * What the code around an expression does with it. `whole` lets it out of sight; `followed` means
 * the caller already accounted for it; `typeof` only asks whether it exists.
 *
 * @typedef {'whole' | 'followed' | 'typeof' | 'write' | 'update'} Consumer
 */

const PROCESS = { is: 'process' };
const GLOBAL_THIS = { is: 'globalThis' };
const REQUIRE = { is: 'require' };
const CREATE_REQUIRE = { is: 'createRequire' };
const CREATED_REQUIRE = { is: 'createdRequire' };
const GET_BUILTIN_MODULE = { is: 'getBuiltinModule' };
const LOADED_BY_REQUIRE = ['load', 'require()'];
const RESOLVED_BY_META = ['load', 'import.meta.resolve()'];

/** What an undeclared name refers to. */
const AMBIENT = new Map([
  ['process', PROCESS],
  ['globalThis', GLOBAL_THIS],
  ['global', GLOBAL_THIS],
  ['require', REQUIRE],
  ['module', { is: 'commonJsModule' }],
]);

/** The module `specifier` names, when it is judged by member; a wholly pure or I/O module is not followed. */
function moduleOrigin(specifier) {
  if (specifier.startsWith('.')) return undefined;
  const { table, name, rule } = classifyModule(specifier);
  if (rule === undefined || typeof rule === 'string') return undefined;
  if (table === 'packages') return { is: 'module', kind: 'package', label: name, rule };
  return name === 'process' ? PROCESS : { is: 'module', kind: 'builtin', label: `node:${name}`, rule };
}

function processMember(name) {
  if (name === 'env') return { origin: { is: 'env' } };
  const { rule } = classifyModule('node:process');
  if (!memberDoesIo(rule, name)) return {};
  const found = ['process', name];
  return name === 'getBuiltinModule' ? { found, origin: GET_BUILTIN_MODULE } : { found };
}

function globalMember(name) {
  const origin = name === 'process' || name === 'global' || name === 'globalThis' ? AMBIENT.get(name) : undefined;
  if (origin !== undefined) return { origin };
  return IO_SET.globals.includes(name) ? { found: ['global', name] } : {};
}

function moduleMember(origin, name) {
  if (name === 'default') return { origin };
  if (!memberDoesIo(origin.rule, name)) return {};
  const found = [origin.kind, `${origin.label}#${name}`];
  return origin.label === 'node:module' && name === 'createRequire' ? { found, origin: CREATE_REQUIRE } : { found };
}

/**
 * Member `name` of `origin`: a use, something else to follow, or neither. A module's `default` is the module again.
 *
 * @returns {{ found?: Found, origin?: Origin }}
 */
function memberOf(origin, name) {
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
function wholeOf(origin) {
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
function literalOf({ argument }) {
  return isLiteralTypeNode(argument) && isStringLiteralLike(argument.literal) ? argument.literal.text : undefined;
}

/** The names of `a.b.c`, outermost first. */
function namesOf(name) {
  if (name === undefined) return [];
  return isIdentifier(name) ? [name.text] : [...namesOf(name.left), name.right.text];
}

/** What `name` is imported as, when an import binds it. */
function importOf(name, scope) {
  const declaration = scope.lookup(name);
  const specifier = declaration?.importedBy?.moduleSpecifier;
  if (declaration === undefined || specifier === undefined || !isStringLiteralLike(specifier)) return undefined;
  const { node: binding } = declaration;
  return { specifier: specifier.text, members: isImportSpecifier(binding) ? [(binding.propertyName ?? binding.name).text] : [] };
}

function isAccess(node) {
  return isPropertyAccessExpression(node) || isElementAccessExpression(node);
}

/** The member an access or a destructured property names, or undefined when it is computed. */
function staticName(name) {
  if (isComputedPropertyName(name)) return staticName(name.expression);
  return isIdentifier(name) || isStringLiteralLike(name) ? name.text : undefined;
}

function accessedName(node) {
  if (isPropertyAccessExpression(node)) return node.name.text;
  return isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
}

/** `node` without parentheses and `!`. A cast stays: it hides the members read through it. */
function bare(node) {
  return isParenthesizedExpression(node) || isNonNullExpression(node) ? bare(node.expression) : node;
}

function isCast(node) {
  return isAsExpression(node) || isSatisfiesExpression(node) || isTypeAssertionExpression(node);
}

function uncast(expression) {
  const node = bare(expression);
  return isCast(node) ? uncast(node.expression) : node;
}

/** Whether `node` is erased when the file runs. */
function isErased(node) {
  if (isTypeNode(node)) return !isExpressionWithTypeArguments(node);
  return (
    isInterfaceDeclaration(node) || isTypeAliasDeclaration(node) || isTypeParameterDeclaration(node) || isAmbient(node) ||
    (isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword)
  );
}

/** Whether `child` only names something in `node`: a member, a declaration, a label. `{ process }` reads it too. */
function onlyNames(node, child) {
  if (!isIdentifier(child) || isShorthandPropertyAssignment(node)) return false;
  const named = node;
  return named.name === child || named.propertyName === child || named.label === child;
}

/** `import.meta`, against `import.defer`, which is a way to call `import()`. */
function isImportMeta(node) {
  return isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'meta';
}

function isAssignment(operator) {
  return operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
}

/** The names an import or re-export takes; `*` is the whole module. */
function takenNames(elements) {
  if (elements.length === 0) return ['*'];
  const names = elements.filter((element) => !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text);
  return names.map((name) => (name === 'default' ? '*' : name));
}

function importedNames(clause) {
  const bindings = clause?.namedBindings;
  const named = bindings !== undefined && isNamedImports(bindings) ? takenNames(bindings.elements) : ['*'];
  return clause?.name === undefined || bindings === undefined ? named : ['*', ...named];
}

/** The walk of one file. */
class FileScan {
  found = new Map();
  /** What each declaration holds, once worked out; `undefined` while it is, so a cycle ends. */
  held = new Map();
  /** What each access, call and `await` is: asked again by every link of a chain around it. */
  origins = new Map();
  specifiers = new Set();

  constructor(file, source) {
    this.file = file;
    this.source = source;
    /** The only `typeof ts` that are no use. */
    this.narrowing = file === PUBLISHES_TYPESCRIPT ? narrowingIn(source) : new Set();
  }

  scan() {
    this.children(this.source, scopeInside(this.source, undefined));
    return { uses: [...this.found.values()], specifiers: this.specifiers };
  }

  report(found, node) {
    if (found === undefined) return;
    const [kind, member] = found;
    const key = `${kind} ${member}`;
    const line = this.source.getLineAndCharacterOfPosition(node.getStart(this.source)).line + 1;
    if (line < (this.found.get(key)?.line ?? Infinity)) this.found.set(key, { file: this.file, kind, member, line });
  }

  /** Report `origin` when `consumer` lets it out of sight. */
  release(origin, consumer, node) {
    if (origin !== undefined && consumer !== 'followed' && consumer !== 'typeof') this.report(wholeOf(origin), node);
  }

  // What an expression is.

  originOf(expression, scope) {
    const node = bare(expression);
    if (isIdentifier(node)) {
      const declaration = scope.lookup(node.text);
      return declaration === undefined ? AMBIENT.get(node.text) : this.heldBy(declaration);
    }
    if (isImportMeta(node)) return { is: 'importMeta' };
    if (!this.origins.has(node)) this.origins.set(node, this.resultOf(node, scope));
    return this.origins.get(node);
  }

  resultOf(node, scope) {
    if (isAccess(node)) {
      const [base, name] = [this.baseOf(node, scope), accessedName(node)];
      return base === undefined || name === undefined ? undefined : memberOf(base, name).origin;
    }
    if (isAwaitExpression(node)) return this.awaited(node, scope);
    return isCallExpression(node) ? this.returned(node, scope) : undefined;
  }

  /** What `node` reads a member of. A cast hides what it is around, except `globalThis`. */
  baseOf(node, scope) {
    const origin = this.originOf(node.expression, scope);
    if (origin !== undefined || !isCast(bare(node.expression))) return origin;
    return this.originOf(uncast(node.expression), scope) === GLOBAL_THIS ? GLOBAL_THIS : undefined;
  }

  /** Whether `node` is a `const` made with `Symbol.for('vat....')`: another key can name a library's own I/O object. */
  isOwnSymbol(node, scope) {
    const declaration = isIdentifier(node) ? scope.lookup(node.text) : undefined;
    if (declaration?.isConst !== true || !isVariableDeclaration(declaration.node)) return false;
    const { initializer } = declaration.node;
    if (initializer === undefined || !isCallExpression(initializer) || !isPropertyAccessExpression(initializer.expression)) return false;
    const { expression: owner, name } = initializer.expression;
    const [key] = initializer.arguments;
    return isIdentifier(owner) && owner.text === 'Symbol' && declaration.scope.lookup('Symbol') === undefined
      && name.text === 'for' && key !== undefined && isStringLiteralLike(key) && key.text.startsWith('vat.');
  }

  /** What `await import('x')` gives. */
  awaited(node, scope) {
    const call = bare(node.expression);
    const load = isCallExpression(call) ? this.loadOf(call, scope) : undefined;
    return load?.by === 'import()' && load.specifier !== undefined ? moduleOrigin(load.specifier) : undefined;
  }

  /** What a call returns: a module, or a `require` of its own. A promise of a module is neither. */
  returned(call, scope) {
    const load = this.loadOf(call, scope);
    if (load !== undefined) return load.by === 'import()' || load.specifier === undefined ? undefined : moduleOrigin(load.specifier);
    return this.originOf(call.expression, scope) === CREATE_REQUIRE ? CREATED_REQUIRE : undefined;
  }

  heldBy(declaration) {
    const { node } = declaration;
    if (this.held.has(node)) return this.held.get(node);
    this.held.set(node, undefined);
    const origin = declaration.importedBy === undefined ? this.assigned(declaration) : this.imported(node, declaration.importedBy);
    if (origin !== undefined) this.held.set(node, origin);
    return origin;
  }

  imported(binding, statement) {
    const specifier = loadedSpecifier(statement);
    const module = specifier === undefined ? undefined : moduleOrigin(specifier);
    if (module === undefined || !isImportSpecifier(binding)) return module;
    return memberOf(module, (binding.propertyName ?? binding.name).text).origin;
  }

  /**
   * What a `const` or an `import x = require()` holds. Only a module and a made `require` are
   * followed under a new name: `const p = process` is a use of its own.
   */
  assigned({ node, isConst, scope }) {
    if (isImportEqualsDeclaration(node)) return this.requiredBy(node);
    if (!isConst || !isVariableDeclaration(node) || !isIdentifier(node.name) || node.initializer === undefined) return undefined;
    const origin = this.originOf(node.initializer, scope);
    return origin?.is === 'module' || origin?.is === 'createdRequire' ? origin : undefined;
  }

  requiredBy({ moduleReference }) {
    return isExternalModuleReference(moduleReference) && isStringLiteralLike(moduleReference.expression)
      ? moduleOrigin(moduleReference.expression.text)
      : undefined;
  }

  loadOf(call, scope) {
    const callee = bare(call.expression);
    const by = this.loaderOf(callee, scope);
    const [argument] = call.arguments;
    return by && { by, specifier: argument !== undefined && isStringLiteralLike(argument) ? argument.text : undefined };
  }

  loaderOf(callee, scope) {
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (isMetaProperty(callee) && callee.keywordToken === ts.SyntaxKind.ImportKeyword && !isImportMeta(callee))) return 'import()';
    const origin = this.originOf(callee, scope);
    if (origin === REQUIRE || origin === CREATED_REQUIRE) return LOADED_BY_REQUIRE[1];
    return origin === GET_BUILTIN_MODULE ? 'process.getBuiltinModule()' : undefined;
  }

  // The walk.

  children(node, scope) {
    ts.forEachChild(node, (child) => {
      if (!onlyNames(node, child)) this.visit(child, scope, 'whole');
    });
  }

  visit(node, outer, consumer) {
    if (isErased(node)) {
      this.erased(node, outer);
      return;
    }
    if (this.moduleSyntax(node, outer) || this.expression(node, outer, consumer) || this.operator(node, outer)) return;
    if (isVariableDeclaration(node) || isParameter(node) || isBindingElement(node)) this.declaration(node, outer);
    else this.children(node, scopeInside(node, outer));
  }

  /** Report each type under `node` that is the whole TypeScript module's, or one of its I/O members'. */
  erased(node, scope) {
    if (this.file === NARROWS_TYPESCRIPT) return;
    if (isTypeQueryNode(node) && !this.narrowing.has(node)) this.typeQuery(node, scope);
    else if (isImportTypeNode(node) && node.isTypeOf) this.moduleType(literalOf(node), namesOf(node.qualifier), node);
    ts.forEachChild(node, (child) => this.erased(child, scope));
  }

  typeQuery(node, scope) {
    const [root = '', ...members] = namesOf(node.exprName);
    const imported = importOf(root, scope);
    this.moduleType(imported?.specifier, [...(imported?.members ?? []), ...members], node);
  }

  /** Report a type that leaves the file, or enters it by `import x =`: anything of the vendored copy, or the package's own type or I/O member. */
  typeRoute({ specifier, members }, node) {
    if (this.file !== NARROWS_TYPESCRIPT) this.moduleType(specifier, isVendoredTypeScript(specifier, this.file) ? [] : members, node);
  }

  /** The type of `members` of the module `specifier` names, when that module is TypeScript. */
  moduleType(specifier, members, node) {
    if (specifier === undefined) return;
    const published = publishesTypeScript(specifier, this.file) && (members.length === 0 || members[0] === PUBLISHED.types);
    if (!published && !isTypeScript(specifier, this.file)) return;
    const name = members.slice(published ? 1 : 0).find((member) => member !== 'default');
    const origin = moduleOrigin('typescript');
    if (origin !== undefined) this.report(name === undefined ? wholeOf(origin) : memberOf(origin, name).found, node);
  }

  /** An import, an export or an `import x =`. @returns Whether `node` was one */
  moduleSyntax(node, scope) {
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

  localExported(name, scope, node) {
    const imported = importOf(name, scope);
    if (imported !== undefined) this.typeRoute(imported, node);
  }

  exported(node, scope) {
    const elements = node.exportClause !== undefined && isNamedExports(node.exportClause) ? node.exportClause.elements : undefined;
    if (node.moduleSpecifier === undefined && !node.isTypeOnly) {
      for (const { isTypeOnly, propertyName, name } of elements ?? []) if (!isTypeOnly) this.visit(propertyName ?? name, scope, 'whole');
    }
    this.typesExported(node, elements, scope);
    this.reexported(node, elements);
  }

  /** TypeScript's type leaving the file by an export declaration, marked `type` or not. */
  typesExported(node, elements, scope) {
    const { moduleSpecifier } = node;
    const names = elements?.map(({ propertyName, name }) => (propertyName ?? name).text);
    if (moduleSpecifier === undefined) {
      for (const { propertyName, name } of elements ?? []) {
        const publishes = this.file === PUBLISHES_TYPESCRIPT && propertyName === undefined && name.text === PUBLISHED.types;
        if (!publishes) this.localExported((propertyName ?? name).text, scope, node);
      }
    } else if (isStringLiteralLike(moduleSpecifier)) {
      const { text: specifier } = moduleSpecifier;
      for (const members of names?.map((name) => [name]) ?? [[]]) this.typeRoute({ specifier, members }, node);
    }
  }

  reexported(node, elements) {
    const specifier = loadedSpecifier(node);
    if (specifier === undefined) return;
    const names = elements === undefined ? ['*'] : takenNames(elements);
    this.take(specifier, names, node);
    const origin = moduleOrigin(specifier);
    if (origin === undefined) return;
    for (const name of names) this.release(name === '*' ? origin : memberOf(origin, name).origin, 'whole', node);
  }

  importEquals(node, scope) {
    const reference = node.moduleReference;
    if (isExternalModuleReference(reference) && isStringLiteralLike(reference.expression)) {
      this.typeRoute({ specifier: reference.expression.text, members: [] }, node);
    }
    if (node.isTypeOnly) return;
    if (!isExternalModuleReference(reference)) {
      let root = reference;
      while (isQualifiedName(root)) root = root.left;
      this.visit(root, scope, 'whole');
    } else if (isStringLiteralLike(reference.expression)) this.take(reference.expression.text, ['*'], node);
  }

  /** Record that `specifier` is loaded for `names`, and the uses that alone makes. */
  take(specifier, names, node) {
    const target = specifier.startsWith('.') ? path.posix.join(this.file, '..', specifier) : specifier;
    if (target === TEST_SUPPORT_ENTRY || isTestSupport(target)) this.report(['load', TEST_SUPPORT_LOAD], node);
    if (specifier.startsWith('.')) return;
    this.specifiers.add(specifier);
    const { table, name, rule } = classifyModule(specifier);
    const origin = moduleOrigin(specifier);
    for (const taken of names) {
      if (rule === 'io') this.report(table === 'packages' ? ['package', name] : ['builtin', `node:${name}#${taken}`], node);
      else if (origin !== undefined && taken !== '*') this.report(memberOf(origin, taken).found, node);
    }
  }

  /** An expression that can be, or lead to, an {@link Origin}. @returns Whether `node` was one */
  expression(node, scope, consumer) {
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

  identifier(node, scope, consumer) {
    if (consumer !== 'typeof' && IO_SET.globals.includes(node.text) && scope.lookup(node.text) === undefined) this.report(['global', node.text], node);
    this.release(this.originOf(node, scope), consumer, node);
  }

  access(node, scope, consumer) {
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
  followed(expression, scope) {
    const node = bare(expression);
    if (isCast(node)) {
      this.erased(node.type, scope);
      this.followed(node.expression, scope);
    }
    else {this.visit(node, scope, 'followed');}
  }

  call(node, scope, consumer) {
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
  operator(node, scope) {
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

  declaration(node, scope) {
    if (node.initializer !== undefined) this.initialized(node.name, node.initializer, node, scope);
    if (isParameter(node)) for (const modifier of node.modifiers ?? []) this.visit(modifier, scope, 'whole');
    this.children(node.name, scope);
    if (!isBindingElement(node)) {
      if (node.type !== undefined) this.erased(node.type, scope);
    } else if (node.propertyName !== undefined && isComputedPropertyName(node.propertyName)) this.visit(node.propertyName, scope, 'whole');
  }

  initialized(name, initializer, node, scope) {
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
  isFollowedAs(name, node, scope) {
    const declaration = scope.lookup(name);
    return declaration?.node === node && this.heldBy(declaration) !== undefined;
  }

  destructured(origin, pattern) {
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

/**
 * Scan one file.
 *
 * @param file - Repo-relative, forward slashes
 * @param source - Its text, parsed by `parse` or `sourceOf` of `typescript-ast.cjs`
 */
function scanFile(file, source) {
  return new FileScan(file, source).scan();
}

module.exports = { isTestSupport, scanFile };
