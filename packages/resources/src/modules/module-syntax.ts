/** Reads a module's syntax: what it imports and exports, and the first thing in it that VAT refuses. */

import { VatError } from '@vibe-agent-toolkit/utils';

import type ts from '../vendor/typescript.cjs';
import type { VendoredTypeScript } from '../vendored-typescript.js';

import { AUTHORING_SPECIFIER, DEFAULT_NAME, type ModuleExport, type ModuleImport, OWN_NAMES } from './program.js';

/** Something VAT refuses in a module, by name. It never quotes the module beyond a name or a specifier. */
export class RefusedSyntax extends VatError {
  constructor(readonly node: ts.Node, message: string) {
    super('MODULE_SYNTAX_REFUSED', message);
  }
}

const FROM_A_PACKAGE = `A module imports by relative path, and from a package only types and \`defineMap\` of \`${AUTHORING_SPECIFIER}\`; mark a type with \`import type\``;
const notErasable = (what: string): string => `It uses ${what}. Its TypeScript must be erasable: types that can be taken out and leave JavaScript`;

/** Text to put in place of a stretch of the module. It never spans a line break the module has: see {@link SyntaxReader.edited}. */
interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface ModuleSyntax {
  readonly specifiers: readonly string[];
  readonly imports: readonly ModuleImport[];
  readonly exports: readonly ModuleExport[];
  readonly stars: readonly string[];
  /** Its own exports, each with the name it is declared under. */
  readonly own: readonly (readonly [name: string, local: string])[];
  /** Whether its default export is a function with no name, declared as {@link DEFAULT_NAME}. */
  readonly hasNamelessFunction: boolean;
  /** The module with no `export`, every line where it was: a declaration keeps its kind, and an export from elsewhere is an import. */
  edited(): string;
}

/** An import, or an export from another module, with the names it takes: `*` for the whole. */
interface Taken {
  readonly node: ts.ImportDeclaration | ts.ExportDeclaration;
  readonly names: readonly string[];
}

/** @throws {RefusedSyntax} */
export function readModuleSyntax(api: VendoredTypeScript, file: ts.SourceFile): ModuleSyntax {
  const reader = new SyntaxReader(api, file);
  for (const statement of file.statements) reader.statement(statement);
  reader.checkExports();
  return reader;
}

/** What holds a node: `arguments` and `new.target` are a function's, and never an arrow's. */
type Within = 'module' | 'arrow' | 'function';

class SyntaxReader implements ModuleSyntax {
  readonly specifiers: string[] = [];
  readonly imports: ModuleImport[] = [];
  readonly stars: string[] = [];
  readonly #edits: Edit[] = [];
  readonly #own = new Map<string, { readonly local: string; readonly node: ts.Node }>();
  readonly #passedOn: ModuleExport[] = [];
  /** Names that stand for no value, or for one that is declared elsewhere: `export { T }` of a type alone exports nothing. */
  readonly #types = new Set<string>();
  /** Names bound to values, each with whether a `var` binds it: only two of those may share a name. */
  readonly #values = new Map<string, boolean>();
  hasNamelessFunction = false;

  constructor(readonly api: VendoredTypeScript, readonly file: ts.SourceFile) {}

  get own(): (readonly [string, string])[] {
    return [...this.#own].flatMap(([name, { local }]) => (this.#values.has(local) || local === DEFAULT_NAME ? [[name, local]] : []));
  }

  get exports(): ModuleExport[] {
    return [...this.own.map(([name]) => ({ name, from: null, as: name })), ...this.#passedOn];
  }

  edited(): string {
    let text = '';
    let from = 0;
    for (const { start, end, text: instead } of this.#edits) {
      const { text: whole } = this.file;
      text += whole.slice(from, start) + instead + whole.slice(start, end).replaceAll(/[^\r\n\u2028\u2029]+/g, '');
      from = end;
    }
    return text + this.file.text.slice(from);
  }

  checkExports(): void {
    for (const { local, node } of this.#own.values()) {
      if (local !== DEFAULT_NAME && !this.#values.has(local) && !this.#types.has(local)) throw new RefusedSyntax(node, `It exports \`${local}\`, which it does not declare`);
    }
  }

  #bind(node: ts.Node, name: string, isVar = false): void {
    this.#refuseName(node, name);
    const before = this.#values.get(name);
    if (before !== undefined && !(before && isVar)) throw new RefusedSyntax(node, `It declares \`${name}\` twice`);
    this.#values.set(name, isVar);
  }

  #refuseName(node: ts.Node, name: string): void {
    if (name.startsWith(OWN_NAMES)) throw new RefusedSyntax(node, `It uses the name \`${name}\`: VAT keeps the names that start with \`${OWN_NAMES}\``);
  }

  #exportOwn(node: ts.Node, name: string, local: string): void {
    this.#refuseSecond(node, name);
    this.#own.set(name, { local, node });
  }

