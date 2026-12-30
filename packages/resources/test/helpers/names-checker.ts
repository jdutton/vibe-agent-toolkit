/**
 * What a map is told of each name, against what TypeScript's type checker finds for it. It calls no function the lookup
 * calls: what a declaration means, and where a type-only import may stand, are written out here again.
 */

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';
import ts from 'typescript';

import { namesIn } from './names-in.js';

const K = ts.SyntaxKind;
const [VALUE, TYPE, NAMESPACE, ANY] = [1, 2, 4, 7];

/** What a scope can decide, by the meanings it gives. */
const MEANS: ReadonlyMap<ts.SyntaxKind, number> = new Map([
  ...[K.VariableDeclaration, K.Parameter, K.BindingElement, K.FunctionDeclaration, K.FunctionExpression].map((kind) => [kind, VALUE] as const),
  ...[K.ClassDeclaration, K.ClassExpression].map((kind) => [kind, VALUE + TYPE] as const),
  ...[K.InterfaceDeclaration, K.TypeAliasDeclaration, K.TypeParameter].map((kind) => [kind, TYPE] as const),
  ...[K.EnumDeclaration, K.ImportClause, K.ImportSpecifier, K.NamespaceImport, K.ImportEqualsDeclaration].map((kind) => [kind, ANY] as const),
  [K.ModuleDeclaration, VALUE + NAMESPACE],
]);
const isScoped = (node: ts.Node): boolean => MEANS.has(node.kind);
const has = (node: ts.Node, kind: ts.SyntaxKind): boolean => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((each) => each.kind === kind);
const isImport = (node: ts.Node): boolean => [K.ImportClause, K.ImportSpecifier, K.NamespaceImport, K.ImportEqualsDeclaration].includes(node.kind);
const isNamed = (node: ts.Node, name: ts.Node, field: 'name' | 'propertyName'): boolean => (node as { name?: ts.Node; propertyName?: ts.Node })[field] === name;

/** Whether running the statement leaves something behind. */
function isOfValue(node: ts.Statement): boolean {
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return false;
  if (ts.isModuleDeclaration(node)) return !isOfTypes(node);
  if (ts.isEnumDeclaration(node)) return !has(node, K.ConstKeyword);
  return !(ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) || has(node, K.ExportKeyword);
}
/** A namespace of types alone, declared or not, is no value. A module named by a string, and `global`, are taken for one. */
function isOfTypes({ name, body, flags }: ts.ModuleDeclaration): boolean {
  if (body === undefined || !ts.isIdentifier(name) || (flags & ts.NodeFlags.GlobalAugmentation) !== 0) return false;
  return ts.isModuleDeclaration(body) ? isOfTypes(body) : !(ts.isModuleBlock(body) && body.statements.some(isOfValue));
}
const meansOf = (node: ts.Node): number => (ts.isModuleDeclaration(node) && isOfTypes(node) ? NAMESPACE : MEANS.get(node.kind) ?? VALUE);

/** A name read of something else, whatever the checker finds there: no scope is asked. */
function isMember(name: ts.Identifier): boolean {
  const { parent } = name;
  if (name.text === 'this' || ts.isMetaProperty(parent)) return true;
  if (ts.isExportSpecifier(parent)) return parent.parent.parent.moduleSpecifier !== undefined || (parent.propertyName !== undefined && parent.name === name);
  if (isNamed(parent, name, 'propertyName')) return true;
  if (ts.isQualifiedName(parent) && parent.right === name) return true;
  let whole: ts.Node = name;
  while (ts.isQualifiedName(whole.parent)) whole = whole.parent;
  return ts.isImportTypeNode(whole.parent) || (isNamed(parent, name, 'name') && !isScoped(parent) && !ts.isShorthandPropertyAssignment(parent));
}

