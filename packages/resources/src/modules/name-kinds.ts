/** What the place of a name says of it, by the kind of node that holds it. What no list and no rule of `inside-names.ts` covers is an error, never a guess. */

import type ts from '../vendor/typescript.cjs';

type KindNames = readonly (keyof typeof ts.SyntaxKind)[];

/** Those whose `name` declares it in a scope. */
const declares = [
  'BindingElement', 'ClassDeclaration', 'ClassExpression', 'EnumDeclaration', 'FunctionDeclaration', 'FunctionExpression', 'ImportClause',
  'ImportEqualsDeclaration', 'ImportSpecifier', 'InterfaceDeclaration', 'ModuleDeclaration', 'NamespaceImport', 'Parameter',
  'TypeAliasDeclaration', 'TypeParameter', 'VariableDeclaration',
] as const satisfies KindNames;

/** Those whose `name` is a member, a key or the like, which no scope decides. */
const names = [
  'EnumMember', 'GetAccessor', 'ImportAttribute', 'JsxAttribute', 'MetaProperty', 'MethodDeclaration', 'MethodSignature', 'NamedTupleMember',
  'NamespaceExport', 'NamespaceExportDeclaration', 'PropertyAccessExpression', 'PropertyAssignment', 'PropertyDeclaration', 'PropertySignature', 'SetAccessor',
] as const satisfies KindNames;

/** Those that can hold a name used as a value, some only where the text is an error. */
const values = [
  'ArrayLiteralExpression', 'ArrowFunction', 'AsExpression', 'AwaitExpression', 'BinaryExpression', 'BindingElement', 'CallExpression', 'CaseClause',
  'ComputedPropertyName', 'ConditionalExpression', 'Decorator', 'DeleteExpression', 'DoStatement', 'ElementAccessExpression', 'EnumMember',
  'ExportDeclaration', 'ExpressionStatement', 'ExpressionWithTypeArguments', 'ExternalModuleReference', 'ForInStatement', 'ForOfStatement', 'ForStatement', 'IfStatement',
  'ImportAttribute', 'ImportDeclaration', 'JsxClosingElement', 'JsxExpression', 'JsxOpeningElement', 'JsxSelfClosingElement', 'JsxSpreadAttribute', 'NewExpression',
  'NonNullExpression', 'Parameter', 'ParenthesizedExpression', 'PostfixUnaryExpression', 'PrefixUnaryExpression', 'PropertyAccessExpression',
  'PropertyAssignment', 'PropertyDeclaration', 'PropertySignature', 'ReturnStatement', 'SatisfiesExpression', 'ShorthandPropertyAssignment', 'SpreadAssignment', 'SpreadElement',
  'SwitchStatement', 'TaggedTemplateExpression', 'TemplateSpan', 'ThrowStatement', 'TypeAssertionExpression', 'TypeOfExpression', 'TypePredicate',
  'VariableDeclaration', 'VoidExpression', 'WhileStatement', 'WithStatement', 'YieldExpression',
] as const satisfies KindNames;

export const NAME_KINDS = { declares, names, values } as const;
