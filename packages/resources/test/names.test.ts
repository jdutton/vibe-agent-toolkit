/** What a map is told of a name in a TypeScript file: what the file declares for it, and how it stands to the global. */

import { describe, expect, it } from 'vitest';

import { insideNames } from '../src/modules/inside-names.js';
import { NAME_KINDS } from '../src/modules/name-kinds.js';
import { parseArguments } from '../src/projection/ts-extractor.js';
import type ts from '../src/vendor/typescript.cjs';

import { faultsOf, NAME_CASES } from './helpers/name-cases.js';
import { namesIn, typescript } from './helpers/names-in.js';

describe('a name in a file', () => {
  it.each([...NAME_CASES.keys()])('%s', (title) => {
    expect(faultsOf(NAME_CASES.get(title) ?? { text: '' })).toStrictEqual([]);
  });

  it('is asked about by its own identifier, or the question is refused and changes nothing', () => {
    const { tree, names, at } = namesIn('ts', 'const a = 1; a;');
    const other = namesIn('ts', 'const a = 1; a;').at('a', 1);
    const madeUp = { kind: typescript.SyntaxKind.Identifier, escapedText: 'a', parent: at('a', 1).parent };
    for (const wrong of [other, tree, madeUp, null, undefined, 'a', {}]) {
      expect(() => names.declarationsOf(wrong as ts.Identifier)).toThrow(new TypeError("`declarationsOf` takes an identifier of this file's tree"));
      expect(() => names.globalStatus(wrong as ts.Identifier)).toThrow(TypeError);
    }
    expect([names.threw(), names.globalStatus(at('a', 1))]).toStrictEqual([undefined, 'hidden']);
  });

  it.each<readonly [string, 'ts' | 'js', string, number]>([
    ['one more parse of the file', 'ts', 'export {}; const a = 1; a; let b;', 1], ['one more parse of a script that hides nothing', 'ts', 'var a = 1; a;', 1],
    ['two of a script that hides a name', 'ts', 'const a = 1; a; let b; b;', 2], ['two of plain JavaScript that does', 'js', 'export {}; const a = 1; a; let b; b;', 2],
  ])('costs %s, and only when it is asked about', (_what, kind, text, wanted) => {
    let parses = 0;
    const counting = { ...typescript, createSourceFile: (...given: Parameters<typeof typescript.createSourceFile>) => { parses += 1; return typescript.createSourceFile(...given); } };
    const { names, all } = namesIn(kind, text, counting);
    expect(parses).toBe(0);
    for (const name of all) names.globalStatus(name);
    expect(parses).toBe(wanted);
  });

  it.each<readonly [string, 'getMeaningFromDeclaration' | 'canHaveDecorators', (uses: number) => string]>([
    ['what declares a name', 'getMeaningFromDeclaration', (uses) => `export {}; ${'var a = 1; '.repeat(20)}${'a; '.repeat(uses)}`],
    ['whether a class has a decorator', 'canHaveDecorators', (uses) => `export {}; interface A {} class C { p: ${'A | '.repeat(uses)}1; q = 1; }`],
  ])('works out %s once, however many ask', (_what, called, textFor) => {
    const callsFor = (uses: number): number => {
      let calls = 0;
      const counting = { ...typescript, [called]: (node: ts.Node) => { calls += 1; return typescript[called](node); } };
      const { names, all } = namesIn('ts', textFor(uses), counting);
      for (const name of all) names.globalStatus(name);
      return calls;
    };
    expect(callsFor(2)).toBeGreaterThan(0);
    expect(callsFor(40)).toBe(callsFor(2));
  });

  it('reads the top level of the file as often for many names as for two', () => {
    const readsFor = (uses: number): number => {
      let reads = 0;
      const counting = { ...typescript, createSourceFile: (...given: Parameters<typeof typescript.createSourceFile>) => {
        const file = typescript.createSourceFile(...given);
        const { statements } = file;
        return Object.defineProperty(file, 'statements', { get: () => { reads += 1; return statements; } });
      } };
      const { names, all } = namesIn('ts', 'var a = 1; a; '.repeat(uses), counting);
      for (const name of all) names.globalStatus(name);
      return reads;
    };
    expect(readsFor(2)).toBeGreaterThan(0);
    expect(readsFor(40)).toBe(readsFor(2));
  });

  it('is asked nothing more once TypeScript threw', () => {
    let binds = 0;
    const thrown = new Error('stopped half way');
    const breaking = { ...typescript, bindSourceFile: () => { binds += 1; throw thrown; } };
    const { names, at } = namesIn('ts', 'const a = 1; a;', breaking);
    for (const place of [0, 1]) expect(() => names.declarationsOf(at('a', place))).toThrow(thrown);
    expect([binds, names.threw()?.error]).toStrictEqual([1, thrown]);
    // The map that caught it cannot rewrite it.
    expect(Object.isFrozen(thrown)).toBe(true);
  });

  it("is an error of VAT's own, not an answer and not the map's, when its declaration has no partner in the tree", () => {
    const { tree, names, at } = namesIn('ts', '\nconst a = 1; a;');
    Object.assign(tree, { statements: [tree.statements[1], tree.statements[1]] });
    expect(() => names.declarationsOf(at('a', 1))).toThrow("This is a fault of VAT's, not of the map: it lost the VariableDeclaration on line 2 of the file. Please report it");
  });

  it("is an error of VAT's own when it stands in a kind of node that VAT has no rule for", () => {
    const { tree, at } = namesIn('ts', 'let a;\nvoid a;');
    const names = insideNames(typescript, { ...NAME_KINDS, values: NAME_KINDS.values.filter((kind) => kind !== 'VoidExpression') as unknown as typeof NAME_KINDS.values })(tree, parseArguments(typescript, { text: tree.text, variant: 'ts' }));
    expect(() => names.globalStatus(at('a', 1))).toThrow("This is a fault of VAT's, not of the map: it has no rule for the name in a VoidExpression on line 2 of the file. Please report it");
  });

  it('has no answer in a comment', () => {
    const { names, tree } = namesIn('js', '/** @param {A} a */\nfunction f(a) {}');
    const [comment] = (tree.statements[0] as unknown as { jsDoc: readonly ts.JSDoc[] }).jsDoc;
    const { name } = (comment as ts.JSDoc).tags?.[0] as ts.JSDocParameterTag;
    expect([name.kind, names.declarationsOf(name as ts.Identifier), names.globalStatus(name as ts.Identifier)]).toStrictEqual([typescript.SyntaxKind.Identifier, null, null]);
  });
});

