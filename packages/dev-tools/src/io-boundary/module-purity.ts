/**
 * What one module of a reduce zone may not hold: an impure global, a locale-dependent or
 * code-reaching member, or state that outlives a subject. `zones.ts` runs these over every module
 * of a zone and states what they cannot see.
 *
 * Names are resolved by TypeScript's own binder over the one file, so a local called `process` is a
 * local and the global of that name is the global, whatever else the file declares.
 */

import ts from 'typescript';

import { sourceOf } from '../typescript-ast.js';

/**
 * The globals a zone may name. An allowlist: a global nobody thought about is refused, and the
 * first real need adds a reviewed name. `RegExp` is off it because its statics (`RegExp.$1`) keep
 * the last match; a regex literal needs no global.
 */
const PURE_GLOBALS: ReadonlySet<string> = new Set([
  'undefined', 'arguments', 'NaN', 'Infinity', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'BigInt', 'Symbol', 'JSON', 'Math', 'Promise',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'DataView', 'ArrayBuffer', 'Uint8Array', 'TextDecoder', 'TextEncoder',
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError',
]);

/** Members that answer by the machine's locale. */
const LOCALE_MEMBER = /^(?:localeCompare|toLocale\w*)$/;
/** Members that reach code, host paths or a shared built-in from any value. */
const REACHING_MEMBERS: ReadonlySet<string> = new Set(['constructor', '__proto__', 'prototype', 'stack', 'captureStackTrace', 'prepareStackTrace', 'stackTraceLimit']);

/** Methods that write into their receiver. */
const MUTATORS: ReadonlySet<string> = new Set(['set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin']);
/** `Object` functions that write into their first argument. */
const OBJECT_WRITERS: ReadonlySet<string> = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']);
/** Calls whose result is a primitive, so it holds nothing. */
const PRIMITIVE_CALLS: ReadonlySet<string> = new Set(['JSON.stringify', 'String.fromCodePoint', 'String.raw', 'Symbol', 'Symbol.for']);
/** Array methods whose fresh result `Object.freeze` closes. */
const FRESH_ARRAY_METHODS: ReadonlySet<string> = new Set(['map', 'flatMap', 'filter', 'concat', 'slice', 'toSorted']);

/** Type names whose value can be written into. */
const WRITABLE_TYPES: ReadonlySet<string> = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Array']);
const READONLY_COLLECTIONS: ReadonlySet<string> = new Set(['ReadonlyArray', 'ReadonlyMap', 'ReadonlySet']);

/** One identifier read as a value, and what it is bound to in its own file. */
interface Reference {
  readonly node: ts.Identifier;
  /** The binding, or undefined for a global. */
  readonly symbol: ts.Symbol | undefined;
}

/** A module's tree with each value reference bound. */
export interface ModuleModel {
  readonly source: ts.SourceFile;
  /** Every node that exists at runtime: types, ambient declarations and erased imports are left out. */
  readonly nodes: readonly ts.Node[];
  readonly references: readonly Reference[];
  readonly bindingOf: (node: ts.Identifier) => ts.Symbol | undefined;
}

/** `node` without parentheses, assertions, `satisfies` and `!`. */
function bare(node: ts.Node): ts.Node {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) current = current.expression;
  return current;
}

function isAccess(node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  return ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

/** Whether nothing of `node` is emitted: a type, or a `declare`. */
function isErased(node: ts.Node): boolean {
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return true;
  if (ts.isHeritageClause(node)) return node.token === ts.SyntaxKind.ImplementsKeyword;
  if (ts.isTypeNode(node)) return !ts.isExpressionWithTypeArguments(node);
  return hasModifier(node, ts.SyntaxKind.DeclareKeyword);
}

/** Every runtime node of `source`, depth first. */
function runtimeNodes(source: ts.SourceFile): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (isErased(node)) return;
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return nodes;
}

/** Whether an identifier only names something: a declaration, a member, a label or an import. */
function isNameOnly(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return parent.name !== node;
  if (ts.isExportSpecifier(parent)) return parent.isTypeOnly || parent.parent.parent.isTypeOnly || parent.parent.parent.moduleSpecifier !== undefined || (parent.propertyName ?? parent.name) !== node;
  if (ts.isImportSpecifier(parent) || ts.isImportAttribute(parent) || ts.isMetaProperty(parent)) return true;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent) || ts.isNamespaceExport(parent)) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  return (parent as { readonly name?: ts.Node }).name === node;
}

