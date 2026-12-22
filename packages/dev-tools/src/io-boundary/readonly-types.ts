/**
 * Whether an annotation proves a constant readonly all the way down, for the module-level state
 * rule in `module-purity.ts`: {@link closedBy}.
 *
 * The proof is by syntax. Interfaces and aliases are followed in their own file and through a named
 * type import. Anything else (a generic, a conditional type, an intersection's odd member, a
 * package's type) is not proven, so the caller judges the value itself: the safe side.
 *
 * What it cannot see: a value typed readonly that something else still holds as writable
 * (`const HELD: readonly number[] = SHARED`), and a later write through a type that dropped a
 * property's `readonly`, which TypeScript allows.
 */

import ts from 'typescript';

/** A file whose types can be looked up, and the files its imports lead to. */
export interface TypeScope {
  readonly source: ts.SourceFile;
  /** The file behind a specifier, or undefined when it is not one of the sources. */
  readonly imported: (specifier: string) => TypeScope | undefined;
}

/**
 * How much of a value its annotation closes: all of it (`deep`), a readonly collection whose
 * elements are not proven (`collection`), or the outer object alone (`object`).
 */
export type TypeClosure = 'deep' | 'collection' | 'object';

const READONLY_COLLECTIONS: ReadonlySet<string> = new Set(['ReadonlyArray', 'ReadonlyMap', 'ReadonlySet']);
/** `TextDecoder` keeps bytes only under its `stream` option, which `module-purity.ts` refuses. */
const STATELESS_INSTANCE = /^InstanceType<typeof TextDecoder>$/;
/** Schemas whose inferred type is a primitive, whatever is chained to them. */
const ZOD_PRIMITIVE = /^z\s*\.(?:enum|string|number|boolean|literal|null)\(/;
const PRIMITIVES: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.StringKeyword, ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.BooleanKeyword, ts.SyntaxKind.BigIntKeyword,
  ts.SyntaxKind.SymbolKeyword, ts.SyntaxKind.UndefinedKeyword, ts.SyntaxKind.NeverKeyword, ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.LiteralType, ts.SyntaxKind.TemplateLiteralType,
]);

type NamedType = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;

/** A type in the file that spells it. `seen` holds the declarations being proven, so a type may name itself. */
interface Place { readonly scope: TypeScope; readonly seen: ReadonlySet<ts.Node> }

function isReadonly(node: ts.PropertySignature | ts.IndexSignatureDeclaration): boolean {
  return node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ReadonlyKeyword) ?? false;
}

/** Where a named import of `name` comes from, and what it is called there. */
function importOf(name: string, { source, imported }: TypeScope): { readonly scope: TypeScope; readonly name: string } | undefined {
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    const element = bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements.find((each) => each.name.text === name) : undefined;
    if (element === undefined) continue;
    const scope = imported(((statement as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral).text);
    return scope && { scope, name: (element.propertyName ?? element.name).text };
  }
  return undefined;
}

/** Every declaration of the type `name`, with the file that holds them. */
function declarationsOf(name: string, scope: TypeScope): { readonly scope: TypeScope; readonly found: readonly NamedType[] } {
  const found = scope.source.statements.filter((each): each is NamedType => (ts.isInterfaceDeclaration(each) || ts.isTypeAliasDeclaration(each)) && each.name.text === name);
  const origin = found.length === 0 ? importOf(name, scope) : undefined;
  return origin === undefined ? { scope, found } : declarationsOf(origin.name, origin.scope);
}

/** Whether `z.infer<typeof schema>` is a primitive: the schema is a constant of this file built from one. */
function infersPrimitive(node: ts.TypeReferenceNode, { source }: TypeScope): boolean {
  const schema = /^z\.infer<typeof (\w+)>$/.exec(node.getText(source))?.[1];
  return source.statements.some((statement) => ts.isVariableStatement(statement) && statement.declarationList.declarations.some(({ name, initializer }) =>
    ts.isIdentifier(name) && name.text === schema && initializer !== undefined && ZOD_PRIMITIVE.test(initializer.getText(source))));
}