function isTypeOnly(node: ts.Node): boolean {
  if (ts.isImportSpecifier(node)) return node.isTypeOnly || isTypeOnly(node.parent.parent);
  if (ts.isNamespaceImport(node)) return isTypeOnly(node.parent);
  return (ts.isImportClause(node) || ts.isImportEqualsDeclaration(node)) && node.isTypeOnly;
}
const isDeclared = (node: ts.Node): boolean => ts.findAncestor(node, (each) => (ts.isSourceFile(each) ? each.isDeclarationFile : has(each, K.DeclareKeyword))) !== undefined;
/** Whether this value is read when the program runs. */
function isRead(name: ts.Identifier): boolean {
  if (isDeclared(name)) return false;
  let holder: ts.Node = name.parent;
  while (ts.isPropertyAccessExpression(holder) || ts.isExpressionWithTypeArguments(holder)) holder = holder.parent;
  if (ts.isTypeQueryNode(holder)) return false;
  if (ts.isHeritageClause(holder)) return holder.token === K.ExtendsKeyword && !ts.isInterfaceDeclaration(holder.parent);
  if (!ts.isComputedPropertyName(holder)) return true;
  const { parent: member } = holder;
  return !(ts.isInterfaceDeclaration(member.parent) || ts.isTypeLiteralNode(member.parent) || has(member, K.AbstractKeyword));
}

/** Whether `declared` stands in the body of a function whose parameters or name hold `name`: the checker finds it there, the program cannot. */
function isInBody(declared: ts.Node, name: ts.Node): boolean {
  let inner = name;
  return ts.findAncestor(name.parent, (holder) => {
    const { body, parameters } = holder as { body?: ts.Node; parameters?: unknown };
    const isIn = body !== undefined && parameters !== undefined && inner !== body && declared.pos >= body.pos && declared.end <= body.end;
    inner = holder;
    return isIn;
  }) !== undefined;
}

const keyOf = (nodes: readonly ts.Node[]): string => nodes.map(({ kind, pos, end }) => `${String(K[kind])}:${String(pos)}:${String(end)}`).toSorted((a, b) => (a < b ? -1 : 1)).join(',');
const placeOf = ({ pos, end }: ts.Node): string => `${String(pos)} ${String(end)}`;

/** Why the two may differ, and rightly. */
export type SetApart =
  /** An import without the meaning this use needs, which only the file it comes from tells. */
  | 'undecided'
  /** A type-only import, which the checker answers with and then reports as an error. */
  | 'erased'
  /** {@link isInBody} */
  | 'body'
  /** `module.exports.a = 1`, which the checker reads as a declaration in JavaScript. */
  | 'assigned';
export interface Compared {
  names: number;
  readonly apart: Record<SetApart, number>;
  /** Each name of which they differ for no such reason. */
  readonly faults: string[];
}

export const nothingCompared = (): Compared => ({ names: 0, apart: { undecided: 0, erased: 0, body: 0, assigned: 0 }, faults: [] });

