import { defineMap, type ts } from 'vibe-agent-toolkit/authoring';

const HOLDERS = new Set(['globalThis', 'window', 'self', 'global']);

/** Each place that takes a `fetch` the file does not make itself. `source` is the module an import names; null is the global, as far as this file shows. */
export default defineMap({
  input: { kinds: ['ts', 'tsx', 'js'] },
  tables: { places: { source: { type: 'text', max: 256, nullable: true }, line: { type: 'integer' } } },
  map({ ts, tree, declarationsOf, globalStatus, positionAt, bounded }) {
    const places: { source: string | null; line: number }[] = [];
    const say = (source: string | null, node: ts.Node): void => {
      places.push({ source, line: positionAt(node.getStart()).line });
    };
    const bare = (node: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
      || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) ? bare(node.expression) : node);
    /** A name written out as text: `'b'`, or a template without holes. */
    const written = (node: ts.Node): string | null => (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null);
    /** The member an expression reads by a name written out: `a.b` and `a['b']`. */
    const member = (node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null =>
      (ts.isPropertyAccessExpression(node) ? node.name.text : written(node.argumentExpression));
    const isAccess = (node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
    const isHolder = (wrapped: ts.Expression): boolean => {
      const node = bare(wrapped);
      if (ts.isIdentifier(node)) return HOLDERS.has(node.text) && globalStatus(node) === 'possiblyGlobal';
      return isAccess(node) && HOLDERS.has(member(node) ?? '') && isHolder(node.expression);
    };
    /** The text that names the module an import takes from. */
    const specifierOf = (made: ts.ImportDeclaration | ts.ImportEqualsDeclaration): ts.Expression | undefined => {
      if (ts.isImportDeclaration(made)) return made.moduleSpecifier;
      return ts.isExternalModuleReference(made.moduleReference) ? made.moduleReference.expression : undefined;
    };
    const sourceOf = (name: ts.Identifier): string | null => {
      let made: ts.Node | undefined = declarationsOf(name)?.[0];
      while (made !== undefined && !ts.isImportDeclaration(made) && !ts.isImportEqualsDeclaration(made)) made = made.parent;
      const from = made === undefined ? undefined : specifierOf(made);
      return from !== undefined && ts.isStringLiteral(from) ? bounded(from.text, 256).text : null;
    };
    /** Uses in types run nothing: `typeof fetch` in a type, `implements`, an interface's `extends`. */
    const isType = (node: ts.Node): boolean => (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node))
      || (ts.isHeritageClause(node) && (node.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(node.parent)));
    const sayName = (node: ts.Identifier): void => {
      const status = globalStatus(node);
      if (status === 'imported') say(sourceOf(node), node);
      if (status === 'possiblyGlobal') say(null, node);
    };
    /** `const { fetch: send } = globalThis` */
    const sayTaken = ({ elements }: ts.ObjectBindingPattern): void => {
      for (const each of elements) {
        const key = each.propertyName ?? each.name;
        const text = ts.isComputedPropertyName(key) ? key.expression : key;
        if ((ts.isIdentifier(key) ? key.text : written(text)) === 'fetch') say(null, each);
      }
    };
    const visit = (node: ts.Node): void => {
      if (isType(node)) return;
      if (ts.isIdentifier(node) && node.text === 'fetch') sayName(node);
      if (isAccess(node) && member(node) === 'fetch' && isHolder(node.expression)) say(null, node);
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer !== undefined && isHolder(node.initializer)) sayTaken(node.name);
      node.forEachChild(visit);
    };
    visit(tree);
    return { places };
  },
});