  #passOn(node: ts.Node, passed: ModuleExport): void {
    this.#refuseSecond(node, passed.name);
    this.#passedOn.push(passed);
  }

  #refuseSecond(node: ts.Node, name: string): void {
    if (this.#own.has(name) || this.#passedOn.some((each) => each.name === name)) throw new RefusedSyntax(node, `It exports \`${name}\` twice`);
  }

  statement(statement: ts.Statement): void {
    const { api } = this;
    if (api.isImportDeclaration(statement)) this.#import(statement);
    else if (api.isExportDeclaration(statement)) this.#export(statement);
    else {
      this.#refuse(statement, 'module');
      if (api.isExportAssignment(statement)) this.#exportValue(statement, statement.expression.getStart(this.file), statement.expression.end);
      else this.#declared(statement);
    }
  }

  #replace(node: ts.Node, text: string, end = node.end): void {
    this.#edits.push({ start: node.getStart(this.file), end, text });
  }

  #import(node: ts.ImportDeclaration): void {
    const clause = node.importClause;
    const bindings = clause?.namedBindings;
    const named = bindings !== undefined && this.api.isNamedImports(bindings) ? bindings.elements : undefined;
    const isType = clause?.phaseModifier === this.api.SyntaxKind.TypeKeyword;
    const whole = bindings !== undefined && this.api.isNamespaceImport(bindings) ? [bindings.name] : [];
    const own = clause?.name === undefined ? [] : [clause.name];
    this.#bindImports(node, isType, [...[...own, ...whole].map((name) => ({ name, isTypeOnly: false })), ...named ?? []]);
    if (isType || (clause?.name === undefined && this.#areTypes(named))) {
      this.#replace(node, ';');
      return;
    }
    if (clause?.phaseModifier !== undefined) throw new RefusedSyntax(node, 'It uses `import defer`');
    this.#take({ node, names: [...own.map(() => 'default'), ...this.#namesOf(named ?? []), ...whole.map(() => '*')] });
  }

  #bindImports(node: ts.Node, areTypes: boolean, names: readonly { readonly name: ts.Identifier; readonly isTypeOnly: boolean }[]): void {
    for (const { name: { text }, isTypeOnly } of names) {
      if (areTypes || isTypeOnly) this.#types.add(text);
      else this.#bind(node, text);
    }
  }

  #export(node: ts.ExportDeclaration): void {
    const clause = node.exportClause;
    const named = clause !== undefined && this.api.isNamedExports(clause) ? clause.elements : undefined;
    const from = node.moduleSpecifier === undefined ? null : this.#specifierOf(node);
    if (node.isTypeOnly || this.#areTypes(named)) {
      this.#replace(node, ';');
      return;
    }
    if (from === null) {
      for (const { propertyName, name } of this.#valuesOf(named ?? [])) this.#exportOwn(node, name.text, (propertyName ?? name).text);
      this.#replace(node, ';');
      return;
    }
    if (clause === undefined) this.stars.push(from);
    else if (this.api.isNamespaceExport(clause)) this.#passOn(node, { name: clause.name.text, from, as: '*' });
    else for (const { propertyName, name } of this.#valuesOf(clause.elements)) this.#passOn(node, { name: name.text, from, as: (propertyName ?? name).text });
    this.#take({ node, names: named === undefined ? ['*'] : this.#namesOf(named) });
    this.#replace(node, `;import ${JSON.stringify(from)};`);
  }

  /** Whether an import or export takes types alone, each marked: it is erased, whatever it names. */
  #areTypes(elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier> | undefined): boolean {
    return elements !== undefined && elements.length > 0 && elements.every(({ isTypeOnly }) => isTypeOnly);
  }

  #valuesOf<Specifier extends ts.ImportSpecifier | ts.ExportSpecifier>(elements: Iterable<Specifier>): Specifier[] {
    return [...elements].filter(({ isTypeOnly }) => !isTypeOnly);
  }

  #namesOf(elements: Iterable<ts.ImportSpecifier | ts.ExportSpecifier>): string[] {
    return this.#valuesOf(elements).map(({ propertyName, name }) => (propertyName ?? name).text);
  }

  #specifierOf({ moduleSpecifier }: Taken['node']): string {
    return moduleSpecifier !== undefined && this.api.isStringLiteral(moduleSpecifier) ? moduleSpecifier.text : '';
  }

  #take({ node, names }: Taken): void {
    const specifier = this.#specifierOf(node);
    if (!this.specifiers.includes(specifier)) this.specifiers.push(specifier);
    if (specifier === AUTHORING_SPECIFIER) {
      for (const name of names) this.#fromAuthoring(node, name);
      return;
    }
    if (!/^\.\.?\//.test(specifier)) throw new RefusedSyntax(node, `It imports \`${specifier}\`. ${FROM_A_PACKAGE}`);
    if (specifier.endsWith('.json') && names.some((name) => name !== 'default' && name !== '*')) {
      throw new RefusedSyntax(node, `\`${specifier}\` has one export, its value: import it as the default`);
    }
    if (node.attributes?.elements.some(({ name, value }) => name.text !== 'type' || !this.api.isStringLiteral(value) || value.text !== 'json') === true) {
      throw new RefusedSyntax(node, "It uses an import attribute other than `type: 'json'`");
    }
    this.imports.push({ specifier, names: names.filter((name) => name !== '*'), line: this.lineOf(node) });
  }

  #fromAuthoring(node: ts.Node, name: string): void {
    if (name === 'defineMap') return;
    if (name === 'defineReduce') throw new RefusedSyntax(node, 'This version of VAT does not build `defineReduce`');
    const what = name === '*' ? 'import `defineMap` by name' : `it has no \`${name}\``;
    throw new RefusedSyntax(node, `\`${AUTHORING_SPECIFIER}\` gives a module \`defineMap\` and types: ${what}`);
  }

  lineOf(node: ts.Node): number {
    return this.file.getLineAndCharacterOfPosition(node.getStart(this.file)).line + 1;
  }

  /** Records what a statement declares, and takes its `export` away. */
  #declared(statement: ts.Statement): void {
    const { api } = this;
    const names = this.#namesIn(statement);
    if (this.#isErased(statement)) {
      for (const name of names) this.#types.add(name);
      return;
    }
    if (api.isFunctionDeclaration(statement) && statement.body === undefined) {
      // One of a function's overloads, which is a type of the function declared after them.
      this.#replace(statement, ';');
      return;
    }
    // A `var` is bound with those that blocks hold.
    if (!api.isVariableStatement(statement) || !this.#isVar(statement.declarationList)) for (const name of names) this.#bind(statement, name);
    if (this.#modifiersOf(statement).has(api.SyntaxKind.ExportKeyword)) this.#exportDeclared(statement, names);
  }

  #exportDeclared(statement: ts.Statement, names: readonly string[]): void {
    const { api } = this;
    const modifiers = this.#modifiersOf(statement);
    if (!modifiers.has(api.SyntaxKind.DefaultKeyword)) for (const name of names) this.#exportOwn(statement, name, name);
    else if (names[0] === undefined) {
      this.#nameless(statement);
      return;
    } else this.#exportOwn(statement, 'default', names[0]);
    for (const modifier of api.canHaveModifiers(statement) ? api.getModifiers(statement) ?? [] : []) {
      if (modifier.kind === api.SyntaxKind.ExportKeyword || modifier.kind === api.SyntaxKind.DefaultKeyword) this.#replace(modifier, '');
    }
  }

  /** The names a statement declares. */
  #namesIn(statement: ts.Statement): string[] {
    const { api } = this;
    if (api.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap(({ name }) => this.#bound(name));
    return api.isDeclarationStatement(statement) && statement.name !== undefined ? [statement.name.text] : [];
  }

  #bound(name: ts.BindingName): string[] {
    if (this.api.isIdentifier(name)) return [name.text];
    return name.elements.flatMap((element) => (this.api.isBindingElement(element) ? this.#bound(element.name) : []));
  }

  /** `export default` of a value, from `start` to `end`: it becomes a constant, and the property gives one with no name its name. */
  #exportValue(statement: ts.Statement, start: number, end: number): void {
    this.#exportOwn(statement, 'default', DEFAULT_NAME);
    this.#replace(statement, `const ${DEFAULT_NAME} = { default:`, start);
    this.#edits.push({ start: end, end, text: ' }.default;' });
  }

  /** `export default` of a class or function with no name. A function is given one, so that it is still hoisted. */
  #nameless(statement: ts.Statement): void {
    const { api } = this;
    const modifiers = api.canHaveModifiers(statement) ? api.getModifiers(statement) ?? [] : [];
    if (!api.isFunctionDeclaration(statement)) {
      this.#exportValue(statement, modifiers.at(-1)?.end ?? statement.end, statement.end);
      return;
    }
    this.hasNamelessFunction = true;
    this.#exportOwn(statement, 'default', DEFAULT_NAME);
    for (const modifier of modifiers) if (modifier.kind !== api.SyntaxKind.AsyncKeyword) this.#replace(modifier, '');
    const at = (statement.typeParameters ?? statement.parameters).pos - 1;
    this.#edits.push({ start: at, end: at, text: ` ${DEFAULT_NAME}` });
  }

  #modifiersOf(node: ts.Node): ReadonlySet<ts.SyntaxKind> {
    return new Set(this.api.canHaveModifiers(node) ? this.api.getModifiers(node)?.map(({ kind }) => kind) : []);
  }

  /** Whether a node is gone once types are taken out, with all that is in it. What a class extends is a value. */
  #isErased(node: ts.Node): boolean {
    const { api } = this;
    if (api.isExpressionWithTypeArguments(node) && api.isHeritageClause(node.parent) && node.parent.token === api.SyntaxKind.ExtendsKeyword) return false;
    if (api.isInterfaceDeclaration(node) || api.isTypeAliasDeclaration(node) || api.isTypeNode(node)) return true;
    if (this.#modifiersOf(node).has(api.SyntaxKind.DeclareKeyword)) return true;
    return api.isModuleDeclaration(node) && node.body !== undefined && (api.isModuleBlock(node.body) ? node.body.statements.every((each) => this.#isErased(each)) : this.#isErased(node.body));
  }

  #refuse(node: ts.Node, within: Within): void {
    if (this.#isErased(node)) return;
    const { api } = this;
    const problem = this.#problemOf(node) ?? (within === 'module' ? this.#topLevelProblemOf(node) : undefined) ?? (within === 'function' ? undefined : this.#thisProblemOf(node));
    if (problem !== undefined) throw new RefusedSyntax(node, problem);
    if (api.isIdentifier(node)) this.#refuseName(node, node.text);
    if (within === 'module' && api.isVariableDeclarationList(node) && this.#isVar(node)) for (const { name } of node.declarations) for (const each of this.#bound(name)) this.#bind(node, each, true);
    const inside = this.#insideOf(node, within);
    // A computed name is worked out where its class or object is.
    api.forEachChild(node, (child) => { this.#refuse(child, api.isComputedPropertyName(child) ? within : inside); });
  }

  #insideOf(node: ts.Node, within: Within): Within {
    const { api } = this;
    if (api.isArrowFunction(node)) return within === 'module' ? 'arrow' : within;
    return api.isFunctionLike(node) || api.isClassStaticBlockDeclaration(node) || api.isPropertyDeclaration(node) ? 'function' : within;
  }

  #isVar(list: ts.VariableDeclarationList): boolean {
    return (list.flags & this.api.NodeFlags.BlockScoped) === 0;
  }

  /** The engine would refuse none of these, because the compiled module is a generator. */
  #topLevelProblemOf(node: ts.Node): string | undefined {
    const { api } = this;
    if (api.isReturnStatement(node)) return 'It uses `return` outside a function';
    // TypeScript reads such a `yield` as a name, unless a value follows it.
    if (api.isYieldExpression(node) || this.#isUseOf(node, 'yield')) return 'It uses `yield` outside a function';
    const waits = api.isAwaitExpression(node) || (api.isForOfStatement(node) && node.awaitModifier !== undefined)
      || (api.isVariableDeclarationList(node) && (node.flags & api.NodeFlags.AwaitUsing) === api.NodeFlags.AwaitUsing);
    return waits ? 'It uses `await` at its top level: a module is synchronous' : undefined;
  }

  #thisProblemOf(node: ts.Node): string | undefined {
    const { api } = this;
    if (this.#isUseOf(node, 'arguments')) return 'It uses `arguments` outside a function';
    return api.isMetaProperty(node) && node.keywordToken === api.SyntaxKind.NewKeyword ? 'It uses `new.target` outside a function' : undefined;
  }

  /** Whether `node` reads the variable `name`, and is no property's name. */
  #isUseOf(node: ts.Node, name: string): boolean {
    const { api } = this;
    if (!api.isIdentifier(node) || node.text !== name) return false;
    const { parent } = node;
    return api.isShorthandPropertyAssignment(parent) || !(('name' in parent && parent.name === node) || ('propertyName' in parent && parent.propertyName === node));
  }

  #problemOf(node: ts.Node): string | undefined {
    const { api } = this;
    if (api.isMetaProperty(node) && node.keywordToken === api.SyntaxKind.ImportKeyword) return 'It uses `import.meta`';
    if (api.isCallExpression(node) && node.expression.kind === api.SyntaxKind.ImportKeyword) return 'It uses `import()`';
    if (api.isDecorator(node)) return 'It uses a decorator';
    if (api.isEnumDeclaration(node)) return notErasable('an enum');
    if (api.isModuleDeclaration(node)) return notErasable('a namespace');
    if (api.isImportEqualsDeclaration(node)) return notErasable('`import =`');
    if (api.isExportAssignment(node) && node.isExportEquals === true) return notErasable('`export =`');
    if (api.isTypeAssertionExpression(node)) return notErasable('a type assertion in angle brackets');
    return api.isParameter(node) && this.#modifiersOf(node).size > 0 ? notErasable('a parameter property') : undefined;
  }
}