/** Whether a declaration puts a value in this file, rather than describing one that exists elsewhere. */
function isRuntimeDeclaration(declaration: ts.Declaration): boolean {
  if (ts.isTypeOnlyImportDeclaration(declaration)) return false;
  for (let node: ts.Node | undefined = declaration; node !== undefined; node = node.parent as ts.Node | undefined) {
    if (hasModifier(node, ts.SyntaxKind.DeclareKeyword)) return false;
  }
  return true;
}

/** A checker over the one file: no library, no resolution, so only the file's own names are bound. */
function checkerOf(source: ts.SourceFile): ts.TypeChecker {
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], allowJs: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext };
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === source.fileName ? source : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === source.fileName,
    readFile: () => undefined,
  };
  return ts.createProgram([source.fileName], options, host).getTypeChecker();
}

/** @returns `body` with every value reference bound to its declaration in the file, or to none */
export function moduleModel(file: string, body: string): ModuleModel {
  const source = sourceOf(body, file);
  const checker = checkerOf(source);
  const bindingOf = (node: ts.Identifier): ts.Symbol | undefined => {
    let symbol = checker.getSymbolAtLocation(node);
    if (ts.isShorthandPropertyAssignment(node.parent)) symbol = checker.getShorthandAssignmentValueSymbol(node.parent);
    else if (ts.isExportSpecifier(node.parent)) symbol = checker.getExportSpecifierLocalTargetSymbol(node.parent);
    return symbol?.declarations?.some((declaration) => isRuntimeDeclaration(declaration)) === true ? symbol : undefined;
  };
  const nodes = runtimeNodes(source);
  const references = nodes.filter((node) => ts.isIdentifier(node)).filter((node) => !isNameOnly(node)).map((node) => ({ node, symbol: bindingOf(node) }));
  return { source, nodes, references, bindingOf };
}

/** Whether a reference to `Math` is a plain `Math.<member>` other than `random`. */
function isPureMath(node: ts.Identifier): boolean {
  return ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text !== 'random';
}

/** Why a member named `name` is refused, or undefined. */
function memberFinding(name: string): string | undefined {
  if (LOCALE_MEMBER.test(name)) return `names the locale-dependent member '${name}': two machines would store different answers for one key`;
  return REACHING_MEMBERS.has(name) ? `names the member '${name}', which reaches code, host paths or a shared built-in` : undefined;
}

/** The text of a node that can name a member: a member name, a pattern's key, or any string. */
function memberName(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isIdentifier(node)) return undefined;
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return node.text;
  if (ts.isBindingElement(parent) && (parent.propertyName ?? parent.name) === node) return node.text;
  return (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === node ? node.text : undefined;
}

/** Whether a computed key is built from text, which could spell a refused member. */
function isSpelledKey(node: ts.Node): boolean {
  if (!ts.isElementAccessExpression(node) && !ts.isComputedPropertyName(node)) return false;
  const key = bare(ts.isElementAccessExpression(node) ? node.argumentExpression : node.expression);
  if (ts.isTemplateExpression(key)) return true;
  return ts.isBinaryExpression(key) && key.operatorToken.kind === ts.SyntaxKind.PlusToken && (ts.isStringLiteralLike(bare(key.left)) || ts.isStringLiteralLike(bare(key.right)));
}

/** What a node reaches by syntax alone: a dynamic load, the module's own location, a built key. */
function syntaxFinding(node: ts.Node): string | undefined {
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return 'loads a module with import(), which the closure cannot hold';
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) return 'loads with `import x = `, which the closure cannot follow';
  if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) return 'reads import.meta, which names this machine\'s paths';
  return isSpelledKey(node) ? 'builds a member name from text, so the member cannot be read off the source' : undefined;
}

