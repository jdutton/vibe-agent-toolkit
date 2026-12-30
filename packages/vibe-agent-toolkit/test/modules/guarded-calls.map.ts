import { defineMap, type ts } from 'vibe-agent-toolkit/authoring';

const FROM = '@scope/connection';
const HOW = ['use', 'reexport', 'other'] as const;

/** Each use of a name this file imports from one package, and every other place the package is named. */
export default defineMap({
  input: { kinds: ['ts', 'tsx', 'js'] },
  tables: { uses: { how: { type: 'text', oneOf: HOW }, imported: { type: 'text', max: 128 }, line: { type: 'integer' } } },
  map({ ts, tree, declarationsOf, positionAt, bounded }) {
    const uses: { how: (typeof HOW)[number]; imported: string; line: number }[] = [];
    const say = (how: (typeof HOW)[number], imported: string, node: ts.Node): void => {
      uses.push({ how, imported: bounded(imported, 128).text, line: positionAt(node.getStart()).line });
    };
    const names = (node: ts.Node | undefined): boolean => node !== undefined
      && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === FROM;
    const bindsNone = ({ name, namedBindings }: ts.ImportClause): boolean => name === undefined
      && namedBindings !== undefined && ts.isNamedImports(namedBindings) && namedBindings.elements.length === 0;
    /** An import whose names are followed below. */
    const followed = (node: ts.Node): boolean => (ts.isImportDeclaration(node) && node.importClause !== undefined && !bindsNone(node.importClause) && names(node.moduleSpecifier))
      || (ts.isImportEqualsDeclaration(node) && node.modifiers === undefined && ts.isExternalModuleReference(node.moduleReference) && names(node.moduleReference.expression));
    /** What of the package a name here stands for: `*` for all of it, null for anything else. */
    const importedAs = (name: ts.Identifier): string | null => {
      for (const made of declarationsOf(name) ?? []) {
        if (ts.isImportSpecifier(made) && followed(made.parent.parent.parent)) return (made.propertyName ?? made.name).text;
        if (ts.isImportClause(made) && followed(made.parent)) return 'default';
        if (ts.isNamespaceImport(made) && followed(made.parent.parent)) return '*';
        if (ts.isImportEqualsDeclaration(made) && followed(made)) return '*';
      }
      return null;
    };
    const local = new Set<string>(); // the names worth asking about
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) local.add(node.text);
      node.forEachChild(collect);
    };
    const find = (node: ts.Node): void => {
      if (followed(node)) collect(node);
      else if (ts.isModuleDeclaration(node) || ts.isModuleBlock(node) || ts.isSourceFile(node)) node.forEachChild(find);
    };
    find(tree);
    const visit = (node: ts.Node): void => {
      if (followed(node)) return;
      if (ts.isExportDeclaration(node) && names(node.moduleSpecifier) && node.exportClause !== undefined && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0) {
        for (const each of node.exportClause.elements) say('reexport', (each.propertyName ?? each.name).text, each);
        return;
      }
      const imported = ts.isIdentifier(node) && local.has(node.text) ? importedAs(node) : null;
      if (imported !== null) say('use', imported, node);
      if (names(node)) say('other', '*', node); // whatever takes the name: a loader, a bare import, a mock
      node.forEachChild(visit);
    };
    visit(tree);
    return { uses };
  },
});