/** For each kind whose name no scope decides, all it can hold beside that name: a `y` in each, but for the three that can hold no other name. Much of it is an error, and still parsed. */
const BESIDE_NAMES: Readonly<Record<(typeof NAME_KINDS.names)[number], string>> = {
  EnumMember: 'enum E { x = y }', GetAccessor: 'class C { @y get x(z = y): y { return y; } }', ImportAttribute: "import a from 'm' with { x: y };", JsxAttribute: '<a x={y} />;', MetaProperty: 'new.target;',
  MethodDeclaration: 'class C { @y x<z = y>(w = y): y { y; } }', MethodSignature: 'interface I { x<z = y>(w = y): y }', NamedTupleMember: 'type T = [x?: y];', NamespaceExport: "export * as x from 'm';",
  NamespaceExportDeclaration: 'export as namespace x;', PropertyAccessExpression: 'y.x;', PropertyAssignment: '({ x: y });', PropertyDeclaration: 'class C { @y x: y = y }', PropertySignature: 'type A = { x: y = y };',
  SetAccessor: 'class C { @y set x(z: y = y) { y; } }',
};

const HOLDS_NO_OTHER = new Set(['MetaProperty', 'NamespaceExport', 'NamespaceExportDeclaration']);

describe('a name that a broken file holds where none belongs', () => {
  it.each([...Object.entries(BESIDE_NAMES), ['ImportDeclaration', 'import a from y;'], ['ExportDeclaration', 'export * from y;']])('is answered: %s', (kind, text) => {
    const { names, all } = namesIn(text.startsWith('<') ? 'tsx' : 'ts', text);
    const others = all.filter((name) => name.text === 'y');
    expect(others.length > 0).toBe(!HOLDS_NO_OTHER.has(kind));
    expect(others.map(names.globalStatus)).toStrictEqual(others.map(() => 'possiblyGlobal'));
  });
});

/** Kinds of node that hold a name by a rule of their own. */
const RULED = ['BreakStatement', 'ContinueStatement', 'ExportAssignment', 'ExportSpecifier', 'ImportType', 'JsxNamespacedName', 'LabeledStatement', 'QualifiedName', 'TypeQuery', 'TypeReference'];
/** Kinds that hold no name themselves: the grammar puts another node between. */
const NAMELESS = [
  'ArrayBindingPattern', 'ArrayType', 'Block', 'Bundle', 'CallSignature', 'CaseBlock', 'CatchClause', 'ClassStaticBlockDeclaration', 'CommaListExpression', 'ConditionalType', 'ConstructSignature', 'Constructor',
  'ConstructorType', 'DebuggerStatement', 'DefaultClause', 'EmptyStatement', 'ExportDeclaration', 'FunctionType', 'HeritageClause', 'ImportAttributes', 'ImportDeclaration', 'ImportTypeAssertionContainer', 'IndexSignature',
  'IndexedAccessType', 'InferType', 'IntersectionType', 'JsxAttributes', 'JsxClosingFragment', 'JsxElement', 'JsxFragment', 'JsxOpeningFragment', 'LiteralType', 'MappedType', 'MissingDeclaration', 'ModuleBlock', 'NamedExports',
  'NamedImports', 'NotEmittedStatement', 'NotEmittedTypeElement', 'ObjectBindingPattern', 'ObjectLiteralExpression', 'OmittedExpression', 'OptionalType', 'ParenthesizedType', 'PartiallyEmittedExpression', 'RestType',
  'SemicolonClassElement', 'SourceFile', 'SyntaxList', 'SyntheticExpression', 'SyntheticReferenceExpression', 'TemplateExpression', 'TemplateLiteralType', 'TemplateLiteralTypeSpan', 'ThisType', 'TryStatement', 'TupleType',
  'TypeLiteral', 'TypeOperator', 'UnionType', 'VariableDeclarationList', 'VariableStatement',
];

/** The kinds of node, tokens and comments apart, that no list of `lists` has. */
function unplaced(lists: readonly (readonly string[])[]): string[] {
  const { SyntaxKind } = typescript;
  const placed = new Set(lists.flat().map((name) => (SyntaxKind as unknown as Record<string, number>)[name]));
  const all = Array.from({ length: SyntaxKind.Count - SyntaxKind.FirstNode }, (_, index) => SyntaxKind.FirstNode + index);
  return all.filter((kind) => !(kind >= SyntaxKind.FirstJSDocNode && kind <= SyntaxKind.LastJSDocNode) && !placed.has(kind)).map((kind) => String(SyntaxKind[kind]));
}

describe('every kind of node this TypeScript has', () => {
  it('is placed, so an upgrade that adds one fails here first', () => {
    const { declares, names, values } = NAME_KINDS;
    expect(unplaced([declares, names, values, RULED, NAMELESS])).toStrictEqual([]);
    expect(unplaced([declares, names, values.filter((name) => name !== 'YieldExpression'), RULED, NAMELESS])).toStrictEqual(['YieldExpression']);
  });
});