/** @returns The impure globals, refused members and dynamic loads one module names */
export function impuritiesIn({ nodes, references }: ModuleModel): string[] {
  const found: string[] = [];
  for (const { node, symbol } of references) {
    if (symbol !== undefined) continue;
    if (!PURE_GLOBALS.has(node.text)) found.push(`uses the global '${node.text}', which is not on the pure list; ask the recording handle instead`);
    else if (node.text === 'Math' && !isPureMath(node)) found.push('uses Math other than as a plain `Math.<member>`, or uses Math.random');
  }
  for (const node of nodes) {
    const name = memberName(node);
    const why = (name === undefined ? undefined : memberFinding(name)) ?? syntaxFinding(node);
    if (why !== undefined) found.push(why);
  }
  return found;
}

/** Whether a type names something its holder can write into. */
function namesWritable(node: ts.Node): boolean {
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && WRITABLE_TYPES.has(node.typeName.text)) return true;
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return ts.forEachChild(node.type, (child) => namesWritable(child)) ?? false;
  if (ts.isArrayTypeNode(node) || ts.isTupleTypeNode(node)) return true;
  return ts.forEachChild(node, (child) => namesWritable(child) || undefined) ?? false;
}

/** What an annotation closes: a readonly collection all of it, `Readonly<...>` the outer object only. */
function closedBy(type: ts.TypeNode | undefined): 'collection' | 'object' | undefined {
  if (type === undefined || namesWritable(type)) return undefined;
  if (ts.isTypeOperatorNode(type)) return type.operator === ts.SyntaxKind.ReadonlyKeyword ? 'collection' : undefined;
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return undefined;
  if (READONLY_COLLECTIONS.has(type.typeName.text)) return 'collection';
  return type.typeName.text === 'Readonly' ? 'object' : undefined;
}

/** Whether `node` is written `... as const`, under any `satisfies` or parentheses. */
function isConstAsserted(node: ts.Node): boolean {
  if (ts.isAsExpression(node) && ts.isConstTypeReference(node.type)) return true;
  return (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) && isConstAsserted(node.expression);
}

/** How much of a value its declaration closes to writes: all of it, the outer object only, or none. */
type Closed = 'deep' | 'shallow' | 'open';

/** Why a module-level call's result can hold state, or undefined. */
function callState(call: ts.CallExpression, closed: Closed, source: ts.SourceFile): string | undefined {
  const callee = call.expression.getText(source);
  if (PRIMITIVE_CALLS.has(callee)) return undefined;
  const [argument] = call.arguments;
  if (callee === 'Object.freeze' && argument !== undefined) return heldState(argument, closed === 'deep' ? 'deep' : 'shallow', source);
  if (closed !== 'open' && ts.isPropertyAccessExpression(call.expression) && FRESH_ARRAY_METHODS.has(call.expression.name.text)) return undefined;
  const named = ts.isPropertyAccessExpression(call.expression) || ts.isIdentifier(call.expression);
  return `the result of \`${named ? callee : 'a function'}()\`, which can hold a memo`;
}

/** Why a value made while the module loads is state a subject could leave behind, or undefined. */
function heldState(expression: ts.Node, given: Closed, source: ts.SourceFile): string | undefined {
  const closed = isConstAsserted(expression) ? 'deep' : given;
  const node = bare(expression);
  if (ts.isFunctionLike(node)) return undefined;
  if (ts.isNewExpression(node)) return `a \`new ${node.expression.getText(source)}\` held at module level`;
  if (ts.isCallExpression(node)) return callState(node, closed, source);
  if (ts.isClassLike(node)) return classState(node, source)[0];
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) {
    const held = ts.isArrayLiteralExpression(node) ? node.elements : node.properties;
    if (closed === 'open' && held.length === 0) return 'an empty collection, a memo in waiting';
    if (closed === 'open') return 'a literal a subject could write into; make it `as const` or annotate it readonly';
    return ts.forEachChild(node, (child) => heldState(child, closed === 'deep' ? 'deep' : 'open', source));
  }
  return ts.forEachChild(node, (child) => heldState(child, closed, source));
}

