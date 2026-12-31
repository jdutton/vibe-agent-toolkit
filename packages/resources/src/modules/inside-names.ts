/**
 * What this file declares for a name written in it, and how a use of the name stands to the global of that name.
 *
 * It asks TypeScript's own binder and its own scope walk, which work without a type checker, over a second parse that no
 * map sees: the binder writes on a tree, and a map's is frozen. The same text parses to the same tree, so a node and its
 * partner are the same child of partners. Nothing is parsed or bound until a map asks.
 *
 * `insideNames` runs in TypeScript's context (`closed-typescript.ts`). It is taken as text, so it can name nothing outside
 * itself: what it needs, it is given.
 */

import type { DeclarationsFor, GlobalStatus, StatusFor } from '@vibe-agent-toolkit/schema/module-types';

import type ts from '../vendor/typescript.cjs';
import type { VendoredTypeScript } from '../vendored-typescript.js';

import type { NAME_KINDS } from './name-kinds.js';

/** What the parser is called with. */
export type ParseArguments = Parameters<VendoredTypeScript['createSourceFile']>;

/** What the binder leaves on a node and a symbol. */
interface Bound { readonly symbol?: ts.Symbol; readonly locals?: ts.SymbolTable }
interface BoundSymbol extends Pick<ts.Symbol, 'flags' | 'declarations'> { readonly exportSymbol?: ts.Symbol }

/** What is used of TypeScript outside its public typings. */
export interface NameInternals {
  /** Parses nothing: it names every scope of `file` and what each declares. */
  bindSourceFile(file: ts.SourceFile, options: ts.CompilerOptions): void;
  createNameResolver(host: {
    readonly compilerOptions: ts.CompilerOptions;
    readonly requireSymbol: undefined;
    readonly argumentsSymbol: BoundSymbol;
    readonly globals: ReadonlyMap<ts.__String, BoundSymbol>;
    readonly error: () => undefined;
    readonly getSymbolOfDeclaration: (node: ts.Declaration) => ts.Symbol | undefined;
    readonly lookup: (table: ReadonlyMap<ts.__String, BoundSymbol>, name: ts.__String, meaning: ts.SymbolFlags) => BoundSymbol | undefined;
  }): (from: ts.Node, name: ts.__String, meaning: ts.SymbolFlags, message: undefined, isUse: boolean, excludeGlobals: boolean) => BoundSymbol | undefined;
  /** 1 for a value, 2 for a type, 4 for a namespace, and their sums. */
  getMeaningFromDeclaration(node: ts.Node): number;
  isGlobalScopeAugmentation(node: ts.Node): boolean;
  isIntrinsicJsxName(name: ts.__String): boolean;
  /** Whether a name read as a value here is never read when the program runs. */
  isValidTypeOnlyAliasUseSite(name: ts.Node): boolean;
}
export const NAME_INTERNALS = [
  'bindSourceFile', 'createNameResolver', 'getMeaningFromDeclaration', 'isGlobalScopeAugmentation', 'isIntrinsicJsxName', 'isValidTypeOnlyAliasUseSite',
] as const satisfies readonly (keyof NameInternals)[];
/** A flag that TypeScript's own types leave out. */
interface NodeFlagInternals { readonly Ambient: ts.NodeFlags }
export type TypeScriptWithNames = VendoredTypeScript & NameInternals & { readonly NodeFlags: NodeFlagInternals };

/** What a map of one file asks. */
export interface FileNames {
  readonly declarationsOf: DeclarationsFor<ts.Identifier, ts.Declaration>;
  readonly globalStatus: StatusFor<ts.Identifier>;
  /**
   * What TypeScript threw in a question, whether or not the map caught it. It holds the binder's state for the whole
   * thread, which a throw leaves as it stood, so nothing more may be asked of it, of this file or another.
   */
  readonly threw: () => { readonly error: unknown } | undefined;
}
/** @param parse - What parses the text that `tree` was parsed from, in the same way */
export type NamesOf = (tree: ts.SourceFile, parse: ParseArguments) => FileNames;

