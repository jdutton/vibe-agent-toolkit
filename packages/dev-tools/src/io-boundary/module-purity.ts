/**
 * What one module of a reduce zone may not hold: an impure global, a locale-dependent or
 * code-reaching member, or state that outlives a subject. `zones.ts` runs these over every module
 * of a zone and states what they cannot see.
 *
 * Names are resolved by TypeScript's own binder over the one file, so a local called `process` is a
 * local and the global of that name is the global, whatever else the file declares.
 */

import ts from 'typescript';

import { sourceOf } from '../typescript-ast.cjs';

import { closedBy, type TypeScope } from './readonly-types.js';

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
/** The methods a regex with `g` leaves no position for: each starts at 0, or works on a copy. */
const POSITION_FREE: ReadonlySet<string> = new Set(['replace', 'replaceAll', 'matchAll', 'split']);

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
  /** Where the module's type names are looked up. */
  readonly types: TypeScope;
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

/** What a module's own text says, whatever it imports: a {@link ModuleModel} without its types. */
type BoundModule = Omit<ModuleModel, 'types'>;

/** Each parsed text bound once, as `sourceOf` parses each once: one module sits in several zones and trees. */
const bound = new WeakMap<ts.SourceFile, BoundModule>();

function bind(source: ts.SourceFile): BoundModule {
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

/**
 * @param file - The module's path, whose extension picks the language
 * @param body - Its text
 * @param imported - The file behind each specifier, for the types it imports
 * @returns `body` with every value reference bound to its declaration in the file, or to none
 */
export function moduleModel(file: string, body: string, imported: TypeScope['imported']): ModuleModel {
  const source = sourceOf(body, file);
  const module = bound.get(source) ?? bind(source);
  bound.set(source, module);
  return { ...module, types: { source, imported } };
}

/** Whether a reference to `Math` is a plain `Math.<member>` other than `random`. */
function isPureMath(node: ts.Identifier): boolean {
  return ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text !== 'random';
}

/** Why a member named `name` is refused, or undefined. */
function memberFinding(name: string): string | undefined {
  if (LOCALE_MEMBER.test(name)) return `names the locale-dependent member '${name}': two machines would store different answers for one key`;
  if (name === 'stream') return "names the option 'stream', with which a shared TextDecoder keeps bytes between subjects";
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

/** Whether `node` is written `... as const`, under any `satisfies` or parentheses. */
function isConstAsserted(node: ts.Node): boolean {
  if (ts.isAsExpression(node) && ts.isConstTypeReference(node.type)) return true;
  return (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) && isConstAsserted(node.expression);
}

/** How much of a value its declaration closes to writes: every literal in it, the outer object only, or none. */
type Closed = 'deep' | 'shallow' | 'open';

/** Whether a call is `<list>.map(<arrow with an expression body>)`: a fresh array of what the arrow makes. */
function mappedElement(call: ts.CallExpression): ts.Node | undefined {
  const [made] = call.arguments;
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'map') return undefined;
  return made !== undefined && ts.isArrowFunction(made) && !ts.isBlock(made.body) ? made.body : undefined;
}

/** Why the result of a module-level call or tagged template can hold state, or undefined. */
function callState(call: ts.CallExpression | ts.TaggedTemplateExpression, closed: Closed, types: TypeScope): string | undefined {
  const callee = ts.isCallExpression(call) ? call.expression : call.tag;
  const name = callee.getText(types.source);
  if (PRIMITIVE_CALLS.has(name)) return undefined;
  if (ts.isCallExpression(call)) {
    const [argument] = call.arguments;
    if (name === 'Object.freeze' && argument !== undefined) return heldState(argument, 'shallow', types);
    const element = closed === 'shallow' ? mappedElement(call) : undefined;
    if (element !== undefined) return heldState(element, 'open', types);
  }
  const named = ts.isPropertyAccessExpression(callee) || ts.isIdentifier(callee);
  return `the result of \`${named ? name : 'a function'}()\`, which can hold a memo`;
}

/** Why a value made while the module loads is state a subject could leave behind, or undefined. */
function heldState(expression: ts.Node, given: Closed, types: TypeScope): string | undefined {
  const closed = isConstAsserted(expression) ? 'deep' : given;
  const node = bare(expression);
  if (ts.isFunctionLike(node)) return undefined;
  if (ts.isNewExpression(node)) return `a \`new ${node.expression.getText(types.source)}\` held at module level`;
  if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) return callState(node, closed, types);
  if (ts.isClassLike(node)) return classState(node, types)[0];
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) {
    const held = ts.isArrayLiteralExpression(node) ? node.elements : node.properties;
    if (closed === 'open' && held.length === 0) return 'an empty collection, a memo in waiting';
    if (closed === 'open') return 'a literal a subject could write into; make it `as const` or annotate it with a type that is readonly all the way down';
    return ts.forEachChild(node, (child) => heldState(child, closed === 'deep' ? 'deep' : 'open', types));
  }
  return ts.forEachChild(node, (child) => heldState(child, closed, types));
}

/** Each static of a class that can hold state. */
function classState(node: ts.ClassLikeDeclaration, types: TypeScope): string[] {
  const { source } = types;
  return node.members.flatMap((member): string[] => {
    if (ts.isClassStaticBlockDeclaration(member)) return ['a class static block, which runs when the module loads'];
    if (!ts.isPropertyDeclaration(member) || !hasModifier(member, ts.SyntaxKind.StaticKeyword) || hasModifier(member, ts.SyntaxKind.DeclareKeyword)) return [];
    const name = member.name.getText(source);
    if (!hasModifier(member, ts.SyntaxKind.ReadonlyKeyword)) return [`a static \`${name}\` that is not readonly`];
    const why = member.initializer === undefined ? undefined : initializerState(member.type, member.initializer, types);
    return why === undefined ? [] : [`a static \`${name}\`: ${why}`];
  });
}