/** Each static of a class that can hold state. */
function classState(node: ts.ClassLikeDeclaration, source: ts.SourceFile): string[] {
  return node.members.flatMap((member): string[] => {
    if (ts.isClassStaticBlockDeclaration(member)) return ['a class static block, which runs when the module loads'];
    if (!ts.isPropertyDeclaration(member) || !hasModifier(member, ts.SyntaxKind.StaticKeyword) || hasModifier(member, ts.SyntaxKind.DeclareKeyword)) return [];
    const name = member.name.getText(source);
    if (!hasModifier(member, ts.SyntaxKind.ReadonlyKeyword)) return [`a static \`${name}\` that is not readonly`];
    const why = member.initializer === undefined ? undefined : initializerState(member.type, member.initializer, source);
    return why === undefined ? [] : [`a static \`${name}\`: ${why}`];
  });
}

function initializerState(type: ts.TypeNode | undefined, initializer: ts.Node, source: ts.SourceFile): string | undefined {
  const closed = closedBy(type);
  if (closed === 'collection') return undefined;
  return heldState(initializer, closed === 'object' ? 'shallow' : 'open', source);
}

function variableState(statement: ts.VariableStatement, source: ts.SourceFile): string[] {
  const reassignable = (statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const;
  return statement.declarationList.declarations.flatMap((declaration): string[] => {
    const why = reassignable ? 'a reassignable `let` or `var`' : declaration.initializer && initializerState(declaration.type, declaration.initializer, source);
    if (why === undefined) return [];
    const holdsStandIns = /\bTsStandIns\b/.test(declaration.getText(source));
    return [`module-level state \`${declaration.name.getText(source)}\` is ${why}${holdsStandIns ? ' (a TsStandIns held across subjects)' : ''}`];
  });
}

/** Statements that only declare: they run nothing when the module loads. */
function onlyDeclares(statement: ts.Statement): boolean {
  return ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isFunctionDeclaration(statement) || ts.isEnumDeclaration(statement);
}

function statementState(statement: ts.Statement, source: ts.SourceFile): string[] {
  if (isErased(statement) || onlyDeclares(statement)) return [];
  if (ts.isVariableStatement(statement)) return variableState(statement, source);
  if (ts.isClassDeclaration(statement)) return classState(statement, source).map((why) => `module-level state: class ${statement.name?.text ?? 'default'} has ${why}`);
  if (!ts.isExportAssignment(statement)) return ['runs a statement when the module loads; a zone module only declares'];
  const why = heldState(statement.expression, 'open', source);
  return why === undefined ? [] : [`module-level state: the default export is ${why}`];
}

/** Whether a binding outlives a subject: a global, an import, or a declaration of the module itself. */
function outlives(symbol: ts.Symbol | undefined): boolean {
  const declaration = symbol?.declarations?.[0];
  if (declaration === undefined) return true;
  if (ts.isImportClause(declaration) || ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)) return true;
  let owner: ts.Node = declaration;
  while (ts.isVariableDeclaration(owner) || ts.isVariableDeclarationList(owner) || ts.isVariableStatement(owner) || ts.isBindingElement(owner) || ts.isObjectBindingPattern(owner) || ts.isArrayBindingPattern(owner)) owner = owner.parent;
  if (owner === declaration) owner = declaration.parent;
  return ts.isSourceFile(owner);
}

/** The identifier an access chain starts from; through a method call too (`memo.get(k).push(v)`). */
function rootOf(expression: ts.Node): { readonly root: ts.Identifier; readonly throughCall: boolean } | undefined {
  let throughCall = false;
  let node = bare(expression);
  while (!ts.isIdentifier(node)) {
    if (isAccess(node)) node = bare(node.expression);
    else if (ts.isCallExpression(node) && isAccess(bare(node.expression))) {
      throughCall = true;
      node = bare(node.expression);
    } else return undefined;
  }
  return { root: node, throughCall };
}

function isAssignment(node: ts.Node): node is ts.BinaryExpression {
  return ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
}

/** The member targets of an assignment's left side, a destructuring pattern's included. */
function memberTargets(left: ts.Node): ts.Node[] {
  const node = bare(left);
  if (isAccess(node)) return [node];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((element) => memberTargets(element));
  if (ts.isObjectLiteralExpression(node)) return node.properties.flatMap((property) => memberTargets(property));
  if (ts.isPropertyAssignment(node)) return memberTargets(node.initializer);
  if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) return memberTargets(node.expression);
  return isAssignment(node) ? memberTargets(node.left) : [];
}