export function insideNames(typescript: TypeScriptWithNames, kinds: typeof NAME_KINDS): NamesOf {
  type Meaning = keyof typeof MEANINGS;
  type Test = (node: ts.Node) => boolean;
  interface Answer { readonly declarations: readonly ts.Declaration[] | null; readonly status: GlobalStatus | null }
  /** What a walk finds. `isSure` when it met nothing else of that name, where TypeScript could stop for a use it moves or rewrites. */
  interface Found {
    readonly symbol: BoundSymbol | undefined;
    readonly isSure: boolean;
    /** What one block of a namespace, or a module, exports by this name, but for a variable. TypeScript takes it for a local there, whatever other blocks export. */
    readonly standIn: BoundSymbol | undefined;
  }
  /** What declares a name with one meaning, and which of that hides a global. */
  interface Declared {
    readonly own: readonly ts.Declaration[];
    readonly given: readonly ts.Declaration[];
    /** Those that are there when the program runs. */
    readonly asValue: readonly ts.Declaration[];
    readonly isType: boolean;
    readonly isImported: boolean;
  }
  const { SyntaxKind, SymbolFlags, NodeFlags } = typescript;
  const { freeze } = Object;
  const OPTIONS: ts.CompilerOptions = { target: typescript.ScriptTarget.ESNext, module: typescript.ModuleKind.ESNext };
  const VALUE = SymbolFlags.Value | SymbolFlags.ExportValue;
  /** For each meaning a name can have, what the scope walk looks for, and its number in `getMeaningFromDeclaration`. */
  const MEANINGS = {
    value: { flags: VALUE, bits: 1 },
    type: { flags: SymbolFlags.Type, bits: 2 },
    namespace: { flags: SymbolFlags.Namespace, bits: 4 },
    any: { flags: VALUE | SymbolFlags.Type | SymbolFlags.Namespace, bits: 7 },
  };
  const [DECLARES, NAMES, VALUES] = [kinds.declares, kinds.names, kinds.values].map((each) => new Set<ts.SyntaxKind>(each.map((name) => SyntaxKind[name]))) as [Set<ts.SyntaxKind>, Set<ts.SyntaxKind>, Set<ts.SyntaxKind>];
  /** What takes a name that no scope decides, whichever of its parts that is. */
  const UNSCOPED = new Set([SyntaxKind.LabeledStatement, SyntaxKind.BreakStatement, SyntaxKind.ContinueStatement, SyntaxKind.JsxNamespacedName, SyntaxKind.ImportType]);
  const IMPORTS = new Set([SyntaxKind.ImportClause, SyntaxKind.ImportSpecifier, SyntaxKind.NamespaceImport]);
  /** What hides a global of its name as a type, inside a module or a scope. */
  const TYPES = new Set([SyntaxKind.InterfaceDeclaration, SyntaxKind.TypeAliasDeclaration, SyntaxKind.ClassDeclaration, SyntaxKind.EnumDeclaration]);
  /** What hides it as a value anywhere. Not a class expression: TypeScript may move any part of one outside it, where its name is not seen. */
  const LEXICAL = new Set([SyntaxKind.ClassDeclaration, SyntaxKind.FunctionExpression, SyntaxKind.Parameter]);

  const isWithin = (node: ts.Node, test: Test): boolean => {
    for (let holder = node.parent as ts.Node | undefined; holder !== undefined; holder = holder.parent as ts.Node | undefined) if (test(holder)) return true;
    return false;
  };
  const isAt = (node: ts.Node, place: ts.Node): boolean => node === place || isWithin(node, (holder) => holder === place);
  const nameOf = (node: ts.Node): ts.Node | undefined => (node as ts.NamedDeclaration).name;
  const faultOf = (what: string, node: ts.Node): Error => {
    const file = node.getSourceFile();
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    return new Error(`This is a fault of VAT's, not of the map: it ${what} on line ${String(line + 1)} of the file. Please report it`);
  };

  // --- What a name is, by where it stands.

  /** Whether it is a member, a key, a label or a keyword that the tree calls a name. */
  const isUnscoped = (name: ts.Identifier): boolean => {
    const { parent } = name;
    if (UNSCOPED.has(parent.kind) || (NAMES.has(parent.kind) && nameOf(parent) === name)) return true;
    if (typescript.isBindingElement(parent) || typescript.isImportSpecifier(parent)) return parent.propertyName === name;
    if (typescript.isQualifiedName(parent)) return parent.right === name;
    if (typescript.isExportSpecifier(parent)) return parent.parent.parent.moduleSpecifier !== undefined || (parent.propertyName ?? parent.name) !== name;
    return (typescript.isJsxOpeningLikeElement(parent) || typescript.isJsxClosingElement(parent)) && typescript.isIntrinsicJsxName(name.escapedText);
  };
  /** `whole` is what holds `name` and the names after it: `a.b.c` for `a`. */
  const inExpression = (name: ts.Identifier): Meaning => {
    let whole: ts.Node = name;
    while (whole.parent.kind === SyntaxKind.PropertyAccessExpression && (whole.parent as ts.PropertyAccessExpression).expression === whole) whole = whole.parent;
    if (whole.parent.kind !== SyntaxKind.ExpressionWithTypeArguments || !typescript.isPartOfTypeNode(whole.parent)) return 'value';
    return typescript.isIdentifier(whole) ? 'type' : 'namespace';
  };
  const meaningOf = (name: ts.Identifier): Meaning | 'declares' | null => {
    const { parent } = name;
    if (name.text === 'this') return null;
    // The parameters of a JSDoc function type, which TypeScript also reads outside a comment, are in no scope.
    if (DECLARES.has(parent.kind) && nameOf(parent) === name) return typescript.isJSDocFunctionType(parent.parent) ? null : 'declares';
    if (isUnscoped(name)) return null;
    let whole: ts.Node = name;
    while (whole.parent.kind === SyntaxKind.QualifiedName) whole = whole.parent;
    const { parent: holder } = whole;
    if (typescript.isExportSpecifier(holder) || typescript.isExportAssignment(holder)) return 'any';
    if (typescript.isImportTypeNode(holder) || typescript.isConstTypeReference(holder)) return null;
    // In `import a = N`, a nearer type or value called `N` is looked past.
    if (typescript.isImportEqualsDeclaration(holder)) return 'namespace';
    if (typescript.isTypeQueryNode(holder)) return 'value';
    if (typescript.isTypeReferenceNode(holder)) return holder === parent ? 'type' : 'namespace';
    if (!VALUES.has(holder.kind)) throw faultOf(`has no rule for the name in a ${SyntaxKind[holder.kind]}`, name);
    return inExpression(name);
  };

  // --- What a declaration can answer for.

  const isTypeOnly = (declaration: ts.Node): boolean => typescript.isTypeOnlyImportDeclaration(declaration);
  /** The bodies of the functions whose parameters or name hold `use`. TypeScript's walk may find a name in one; the running program cannot. */
  const bodiesBeside = (use: ts.Node): ts.Node[] => {
    const bodies: ts.Node[] = [];
    for (let [inner, holder] = [use, use.parent as ts.Node | undefined]; holder !== undefined; [inner, holder] = [holder, holder.parent as ts.Node | undefined]) {
      const { body } = holder as { readonly body?: ts.Node };
      if (typescript.isFunctionLike(holder) && body !== undefined && inner !== body) bodies.push(body);
    }
    return bodies;
  };
  const isOutOfReach = (declaration: ts.Node, bodies: readonly ts.Node[]): boolean => bodies.length > 0 && isWithin(declaration, (node) => bodies.includes(node));
  /** `import a = N.b` is not one: that is a name of the file's own. */
  const isImport = (declaration: ts.Node): boolean =>
    IMPORTS.has(declaration.kind) || (typescript.isImportEqualsDeclaration(declaration) && typescript.isExternalModuleReference(declaration.moduleReference));

  // --- Whether a declaration hides the global: each form here was compiled and run, or for types compiled, and seen to. Any other is not said to.

  const isScope: Test = (node) => typescript.isFunctionLike(node) || node.kind === SyntaxKind.ModuleBlock || node.kind === SyntaxKind.ClassStaticBlockDeclaration;
  const using = new WeakMap<ts.SourceFile, boolean>();
  /** A top-level `using` in a script is an error, and what TypeScript emits for it no longer keeps the names after it apart from the global. */
  const hasUsing = (file: ts.SourceFile): boolean => {
    const known = using.get(file);
    if (known !== undefined) return known;
    const has = file.statements.some((each) => each.kind === SyntaxKind.VariableStatement && ((each as ts.VariableStatement).declarationList.flags & NodeFlags.Using) !== 0);
    using.set(file, has);
    return has;
  };
  /** The parameter or variable that a name is taken out of, or the declaration itself. */
  const madeBy = (declaration: ts.Node): ts.Node => {
    let made = declaration;
    while (made.kind === SyntaxKind.BindingElement) made = made.parent.parent;
    return made;
  };
  /** A `var` at a script's top level leaves the global in place, and TypeScript may make one of a pattern that `catch` declares. */
  const isVariableOfItsOwn = (declaration: ts.Node, isInside: boolean): boolean => {
    const made = madeBy(declaration);
    return isInside || made.kind === SyntaxKind.Parameter || (made.parent.kind === SyntaxKind.CatchClause ? made === declaration : (made.parent.flags & NodeFlags.BlockScoped) !== 0);
  };
  /**
   * Whether `use` runs beside the declaration, not after it: in the parameters of a function one of which is a pattern
   * that declares the name, or in what a `for...of` goes over. TypeScript may move the declaration into the body, and leave `use`.
   */
  const isLeftBehind = (declaration: ts.Node, use: ts.Node): boolean => {
    const made = madeBy(declaration);
    if (typescript.isParameter(made)) return made !== declaration && !isAt(use, made.name) && made.parent.parameters.some((each) => isAt(use, each));
    return typescript.isVariableDeclaration(made) && typescript.isForOfStatement(made.parent.parent) && isAt(use, made.parent.parent.expression);
  };
  const hidesValue = (declaration: ts.Node, isInside: boolean): boolean => {
    if ((declaration.flags & NodeFlags.Ambient) !== 0 || (!isInside && hasUsing(declaration.getSourceFile()))) return false;
    if (LEXICAL.has(declaration.kind)) return true;
    if (typescript.isFunctionDeclaration(declaration)) return isInside && declaration.body !== undefined;
    // A `const enum` may leave nothing behind.
    if (typescript.isEnumDeclaration(declaration)) return isInside && !(declaration.modifiers ?? []).some(({ kind }) => kind === SyntaxKind.ConstKeyword);
    return (typescript.isVariableDeclaration(declaration) || typescript.isBindingElement(declaration)) && isVariableOfItsOwn(declaration, isInside);
  };
  const decorated = new WeakMap<ts.Node, boolean>();
  const hasDecorator = (holder: ts.ClassLikeDeclaration): boolean => {
    const known = decorated.get(holder);
    if (known !== undefined) return known;
    const isDecorated = (part: ts.Node): boolean => typescript.canHaveDecorators(part) && typescript.getDecorators(part) !== undefined;
    const has = isDecorated(holder) || holder.members.some((member) => isDecorated(member) || (typescript.isFunctionLike(member) && member.parameters.some(isDecorated)));
    decorated.set(holder, has);
    return has;
  };
  /** Whether it stands in the signature of a class that has a decorator anywhere: `emitDecoratorMetadata` makes a value of its types. */
  const isInMetadata = (use: ts.Node): boolean => {
    let node = use;
    while (!typescript.isClassLike(node)) {
      if (node.kind === SyntaxKind.SourceFile || node.kind === SyntaxKind.Block) return false;
      node = node.parent;
    }
    return hasDecorator(node);
  };
  /** Whether a type or a namespace is there when the program runs: then only what hides a value hides it. */
  const leavesValue = (use: ts.Node): boolean => isWithin(use, ({ kind }) => kind === SyntaxKind.ImportEqualsDeclaration) || isInMetadata(use);
  /** Whether it stands in the key of a `declare` or `abstract` member. TypeScript drops an import that nothing else uses, and keeps the key when the member has a decorator. */
  const isInUnmadeKey = (use: ts.Node): boolean => isWithin(use, (node) => node.kind === SyntaxKind.ComputedPropertyName
    && ((node.parent as ts.PropertyDeclaration).modifiers ?? []).some(({ kind }) => kind === SyntaxKind.DeclareKeyword || kind === SyntaxKind.AbstractKeyword));
  /** @param bits - The meaning, as `getMeaningFromDeclaration` numbers it */
  const describe = (own: readonly ts.Declaration[], bits: number, givenOf: (node: ts.Declaration) => ts.Declaration): Declared => {
    // A script's own top level is the global scope, and so may that of a CommonJS module be: what loads the file decides.
    const isInside: Test = (declaration) => typescript.isExternalModule(declaration.getSourceFile()) || isWithin(declaration, isScope);
    const local = own.filter((each) => !isWithin(each, typescript.isGlobalScopeAugmentation));
    const hidesType: Test = (each) => (bits === MEANINGS.namespace.bits
      ? isInside(each) && each.kind === SyntaxKind.ModuleDeclaration : each.kind === SyntaxKind.TypeParameter || (isInside(each) && TYPES.has(each.kind)));
    const asType = (bits & MEANINGS.value.bits) === 0 ? local.filter(hidesType) : [];
    const asValue = ((bits & MEANINGS.value.bits) === 0 ? asType : local).filter((each) => hidesValue(each, isInside(each)));
    return { own, given: freeze(own.map(givenOf)), asValue, isType: asType.length > 0, isImported: own.length > 0 && own.every(isImport) };
  };
  const statusOf = (use: ts.Identifier, { asValue, isType, isImported }: Declared, standIn: BoundSymbol | undefined): GlobalStatus => {
    if (isWithin(use, ({ kind }) => kind === SyntaxKind.WithStatement)) return 'possiblyGlobal';
    if (asValue.some((each) => standIn?.declarations?.includes(each) !== false && !isLeftBehind(each, use)) || (isType && !leavesValue(use))) return 'hidden';
    return isImported && !isInUnmadeKey(use) ? 'imported' : 'possiblyGlobal';
  };

  // --- One file, bound.

  /**
   * Has the binder read plain JavaScript as it reads TypeScript. For JavaScript alone it takes `require`, `exports.a =`, `this.a =` and comments
   * for declarations, and puts some where no program has them: a `const` made by a `require` in the function around its block.
   */
  const unmark = (node: ts.Node): void => {
    (node as { flags: ts.NodeFlags }).flags &= ~NodeFlags.JavaScriptFile;
    typescript.forEachChild(node, unmark);
  };

  /** What the file adds to the global scope: a script's own top level, and every `declare global`. */
  const globalsOf = (file: ts.SourceFile): Map<ts.__String, BoundSymbol> => {
    const isModule = typescript.isExternalModule(file);
    const globals = new Map<ts.__String, BoundSymbol>(isModule ? [] : (file as Bound).locals);
    const added = new Set<ts.Symbol>();
    const add = (name: ts.__String, symbol: ts.Symbol): void => {
      const held = globals.get(name);
      globals.set(name, held === undefined || held === symbol ? symbol
        : { flags: held.flags | symbol.flags, declarations: [...new Set([...held.declarations ?? [], ...symbol.declarations ?? []])] });
    };
    const augment = (node: ts.Node): void => {
      if (!typescript.isModuleDeclaration(node)) return;
      if (typescript.isGlobalScopeAugmentation(node)) {
        // All these blocks share one symbol.
        const { symbol: block } = node as Bound;
        if (block === undefined || added.has(block)) return;
        added.add(block);
        for (const [name, symbol] of block.exports ?? []) add(name, symbol);
      } else if (!isModule && typescript.isStringLiteral(node.name) && node.body !== undefined) typescript.forEachChild(node.body, augment);
    };
    for (const statement of file.statements) augment(statement);
    return globals;
  };
  const isAllOutOfReach = ({ declarations = [] }: BoundSymbol, bodies: readonly ts.Node[]): boolean => declarations.length > 0 && declarations.every((each) => isOutOfReach(each, bodies));
  type Walk = (use: ts.Identifier, meaning: Meaning, runs: boolean) => Found;
  /** A member of a class or an interface, where the walk looks for type parameters. No scope holds it. */
  const isMember = ({ flags }: BoundSymbol): boolean => (flags & SymbolFlags.ClassMember) !== 0;
  const isStandIn = ({ flags, exportSymbol }: BoundSymbol): boolean => (flags & SymbolFlags.ExportValue) !== 0 && exportSymbol !== undefined && (exportSymbol.flags & SymbolFlags.Variable) === 0;
  /** The scope walk over the file that has these globals, as a function from a use to what declares it. */
  const walkOf = (globals: ReadonlyMap<ts.__String, BoundSymbol>): Walk => {
    let runsNow = false;
    const met = new Set<BoundSymbol>();
    let past = new Set<BoundSymbol>();
    const resolve = typescript.createNameResolver({
      compilerOptions: OPTIONS, requireSymbol: undefined, argumentsSymbol: { flags: SymbolFlags.FunctionScopedVariable, declarations: [] },
      globals, error: () => undefined, getSymbolOfDeclaration: (node) => (node as Bound).symbol,
      // An import counts as whatever a use needs: what it leads to is in another file.
      lookup: (table, name, meaning) => {
        const symbol = table.get(name);
        if (symbol === undefined) return undefined;
        if (!isMember(symbol)) met.add(symbol);
        if (past.has(symbol)) return undefined;
        if ((symbol.flags & meaning) !== 0) return symbol;
        const isOpen = (symbol.flags & SymbolFlags.Alias) !== 0 && !(runsNow && (symbol.declarations ?? []).every(isTypeOnly));
        return isOpen ? symbol : undefined;
      },
    });
    return (use, meaning, runs) => {
      runsNow = runs;
      past = new Set();
      met.clear();
      const bodies = bodiesBeside(use);
      let symbol = resolve(use, use.escapedText, MEANINGS[meaning].flags, undefined, false, false);
      while (symbol !== undefined && !past.has(symbol) && isAllOutOfReach(symbol, bodies)) {
        past.add(symbol);
        symbol = resolve(use, use.escapedText, MEANINGS[meaning].flags, undefined, false, false);
      }
      // What is exported leaves an empty stand-in in its own block.
      return { symbol, isSure: [...met].every((each) => each === symbol || (each.exportSymbol !== undefined && each.exportSymbol === symbol)), standIn: [...met].find(isStandIn) };
    };
  };

  /** Pairs the nodes of a map's tree with those of the private one, both ways, along the way up from each node asked about. */
  const pairsOf = (tree: ts.SourceFile, file: ts.SourceFile): Record<'ownOf' | 'givenOf', (node: ts.Node) => ts.Node | undefined> => {
    const childrenOf = (node: ts.Node): ts.Node[] => {
      const children: ts.Node[] = [];
      typescript.forEachChild(node, (child) => { children.push(child); });
      return children;
    };
    const to = (from: ts.SourceFile, other: ts.SourceFile): ((node: ts.Node) => ts.Node | undefined) => {
      const partners = new WeakMap<ts.Node, ts.Node | undefined>([[from, other]]);
      const partnerOf = (node: ts.Node): ts.Node | undefined => {
        const parent = node.parent as ts.Node | undefined;
        if (partners.has(node) || parent === undefined) return partners.get(node);
        const partner = partnerOf(parent);
        if (partner === undefined) return undefined;
        const others = childrenOf(partner);
        for (const [place, child] of childrenOf(parent).entries()) partners.set(child, others[place]);
        return partners.get(node);
      };
      return partnerOf;
    };
    return { ownOf: to(tree, file), givenOf: to(file, tree) };
  };

  /** What a namespace exports has a symbol in its own block, and a merged one behind it. `f.a = 1` for a function, and `export { a as b }`, are bound as declarations too. */
  const declaring = (symbol: BoundSymbol | undefined): ts.Declaration[] =>
    [...new Set([...symbol?.declarations ?? [], ...symbol?.exportSymbol?.declarations ?? []])].filter(({ kind }) => DECLARES.has(kind) || kind === SyntaxKind.EnumMember).toSorted((a, b) => a.pos - b.pos);
  /** `make`, called once for each symbol and key. */
  const perSymbol = <Made>(make: (symbol: BoundSymbol, key: number) => Made): ((symbol: BoundSymbol, key: number) => Made) => {
    const made = new WeakMap<BoundSymbol, Map<number, Made>>();
    return (symbol, key) => {
      const known = made.get(symbol) ?? new Map<number, Made>();
      made.set(symbol, known);
      const value = known.get(key) ?? make(symbol, key);
      known.set(key, value);
      return value;
    };
  };
  const placesOf = perSymbol((symbol) => declaring(symbol).map(({ pos }) => pos).join());

  /**
   * How TypeScript itself reads JavaScript, and a script, when it compiles one: with the binder's own ways for JavaScript, and a script's code not
   * strict, so a function in a block is seen outside it.
   *
   * @returns Whether it finds for a use what `symbol` is, and nothing else on the way
   */
  const rereadOf = (file: ts.SourceFile, parse: ParseArguments): ((use: ts.Identifier, meaning: Meaning, runs: boolean, symbol: BoundSymbol) => boolean) => {
    const again = typescript.createSourceFile(...parse);
    typescript.bindSourceFile(again, { ...OPTIONS, alwaysStrict: false });
    const { ownOf } = pairsOf(file, again);
    const find = walkOf(globalsOf(again));
    return (use, meaning, runs, symbol) => {
      const other = ownOf(use);
      if (other === undefined) throw faultOf('lost a name', use);
      const found = find(other as ts.Identifier, meaning, runs);
      return found.isSure && found.symbol !== undefined && placesOf(found.symbol, 0) === placesOf(symbol, 0);
    };
  };

  /** @returns What answers for a name of `tree`, or nothing for a node that is none of its */
  const open = (tree: ts.SourceFile, parse: ParseArguments): ((name: ts.Identifier) => Answer | undefined) => {
    const file = typescript.createSourceFile(...parse);
    const isPlain = (file.flags & NodeFlags.JavaScriptFile) !== 0;
    if (isPlain) unmark(file);
    typescript.bindSourceFile(file, OPTIONS);
    const { ownOf, givenOf } = pairsOf(tree, file);
    const globals = globalsOf(file);
    const find = walkOf(globals);
    let reread: ReturnType<typeof rereadOf> | undefined;
    const answers = new WeakMap<ts.Node, Answer>();
    const none: Answer = { declarations: null, status: null };
    const givenFor = (each: ts.Declaration): ts.Declaration => {
      const given = givenOf(each);
      if (given === undefined) throw faultOf(`lost the ${SyntaxKind[each.kind]}`, each);
      return given as ts.Declaration;
    };
    const RUNS = 8;
    const nothing = describe([], 0, givenFor);
    /** @param key - The meaning's bits, and {@link RUNS} for a use that runs, which a type-only import does not answer */
    const declaredBy = perSymbol((symbol, key) => {
      const bits = key & ~RUNS;
      return describe(declaring(symbol).filter((each) => (typescript.getMeaningFromDeclaration(each) & bits) !== 0 && !(key >= RUNS && isTypeOnly(each))), bits, givenFor);
    });

    const symbolAt = (name: ts.Identifier): BoundSymbol | undefined => {
      const { parent } = name;
      // `constructor(public a)` declares a parameter and a property.
      if (typescript.isParameterPropertyDeclaration(parent, parent.parent)) return (parent.parent as Bound).locals?.get(name.escapedText);
      const merged = globals.get(name.escapedText);
      return merged?.declarations?.includes(parent as ts.Declaration) === true ? merged : (parent as Bound).symbol;
    };
    const answerOf = (name: ts.Identifier): Answer => {
      const meaning = meaningOf(name);
      if (meaning === null) return none;
      if (meaning === 'declares') {
        const declared = symbolAt(name);
        return { declarations: declared === undefined ? nothing.given : declaredBy(declared, typescript.getMeaningFromDeclaration(name.parent)).given, status: null };
      }
      const runs = meaning === 'value' && !typescript.isValidTypeOnlyAliasUseSite(name);
      const { symbol, isSure, standIn } = find(name, meaning, runs);
      if (symbol === undefined) return { declarations: nothing.given, status: 'possiblyGlobal' };
      const { bits } = MEANINGS[meaning];
      const whole = declaredBy(symbol, bits + (runs ? RUNS : 0));
      const bodies = bodiesBeside(name);
      const isCut = whole.own.some((each) => isOutOfReach(each, bodies));
      const declared = isCut ? describe(whole.own.filter((each) => !isOutOfReach(each, bodies)), bits, givenFor) : whole;
      const status = isSure ? statusOf(name, declared, standIn) : 'possiblyGlobal';
      if (status === 'possiblyGlobal' || (!isPlain && typescript.isExternalModule(file))) return { declarations: declared.given, status };
      reread ??= rereadOf(file, parse);
      return { declarations: declared.given, status: reread(name, meaning, runs, symbol) ? status : 'possiblyGlobal' };
    };
    return (name) => {
      for (let node: ts.Node | undefined = name; node !== undefined; node = node.parent as ts.Node | undefined) if ((node.flags & NodeFlags.JSDoc) !== 0) return none;
      const own = ownOf(name) as ts.Identifier | undefined;
      if (own === undefined) return undefined;
      const answer = answers.get(own) ?? answerOf(own);
      answers.set(own, answer);
      return answer;
    };
  };

  return (tree, parse) => {
    let threw: { readonly error: unknown } | undefined;
    let answerFor: ReturnType<typeof open> | undefined;
    const isOfTree = (given: unknown): given is ts.Identifier => {
      if (typeof given !== 'object' || given === null || (given as ts.Node).kind !== SyntaxKind.Identifier) return false;
      return isWithin(given as ts.Node, (node) => node === tree);
    };
    const ask = (question: string, given: unknown): Answer => {
      let answer: Answer | undefined;
      if (isOfTree(given)) {
        if (threw !== undefined) throw threw.error;
        try {
          answerFor ??= open(tree, parse);
          answer = answerFor(given);
        } catch (error) {
          // So that the map cannot rewrite what is reported.
          threw = { error: freeze(error) };
          throw error;
        }
      }
      if (answer === undefined) throw new TypeError(`\`${question}\` takes an identifier of this file's tree`);
      return answer;
    };
    return freeze({
      declarationsOf: freeze((name: ts.Identifier) => ask('declarationsOf', name).declarations),
      globalStatus: freeze((name: ts.Identifier) => ask('globalStatus', name).status),
      threw: () => threw,
    });
  };
}