/** Why what a `new Map(...)` or `new Set(...)` was filled with is state, when its own type is readonly. */
function contentState(filled: ts.NewExpression, types: TypeScope): string | undefined {
  const [content] = filled.arguments ?? [];
  if (content === undefined) return undefined;
  const list = bare(content);
  if (isConstAsserted(content) || !ts.isArrayLiteralExpression(list)) return heldState(content, 'open', types);
  // A map takes each pair apart, so a pair is as closed as the map.
  const pairs = filled.expression.getText(types.source) === 'Map';
  return ts.forEachChild(list, (each) => heldState(each, pairs ? 'shallow' : 'open', types));
}

function initializerState(type: ts.TypeNode | undefined, initializer: ts.Node, types: TypeScope): string | undefined {
  const closed = closedBy(type, types);
  if (closed === 'deep') return undefined;
  const node = bare(initializer);
  if (closed === 'collection' && ts.isNewExpression(node) && /^(?:Map|Set)$/.test(node.expression.getText(types.source))) return contentState(node, types);
  return heldState(initializer, closed === undefined ? 'open' : 'shallow', types);
}

function variableState(statement: ts.VariableStatement, types: TypeScope): string[] {
  const { source } = types;
  const reassignable = (statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const;
  return statement.declarationList.declarations.flatMap((declaration): string[] => {
    const why = reassignable ? 'a reassignable `let` or `var`' : declaration.initializer && initializerState(declaration.type, declaration.initializer, types);
    if (why === undefined) return [];
    const holdsStandIns = /\bTsStandIns\b/.test(declaration.getText(source));
    return [`module-level state \`${declaration.name.getText(source)}\` is ${why}${holdsStandIns ? ' (a TsStandIns held across subjects)' : ''}`];
  });
}

/** Statements that only declare: they run nothing when the module loads. */
function onlyDeclares(statement: ts.Statement): boolean {
  return ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isFunctionDeclaration(statement) || ts.isEnumDeclaration(statement);
}

function statementState(statement: ts.Statement, types: TypeScope): string[] {
  if (isErased(statement) || onlyDeclares(statement)) return [];
  if (ts.isVariableStatement(statement)) return variableState(statement, types);
  if (ts.isClassDeclaration(statement)) return classState(statement, types).map((why) => `module-level state: class ${statement.name?.text ?? 'default'} has ${why}`);
  if (!ts.isExportAssignment(statement)) return ['runs a statement when the module loads; a zone module only declares'];
  const why = heldState(statement.expression, 'open', types);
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

/** Whether `node` runs once, when the module loads: no function or per-instance property around it. */
function runsAtLoad(node: ts.Node): boolean {
  if (ts.isSourceFile(node)) return true;
  if (ts.isFunctionLike(node) || (ts.isPropertyDeclaration(node) && !hasModifier(node, ts.SyntaxKind.StaticKeyword))) return false;
  return runsAtLoad(node.parent);
}

/** Whether a regex expression is handed straight to a method that leaves it no position. */
function isPositionFree(use: ts.Node, flags: string): boolean {
  let node = use;
  while (bare(node.parent) === bare(use)) node = node.parent;
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.arguments.indexOf(node as ts.Expression) !== 0 || !ts.isPropertyAccessExpression(call.expression)) return false;
  // Without `g`, a sticky `replace` or `match` starts from the position the last one left; `split` works on a copy.
  return flags.includes('g') ? POSITION_FREE.has(call.expression.name.text) : call.expression.name.text === 'split';
}

/** A module-level regex with `g` or `y` keeps `lastIndex` between calls, unless every use is {@link isPositionFree}. */
function regexFinding(node: ts.Node, model: ModuleModel): string | undefined {
  if (!ts.isRegularExpressionLiteral(node)) return undefined;
  const flags = node.text.slice(node.text.lastIndexOf('/'));
  if (!/[gy]/.test(flags) || !runsAtLoad(node) || isPositionFree(node, flags)) return undefined;
  const held = node.parent;
  if (ts.isVariableDeclaration(held) && ts.isIdentifier(held.name) && !hasModifier(held.parent.parent, ts.SyntaxKind.ExportKeyword)) {
    const symbol = model.bindingOf(held.name);
    if (model.references.every((each) => each.symbol !== symbol || isPositionFree(each.node, flags))) return undefined;
  }
  return `holds the regex ${node.text} at module level, where its position outlasts a subject; pass the constant straight to replace, replaceAll, matchAll or split, or write the regex where it is used`;
}

/** An assertion that takes a module-level constant's readonly type away. */
function castFinding(node: ts.Node, model: ModuleModel): string | undefined {
  if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) return undefined;
  const held = bare(node.expression);
  if (!ts.isIdentifier(held) || ts.isConstTypeReference(node.type) || closedBy(node.type, model.types) === 'deep') return undefined;
  const symbol = model.bindingOf(held);
  return initializerOf(symbol) !== undefined && outlives(symbol) ? `asserts the module-level \`${held.text}\` to a type that is not readonly` : undefined;
}

/** @returns The module-level mutable state of one module, and every write into something that outlives a subject */
export function stateIn(model: ModuleModel): string[] {
  const declared = model.source.statements.flatMap((statement) => statementState(statement, model.types));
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

