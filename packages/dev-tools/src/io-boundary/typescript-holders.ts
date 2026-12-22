/**
 * Which declarations say they hold the TypeScript compiler API, by their annotations: {@link TypeScriptHolders}.
 *
 * By syntax, with no checker. An annotation says so when it is `typeof` a whole import of the
 * vendored copy or of the `typescript` package, or is built from that by an alias, `Readonly`,
 * `Partial`, `Promise`, an intersection, or a union with `undefined` or `null`. Aliases, interfaces,
 * functions and classes are found at the top level of their file, and through relative imports and
 * re-exports. Anything else is not proven, and `scan.ts` reports what is handed to it.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import ts from 'typescript';

import { sourceOf } from '../typescript-ast.js';

import { importsOf, passedOnBy } from './re-exports.js';

/** VAT's vendored copy of the `typescript` package, as written and as built. */
const VENDORED_TYPESCRIPT = /^packages\/resources\/(?:src|dist)\/vendor\/typescript\.cjs$/;

/** The compiler API itself, or a promise of it. */
export type Held = 'module' | 'promise';

/** What each member of an object holds, by name; a private one with its `#`. */
export type HeldFields = ReadonlyMap<string, Held>;

/** A declaration at the top level of `file`. */
interface Declared {
  readonly file: string;
  readonly node: ts.Node;
}

const NO_FIELDS: HeldFields = new Map();
/** Mapped types that keep every member. */
const KEEPS_MEMBERS: ReadonlySet<string> = new Set(['Readonly', 'Partial', 'Required', 'NonNullable']);

/** @returns Whether `path` (repo-relative) is the vendored TypeScript */
export function isVendoredTypeScript(path: string): boolean {
  return VENDORED_TYPESCRIPT.test(path);
}

function isNothing(node: ts.TypeNode): boolean {
  return node.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isLiteralTypeNode(node) && node.literal.kind === ts.SyntaxKind.NullKeyword);
}

/** The top-level declarations of `source` by name: a type's for `types`, else a value's. A later one wins: an overload's body. */
function declarationsOf(source: ts.SourceFile, types: boolean): ReadonlyMap<string, ts.Node> {
  const found = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    const isType = ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement);
    if (ts.isClassDeclaration(statement) || (types ? isType : ts.isFunctionDeclaration(statement))) {
      found.set((statement as { readonly name?: ts.Identifier }).name?.text ?? 'default', statement);
    } else if (!types && ts.isVariableStatement(statement)) {
      for (const each of statement.declarationList.declarations) if (ts.isIdentifier(each.name)) found.set(each.name.text, each);
    }
  }
  return found;
}

/** The parameters of what a declaration lets a caller call or construct. */
function parametersOf(node: ts.Node): readonly ts.ParameterDeclaration[] {
  if (ts.isFunctionDeclaration(node)) return node.parameters;
  if (ts.isClassDeclaration(node)) return node.members.findLast((member) => ts.isConstructorDeclaration(member))?.parameters ?? [];
  const { initializer, type } = node as ts.VariableDeclaration;
  const isFunction = ts.isVariableDeclaration(node) && type === undefined && initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
  return isFunction ? initializer.parameters : [];
}

/** The holders among one set of sources. */
export class TypeScriptHolders {
  /** What each annotation holds, once worked out; undefined while it is, so a cycle ends. */
  private readonly held = new Map<ts.TypeNode, Held | undefined>();
  private readonly declared = new Map<string, ReadonlyMap<string, ts.Node>>();

  /** @param sources - Repo-relative path to text */
  constructor(private readonly sources: ReadonlyMap<string, string>) {}

  /** What a value annotated `type` in `file` is. */
  heldBy(type: ts.TypeNode | undefined, file: string): Held | undefined {
    if (type === undefined) return undefined;
    if (this.held.has(type)) return this.held.get(type);
    this.held.set(type, undefined);
    const held = this.workedOut(type, file);
    if (held !== undefined) this.held.set(type, held);
    return held;
  }

  /** The members that hold it, of an object annotated `type` in `file`. Inherited members are not followed. */
  fieldsOf(type: ts.TypeNode | undefined, file: string): HeldFields {
    if (type === undefined) return NO_FIELDS;
    if (ts.isTypeLiteralNode(type)) return this.membersOf(type.members, file);
    if (ts.isParenthesizedTypeNode(type)) return this.fieldsOf(type.type, file);
    if (ts.isUnionTypeNode(type)) {
      const [only, ...rest] = type.types.filter((each) => !isNothing(each));
      return rest.length === 0 ? this.fieldsOf(only, file) : NO_FIELDS;
    }
    return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? this.fieldsNamed(type.typeName.text, type.typeArguments?.[0], file) : NO_FIELDS;
  }

  private fieldsNamed(name: string, argument: ts.TypeNode | undefined, file: string): HeldFields {
    if (KEEPS_MEMBERS.has(name)) return this.fieldsOf(argument, file);
    const found = this.find(file, name, true);
    if (found === undefined) return NO_FIELDS;
    if (ts.isTypeAliasDeclaration(found.node)) return this.fieldsOf(found.node.type, found.file);
    return ts.isInterfaceDeclaration(found.node) ? this.membersOf(found.node.members, found.file) : this.fieldsOfClass(found.node as ts.ClassDeclaration, found.file);
  }

  /** The members of a class that hold it, parameter properties included. */
  fieldsOfClass(node: ts.ClassLikeDeclaration, file: string): HeldFields {
    const parameters = node.members.filter((member) => ts.isConstructorDeclaration(member)).flatMap((member) => [...member.parameters]);
    return this.membersOf([...node.members, ...parameters.filter((each) => (each.modifiers?.length ?? 0) > 0)], file);
  }