/** Adds to `sum` what the two say of each name in `file`, which `checker` has. */
export function compareFile(sum: Compared, checker: ts.TypeChecker, file: ts.SourceFile, kind: TsKind): void {
  const { names, all } = namesIn(kind, file.text);
  const theirs = new Map<string, ts.Identifier>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) theirs.set(placeOf(node), node);
    ts.forEachChild(node, visit);
  };
  visit(file);

  const symbolOf = (name: ts.Identifier): ts.Symbol | undefined => {
    if (ts.isShorthandPropertyAssignment(name.parent) && name.parent.name === name) return checker.getShorthandAssignmentValueSymbol(name.parent);
    return ts.isExportSpecifier(name.parent) ? checker.getExportSpecifierLocalTargetSymbol(name.parent) : checker.getSymbolAtLocation(name);
  };
  const lacks = (given: ts.Node, bits: number): boolean => {
    const alias = checker.getSymbolAtLocation(theirs.get(placeOf((given as ts.ImportSpecifier).name)) as ts.Identifier);
    if (alias === undefined || (alias.flags & ts.SymbolFlags.Alias) === 0) return false;
    const wanted = new Map([[VALUE, ts.SymbolFlags.Value], [TYPE, ts.SymbolFlags.Type], [NAMESPACE, ts.SymbolFlags.Namespace]]).get(bits) ?? ~0;
    return (checker.getAliasedSymbol(alias).flags & wanted) === 0;
  };
  const whyApart = (name: ts.Identifier, got: readonly ts.Node[], kept: readonly ts.Node[], bits: number): SetApart | undefined => {
    const run = kept.filter((each) => !isTypeOnly(each));
    if (kept.some((each) => isInBody(each, name)) && !got.some((each) => isInBody(each, name))) return 'body';
    if (bits === VALUE && isRead(name) && run.length < kept.length && keyOf(run) === keyOf(got)) return 'erased';
    if (got.length > 0 && got.every((each) => isImport(each) && lacks(each, bits))) return 'undecided';
    return got.length === 0 && !kept.some(isScoped) ? 'assigned' : undefined;
  };
  const compareName = (asked: ts.Identifier): void => {
    const name = theirs.get(placeOf(asked)) as ts.Identifier;
    const got = names.declarationsOf(asked);
    const found = (symbolOf(name)?.declarations ?? []).filter((each) => each.getSourceFile() === file && each.kind !== K.SourceFile && each.kind !== K.Identifier && (each.flags & ts.NodeFlags.JSDoc) === 0);
    const fault = (why: string, against: readonly ts.Node[]): void => {
      sum.faults.push(`${name.text} ${why} at ${file.fileName}:${String(file.getLineAndCharacterOfPosition(name.getStart(file)).line + 1)}: ${got === null ? 'null' : keyOf(got)}, not ${keyOf(against)}`);
    };
    sum.names += 1;
    if (got === null) {
      if (!isMember(name) && found.some(isScoped)) fault('has no answer', found);
      return;
    }
    if (isMember(name)) {
      fault('is a member with an answer', found);
      return;
    }
    if (names.globalStatus(asked) === 'hidden' && !found.some(isScoped)) fault('is called hidden', found);
    const declares = isScoped(name.parent) && isNamed(name.parent, name, 'name');
    const bits = declares ? meansOf(name.parent) : (ts as unknown as { getMeaningFromLocation: (node: ts.Node) => number }).getMeaningFromLocation(name);
    const kept = found.filter((each) => (meansOf(each) & bits) !== 0 && (!declares || isScoped(each)));
    if (keyOf(kept) === keyOf(got)) return;
    const why = declares ? undefined : whyApart(name, got, kept, bits);
    if (why === undefined) fault('differs', kept);
    else sum.apart[why] += 1;
  };
  // A name the parser made up, where the text has none, is empty.
  for (const each of all) if (each.end > each.pos) compareName(each);
}

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
  noLib: true, allowJs: true, types: [], allowImportingTsExtensions: true, noEmit: true,
};
const NAMED: Readonly<Record<TsKind, string>> = { ts: 'vat.ts', tsx: 'vat.tsx', dts: 'vat.d.ts', js: 'vat.js' };

type Parsed = ReadonlyMap<string, ts.SourceFile>;
export const parsedOf = (files: Readonly<Record<string, string>>): Parsed => new Map(Object.entries(files).map(([name, text]) => [`/${name}`, ts.createSourceFile(`/${name}`, text, { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseForTypeErrors }, true)]));

/** The files of a program that is only text, with the imports between them resolved and no library. */
export const programOf = (files: Readonly<Record<string, string>>): ts.Program => programFrom(parsedOf(files));
export function programFrom(parsed: Parsed, options: ts.CompilerOptions = OPTIONS, writeFile: ts.WriteFileCallback = () => undefined): ts.Program {
  return ts.createProgram({
    rootNames: [...parsed.keys()], options,
    host: {
      getSourceFile: (name) => parsed.get(name), getDefaultLibFileName: () => '/lib.d.ts', writeFile, getCurrentDirectory: () => '/', getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true, getNewLine: () => '\n', fileExists: (name) => parsed.has(name), readFile: () => undefined,
    },
  });
}

/** One file, with nothing it imports. */
export function compareText(sum: Compared, kind: TsKind, text: string): void {
  const program = programOf({ [NAMED[kind]]: text });
  compareFile(sum, program.getTypeChecker(), program.getSourceFile(`/${NAMED[kind]}`) as ts.SourceFile, kind);
}