/** Whether every member is a proven property, `readonly` unless `Readonly<...>` already makes it so. */
function membersProven(members: ts.NodeArray<ts.TypeElement>, place: Place, madeReadonly: boolean): boolean {
  return members.every((member) => (ts.isPropertySignature(member) || ts.isIndexSignatureDeclaration(member))
    && (madeReadonly || isReadonly(member)) && member.type !== undefined && proven(member.type, place));
}

function declarationProven(node: NamedType, place: Place, madeReadonly: boolean): boolean {
  if (place.seen.has(node)) return true;
  const inside = { ...place, seen: new Set([...place.seen, node]) };
  if (ts.isTypeAliasDeclaration(node)) return madeReadonly ? objectProven(node.type, inside) : proven(node.type, inside);
  const bases = (node.heritageClauses ?? []).flatMap((clause) => [...clause.types]);
  return membersProven(node.members, inside, madeReadonly)
    && bases.every(({ expression, typeArguments }) => ts.isIdentifier(expression) && typeArguments === undefined && nameProven(expression.text, inside, madeReadonly));
}

function nameProven(name: string, { scope, seen }: Place, madeReadonly: boolean): boolean {
  const { scope: home, found } = declarationsOf(name, scope);
  return found.length > 0 && found.every((each) => declarationProven(each, { scope: home, seen }, madeReadonly));
}

/** Whether `Readonly<node>` is readonly all the way down. */
function objectProven(node: ts.TypeNode, place: Place): boolean {
  if (ts.isTypeLiteralNode(node)) return membersProven(node.members, place, true);
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) return false;
  const [, value] = node.typeArguments ?? [];
  if (node.typeName.text === 'Record' && value !== undefined) return proven(value, place);
  return node.typeArguments === undefined && nameProven(node.typeName.text, place, true);
}

function referenceProven(node: ts.TypeReferenceNode, place: Place): boolean {
  if (infersPrimitive(node, place.scope) || STATELESS_INSTANCE.test(node.getText(place.scope.source))) return true;
  if (!ts.isIdentifier(node.typeName)) return false;
  const { text } = node.typeName;
  const given = node.typeArguments ?? [];
  if (given.length === 0) return nameProven(text, place, false);
  if (declarationsOf(text, place.scope).found.length > 0) return false;
  if (text === 'Readonly') return given.every((each) => objectProven(each, place));
  // What `Exclude` and `Extract` leave is part of what they were given.
  if (text === 'Exclude' || text === 'Extract') return given.slice(0, 1).every((each) => proven(each, place));
  return READONLY_COLLECTIONS.has(text) && given.every((each) => proven(each, place));
}

/** The element types of an array or a tuple. */
function elementsOf(node: ts.TypeNode): readonly ts.TypeNode[] | undefined {
  if (ts.isArrayTypeNode(node)) return [node.elementType];
  if (!ts.isTupleTypeNode(node)) return undefined;
  return node.elements.map((each) => {
    const element = ts.isNamedTupleMember(each) ? each.type : each;
    return ts.isOptionalTypeNode(element) ? element.type : element;
  });
}

/** Whether nothing reachable from a value of this type can be written to. */
function proven(node: ts.TypeNode, place: Place): boolean {
  if (PRIMITIVES.has(node.kind)) return true;
  if (ts.isParenthesizedTypeNode(node)) return proven(node.type, place);
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) return node.types.every((each) => proven(each, place));
  if (ts.isTypeOperatorNode(node)) return node.operator !== ts.SyntaxKind.ReadonlyKeyword || (elementsOf(node.type)?.every((each) => proven(each, place)) ?? false);
  if (ts.isTypeLiteralNode(node)) return membersProven(node.members, place, false);
  return ts.isTypeReferenceNode(node) && referenceProven(node, place);
}

/** @returns How much of a value annotated `type` nothing can write into; undefined when none of it is closed */
export function closedBy(type: ts.TypeNode | undefined, scope: TypeScope): TypeClosure | undefined {
  if (type === undefined) return undefined;
  if (proven(type, { scope, seen: new Set() })) return 'deep';
  if (ts.isTypeOperatorNode(type)) return 'collection';
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return undefined;
  if (READONLY_COLLECTIONS.has(type.typeName.text)) return 'collection';
  return type.typeName.text === 'Readonly' ? 'object' : undefined;
}