  /** What each parameter of the function or class `node`, or of the import `name` when there is no `node`, holds, in order. */
  parametersHeld(file: string, name: string, node?: ts.Node): readonly (Held | undefined)[] {
    const callee = node === undefined ? this.find(file, name, false) : { file, node };
    return callee === undefined ? [] : parametersOf(callee.node).map((each) => (each.dotDotDotToken === undefined ? this.heldBy(each.type, callee.file) : undefined));
  }

  /** What calling the function `node`, or the import `name` when there is no `node`, gives by its annotation. */
  returnedBy(file: string, name: string, node?: ts.Node): Held | undefined {
    const callee = node === undefined ? this.find(file, name, false) : { file, node };
    return callee !== undefined && ts.isFunctionDeclaration(callee.node) ? this.heldBy(callee.node.type, callee.file) : undefined;
  }

  private workedOut(type: ts.TypeNode, file: string): Held | undefined {
    if (ts.isParenthesizedTypeNode(type)) return this.heldBy(type.type, file);
    if (ts.isTypeQueryNode(type)) return ts.isIdentifier(type.exprName) && this.isWholeImport(file, type.exprName.text) ? 'module' : undefined;
    if (ts.isImportTypeNode(type)) return this.isImported(type, file) ? 'module' : undefined;
    if (ts.isIntersectionTypeNode(type)) return type.types.some((each) => this.heldBy(each, file) === 'module') ? 'module' : undefined;
    if (ts.isUnionTypeNode(type)) return this.heldByAll(type.types.filter((each) => !isNothing(each)), file);
    return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? this.named(type.typeName.text, type.typeArguments?.[0], file) : undefined;
  }

  /** What every one of `types` holds, when it is the same. */
  private heldByAll([first, ...rest]: readonly ts.TypeNode[], file: string): Held | undefined {
    const held = this.heldBy(first, file);
    return rest.every((each) => this.heldBy(each, file) === held) ? held : undefined;
  }

  private named(name: string, argument: ts.TypeNode | undefined, file: string): Held | undefined {
    if (KEEPS_MEMBERS.has(name)) return this.heldBy(argument, file);
    if (name === 'Promise') return this.heldBy(argument, file) === 'module' ? 'promise' : undefined;
    const found = this.find(file, name, true);
    return found !== undefined && ts.isTypeAliasDeclaration(found.node) ? this.heldBy(found.node.type, found.file) : undefined;
  }

  /** Whether `type` is `typeof import('...')` of TypeScript. */
  private isImported({ argument, isTypeOf, qualifier }: ts.ImportTypeNode, file: string): boolean {
    if (!isTypeOf || qualifier !== undefined || !ts.isLiteralTypeNode(argument) || !ts.isStringLiteral(argument.literal)) return false;
    return this.isTypeScript(file, argument.literal.text);
  }

  private isTypeScript(file: string, specifier: string): boolean {
    return specifier === 'typescript' || (specifier.startsWith('.') && isVendoredTypeScript(safePath.join(file, '..', specifier)));
  }

  /** Whether `name` is a default or namespace import of TypeScript in `file`. */
  private isWholeImport(file: string, name: string): boolean {
    const origin = importsOf(this.sourceAt(file)).get(name);
    return origin !== undefined && (origin.name ?? 'default') === 'default' && this.isTypeScript(file, origin.specifier);
  }

  private membersOf(members: readonly ts.Node[], file: string): HeldFields {
    const fields = new Map<string, Held>();
    for (const member of members) {
      if (!ts.isPropertySignature(member) && !ts.isPropertyDeclaration(member) && !ts.isParameter(member)) continue;
      const held = this.heldBy(member.type, file);
      if (held !== undefined && 'text' in member.name) fields.set(member.name.text, held);
    }
    return fields;
  }

  private sourceAt(file: string): ts.SourceFile {
    return sourceOf(this.sources.get(file) ?? '', file);
  }

  private declaredIn(file: string, types: boolean): ReadonlyMap<string, ts.Node> {
    const key = `${file} ${String(types)}`;
    const known = this.declared.get(key) ?? declarationsOf(this.sourceAt(file), types);
    this.declared.set(key, known);
    return known;
  }

  /** Where `name`, as `file` sees it, is declared. */
  private find(file: string, name: string, types: boolean): Declared | undefined {
    const node = this.declaredIn(file, types).get(name);
    if (node !== undefined) return { file, node };
    const origin = importsOf(this.sourceAt(file)).get(name);
    return origin === undefined ? undefined : this.exported(file, origin.specifier, origin.name ?? 'default', types, new Set());
  }

  /** Where what `specifier`, loaded from `from`, exports as `name` is declared. `seen` holds the modules asked. */
  private exported(from: string, specifier: string, name: string, types: boolean, seen: ReadonlySet<string>): Declared | undefined {
    const file = safePath.join(from, '..', specifier).replace(/\.([cm]?)js$/, '.$1ts');
    if (!specifier.startsWith('.') || !this.sources.has(file) || seen.has(file)) return undefined;
    const { names, stars } = passedOnBy(this.sourceAt(file));
    const inside = new Set([...seen, file]);
    const origin = names.get(name);
    if (origin !== undefined) return this.exported(file, origin.specifier, origin.name ?? 'default', types, inside);
    const node = names.has(name) ? this.declaredIn(file, types).get(name) : undefined;
    if (node !== undefined) return { file, node };
    return stars.map((each) => this.exported(file, each, name, types, inside)).find((each) => each !== undefined);
  }
}