/** What a call writes into: a mutating method's receiver, or an `Object` writer's first argument. */
function callTargets(node: ts.CallExpression): ts.Node[] {
  const callee = bare(node.expression);
  if (!isAccess(callee)) return [];
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : (ts.isStringLiteralLike(callee.argumentExpression) && callee.argumentExpression.text) || '';
  const receiver = bare(callee.expression);
  if (ts.isIdentifier(receiver) && receiver.text === 'Object' && OBJECT_WRITERS.has(name)) return node.arguments.slice(0, 1);
  return MUTATORS.has(name) ? [callee.expression] : [];
}

/** Every expression `node` writes into. */
function writeTargets(node: ts.Node): ts.Node[] {
  if (isAssignment(node)) return memberTargets(node.left);
  if (ts.isDeleteExpression(node)) return memberTargets(node.expression);
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) return memberTargets(node.operand);
  if (ts.isForInStatement(node) || ts.isForOfStatement(node)) return memberTargets(node.initializer);
  return ts.isCallExpression(node) ? callTargets(node) : [];
}

/** The initializer of the constant a symbol names, or undefined. */
function initializerOf(symbol: ts.Symbol | undefined): ts.Node | undefined {
  const declaration = symbol?.valueDeclaration;
  return declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined ? bare(declaration.initializer) : undefined;
}

/** A write into something that outlives the subject, whatever its type claims. */
function writeFinding(target: ts.Node, model: ModuleModel): string | undefined {
  const found = rootOf(target);
  if (found === undefined) return undefined;
  const symbol = model.bindingOf(found.root);
  if (!outlives(symbol) || (found.throughCall && initializerOf(symbol) === undefined)) return undefined;
  return `writes into \`${found.root.text}\`, which outlives the subject`;
}

/** Whether a regex literal has the `g` or `y` flag. */
function keepsPosition(regex: ts.RegularExpressionLiteral): boolean {
  return /[gy]/.test(regex.text.slice(regex.text.lastIndexOf('/')));
}

/** A regex constant with `g` or `y` keeps `lastIndex` between calls of `test` and `exec`. */
function regexFinding(node: ts.Node, model: ModuleModel): string | undefined {
  if (!ts.isPropertyAccessExpression(node) || !['test', 'exec'].includes(node.name.text)) return undefined;
  const receiver = bare(node.expression);
  if (!ts.isIdentifier(receiver)) return undefined;
  const symbol = model.bindingOf(receiver);
  const init = initializerOf(symbol);
  return init !== undefined && outlives(symbol) && ts.isRegularExpressionLiteral(init) && keepsPosition(init)
    ? `calls \`${receiver.text}.${node.name.text}\` on a module-level regex with \`g\` or \`y\`, which keeps its position between subjects`
    : undefined;
}

/** An assertion that takes a module-level constant's readonly type away. */
function castFinding(node: ts.Node, model: ModuleModel): string | undefined {
  if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) return undefined;
  const held = bare(node.expression);
  if (!ts.isIdentifier(held) || ts.isConstTypeReference(node.type) || closedBy(node.type) !== undefined) return undefined;
  const symbol = model.bindingOf(held);
  return initializerOf(symbol) !== undefined && outlives(symbol) ? `asserts the module-level \`${held.text}\` to a type that is not readonly` : undefined;
}

/** @returns The module-level mutable state of one module, and every write into something that outlives a subject */
export function stateIn(model: ModuleModel): string[] {
  const declared = model.source.statements.flatMap((statement) => statementState(statement, model.source));
  const written = model.nodes.flatMap((node) => [
    ...writeTargets(node).map((target) => writeFinding(target, model)),
    regexFinding(node, model),
    castFinding(node, model),
  ]).filter((why): why is string => why !== undefined);
  return [...declared, ...written];
}

/** @returns Whether `source` declares and exports a function called `name` */
export function exportsFunction(source: ts.SourceFile, name: string): boolean {
  return source.statements.some((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name && hasModifier(statement, ts.SyntaxKind.ExportKeyword));
}

/** @returns Whether the binding `name` is used other than by calling it: a second name for the function it holds */
export function usesOtherThanCalls(model: ModuleModel, name: string): boolean {
  return model.references.some(({ node, symbol }) => symbol !== undefined && node.text === name && !(ts.isCallExpression(node.parent) && node.parent.expression === node));
}

