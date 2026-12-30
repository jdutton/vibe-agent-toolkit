/** What the types accept and refuse, today and after every addition `later-types.ts` lists. */

import {
  defineMap, defineReduce, type AskGlobal, type ColumnSpec, type DataKind, type DataNode, type DataTree, type DeclarationsOf, type Defined, type Fence, type GlobalStatus, type Json, type MapInput, type MapKind, type MapSpec, type NodeAt, type Parameters, type ParameterSpec, type ParameterSpecs,
  type Parsed, type ReadColumn, type ReduceInput, type ReduceSpec, type Root, type Row, type Rows, type RowSpecs, type Source, type TableSpecs, type ts, type TsApi, type TsKind,
} from 'vibe-agent-toolkit/authoring';

declare function take(value: unknown): void;

const raw = { kinds: ['raw'] } as const satisfies MapSpec;
const one = { a: { n: { type: 'integer' } } } as const satisfies TableSpecs;

// ---- what a declaration may say
export const everyColumn = {
  a: {
    whole: { type: 'integer' }, real: { type: 'real' }, flag: { type: 'boolean', nullable: true },
    short: { type: 'text', max: 9 }, form: { type: 'text', oneOf: ['x', 'y'], nullable: true },
  },
} as const satisfies TableSpecs;
/** A written column is a readable one. */
export const readable = (column: ColumnSpec): ReadColumn => column;
export const free = { type: 'text' } as const satisfies ReadColumn;
// @ts-expect-error text with neither a length nor a list
export const unbounded = { a: { s: { type: 'text' } } } as const satisfies TableSpecs;
// @ts-expect-error a kind VAT does not know
export const unknownKind = { kinds: ['cobol'] } as const satisfies MapSpec;
// @ts-expect-error a map that asks for no kind
export const noKind = { kinds: [] } as const satisfies MapSpec;

// ---- what a declaration stands for
export function values(row: Row<typeof everyColumn.a>): [whole: number, flag: boolean | null, short: string, form: 'x' | 'y' | null] {
  // @ts-expect-error a nullable column may be null
  take(row.form.length);
  // @ts-expect-error a row is read-only
  row.whole = 1;
  return [row.whole, row.flag, row.short, row.form];
}
export const rows: Rows<typeof everyColumn> = { a: [{ whole: 1, real: 0.5, flag: null, short: 's', form: 'y' }] };

// Here and for parameters the declaration itself is not read-only: a mapped type would inherit that from it.
export function fixedRows(rows: Rows<{ t: { n: { type: 'integer' } } }>['t'], row: Row<{ n: { type: 'integer' } }>): void {
  // @ts-expect-error a table's rows are read-only
  rows.push(row);
  // @ts-expect-error and so is a row
  row.n = 1;
}

// ---- what a map receives
export function receives(file: MapInput<typeof raw>): number {
  const { line, column } = file.positionAt(0);
  const { text, cut } = file.bounded(file.text, 9);
  // @ts-expect-error a map is never told the path
  take(file.path);
  // @ts-expect-error a map that declares no parameters has none
  take(file.parameters.client);
  // @ts-expect-error a file is read-only
  file.text = '';
  const kind: MapKind = file.kind;
  const clipped: boolean = cut;
  return file.binary || clipped || kind !== 'raw' ? line + column : text.length;
}
/** `kind` tells a parsed file from one that arrives as it is. */
export function receivesData(file: MapInput<{ readonly kinds: readonly ['json', 'yaml', 'raw'] }>): number {
  // @ts-expect-error only a parsed file has a tree
  take(file.tree);
  // @ts-expect-error only a script has names in a scope
  take(file.declarationsOf);
  if (file.kind === 'raw') return file.binary ? 0 : file.text.length;
  const kind: DataKind = file.kind;
  const { documents: [first] }: DataTree = file.tree;
  return kind === 'yaml' && first !== undefined ? portOf(first, file.nodeAt) : 0;
}
/** By name and by number, to a node or to nothing. */
export function portOf(document: DataNode, nodeAt: NodeAt): number {
  const at = nodeAt(document, 'ports', 443);
  // @ts-expect-error there may be none
  take(at.start);
  const value: Json | undefined = at?.value;
  return typeof value === 'number' ? value : 0;
}
export function fixedNodes(node: DataNode): void {
  // @ts-expect-error a node is read-only
  node.start = 0;
  // @ts-expect-error and so is a list in a value
  if (node.type === 'array') node.value.push(1);
  // @ts-expect-error and a list of nodes
  if (node.type === 'array') node.items.push(node);
}
/** A TypeScript file arrives as TypeScript's own tree, with the tests that read it. */
export function receivesTree(file: MapInput<{ readonly kinds: readonly ['ts', 'tsx', 'dts', 'js', 'raw'] }>): number {
  if (file.kind === 'raw') return file.text.length;
  const kind: TsKind = file.kind;
  const tree: ts.SourceFile = file.tree;
  // @ts-expect-error a tree is no number: it is not `any`
  const wrong: number = file.tree;
  take(wrong);
  // @ts-expect-error a script has no `nodeAt`
  take(file.nodeAt);
  // @ts-expect-error a number is no node: with TypeScript out of reach every node would be `any`
  const node: ts.Node = 1;
  return kind === 'dts' ? node.kind : staticMembers(tree, file.ts);
}
/** The modifiers of a class's members, by the test that tells which nodes may have them. */
export function staticMembers(tree: ts.SourceFile, api: TsApi): number {
  const members = tree.statements.flatMap((statement) => (api.isClassDeclaration(statement) ? [...statement.members] : []));
  return members.filter((member) => api.canHaveModifiers(member) && (member.modifiers ?? []).some(({ kind }) => kind === api.SyntaxKind.StaticKeyword)).length;
}
/** What a name refers to, for a file of any kind that TypeScript reads. */
export function resolvesNames(file: MapInput<{ readonly kinds: readonly ['ts', 'tsx', 'dts', 'js'] }>, name: ts.Identifier): GlobalStatus | null {
  const [of, ask]: [DeclarationsOf, AskGlobal] = [file.declarationsOf, file.globalStatus];
  const found = of(name);
  // @ts-expect-error no scope may decide
  take(found.length);
  // @ts-expect-error the list is not the map's to change
  found?.push(name);
  // @ts-expect-error a node that is no name
  ask(file.tree);
  // @ts-expect-error nor is there always a status
  const status: GlobalStatus = ask(name);
  take(status);
  // @ts-expect-error an answer VAT does not give
  if (ask(name) === 'global') return null;
  return found?.some((each) => file.ts.isImportSpecifier(each)) === true ? 'imported' : ask(name);
}
/** A Markdown file arrives as an `mdast` tree, with its fenced blocks. */
export function receivesMarkdown(file: MapInput<{ readonly kinds: readonly ['markdown', 'raw'] }>): string {
  // @ts-expect-error only a parsed file has fences
  take(file.fences);
  if (file.kind === 'raw') return file.text;
  // @ts-expect-error a tree is no number: it is not `any`
  const wrong: number = file.tree;
  take(wrong);
  // @ts-expect-error a node of no such type: with `@types/mdast` out of reach every one would do
  const type: Root['children'][number]['type'] = 'headline';
  take(type);
  // @ts-expect-error the list is not the map's to change
  file.fences.push(...file.fences);
  return headingsOf(file.tree).join() + file.fences.map(stepsOf).join();
}
/** The front matter is a node beside the rest. */
export const headingsOf = (tree: Root): readonly number[] => tree.children.flatMap((node) => {
  if (node.type === 'yaml') return [node.value.length];
  return node.type === 'heading' ? [node.depth] : [];
});
/** A fence parses as what a map of a file of that kind is given, or as nothing. */
export function stepsOf(fence: Fence): number {
  const data = fence.parse(fence.info === 'json' ? 'json' : 'yaml');
  // @ts-expect-error it may not parse
  take(data.tree);
  // @ts-expect-error a fence is no fence's text
  fence.parse('markdown');
  // @ts-expect-error nor is it parsed as it is
  fence.parse('raw');
  const script = fence.parse('ts');
  const classes = script?.tree.statements.filter(script.ts.isClassDeclaration) ?? [];
  return data === null ? classes.length : data.tree.documents.length + fence.positionAt(0).line;
}
/** What the tree's own compiler offers and a map does not get. */
export function notOffered(node: ts.Node, api: TsApi): void {
  // @ts-expect-error a test TypeScript 7.1 has under no such name
  take(api.isParameter(node));
  // @ts-expect-error nor the tests of JSDoc
  take(api.isJSDoc(node));
  // @ts-expect-error nor what parses
  take(api.createSourceFile);
  // @ts-expect-error a list of nodes is read-only
  node.getSourceFile().statements.push(1);
}
/** A helper asks for the part it needs. */
export const lineOf = ({ positionAt }: Source, at: number): number => positionAt(at).line;
export const isBinary = ({ binary }: Parsed<'raw'>): boolean => binary;
/** A map may return either object whole as a row, where the compiler lets a field no column declares pass: neither may gain one. */
export const position: Record<Exclude<keyof ReturnType<MapInput<typeof raw>['positionAt']>, 'line' | 'column'>, never> = {};
export const bounded: Record<Exclude<keyof ReturnType<MapInput<typeof raw>['bounded']>, 'text' | 'cut'>, never> = {};

// ---- parameters: declared once, the type derived
export const parameters = defineMap({
  input: raw,
  tables: { a: { form: { type: 'text', oneOf: ['x', 'y'] } } },
  parameters: {
    client: { type: 'text' }, scopes: { type: 'list', of: { type: 'text' } }, limit: { type: 'integer', nullable: true },
    form: { type: 'text', oneOf: ['x', 'y'] }, forms: { type: 'list', of: { type: 'text', oneOf: ['x', 'y'] }, nullable: true },
  },
  map({ parameters: { client, scopes, limit, form, forms } }) {
    const all: readonly string[] = [client, ...scopes];
    // @ts-expect-error may be left out of config
    take(limit.toFixed());
    // @ts-expect-error a list is not the module's to change
    scopes.push('');
    return { a: all.length > (limit ?? 0) ? [{ form }, ...(forms ?? []).map((each) => ({ form: each }))] : [] };
  },
});
export const undeclared = defineMap({
  input: raw, tables: one, parameters: { client: { type: 'text' } },
  // @ts-expect-error not a declared parameter
  map: ({ parameters: given }) => ({ a: [{ n: given.clinet.length }] }),
});

/** A readable column is a parameter too. */
export const single = (column: ReadColumn): ParameterSpec => column;
export const declared = { scope: { type: 'text' }, limits: { type: 'list', of: { type: 'integer' } } } as const satisfies ParameterSpecs;
export function fixedParameters(values: Parameters<{ scope: { type: 'text' }; limits: { type: 'list'; of: { type: 'integer' } } }>): void {
  // @ts-expect-error a parameter is read-only
  values.scope = '';
  // @ts-expect-error and so is a list
  values.limits.push(1);
}

// ---- a reduce: its rows and parameters are typed by what it declares
export const loops = defineReduce({
  input: { rows: { needs: { path: { type: 'text' }, line: { type: 'integer', nullable: true }, open: { type: 'boolean' }, kind: { type: 'text', oneOf: ['old', 'new'] } }, typeOnly: { isType: { type: 'real' } } } },
  tables: { loops: { line: { type: 'integer', nullable: true }, kind: { type: 'text', oneOf: ['old', 'new', 'none'] }, path: { type: 'text', max: 9 } } },
  parameters: { most: { type: 'integer' } },
  reduce({ rows, parameters, bounded }) {
    const open: readonly boolean[] = rows.needs.map((need) => need.open);
    const share: number | undefined = rows.typeOnly[0]?.isType;
    // @ts-expect-error a nullable column may be null
    take(rows.needs[0]?.line.toFixed());
    // @ts-expect-error a list the reduce did not ask for
    take(rows.others);
    // @ts-expect-error a column it did not declare: it is never told its root
    take(rows.needs[0]?.root);
    // @ts-expect-error rows are read-only
    rows.needs.push(...rows.needs);
    return { loops: rows.needs.slice(0, parameters.most + (share ?? open.length)).map(({ line, kind, path }) => ({ line, kind, path: bounded(path, 9).text })) };
  },
});
const asked = { needs: { path: { type: 'text' } } } as const satisfies RowSpecs;
const reads = { rows: asked } as const satisfies ReduceSpec;
/** A helper shared by reduces takes the input of one, or its rows alone. */
export const paths = ({ rows: { needs } }: ReduceInput<typeof reads>): readonly string[] => needs.map(({ path }) => path);
export const firstPath = (given: Rows<typeof asked>): string | undefined => given.needs[0]?.path;

// ---- only VAT calls a module, so one that answers later can be added
const defined: Defined = defineMap({ input: raw, tables: one, map: () => ({ a: [{ n: 1 }] }) });
// @ts-expect-error a map is not called
take(defined.map);
// Its type is the one `defineReduce` gives: naming it here would hide a wider one.
const reducer = defineReduce({ input: reads, tables: one, reduce: () => ({ a: [{ n: 1 }] }) });
// @ts-expect-error nor is a reduce
take(reducer.reduce);

// ---- what `defineMap` and `defineReduce` refuse
export const refused = [
  // @ts-expect-error a value outside the closed list
  defineReduce({ input: reads, tables: { a: { form: { type: 'text', oneOf: ['x'] } } }, reduce: () => ({ a: [{ form: 'z' }] }) }),
  // @ts-expect-error a missing table
  defineReduce({ input: reads, tables: one, reduce: () => ({}) }),
  // @ts-expect-error a reduce that asks for no rows
  defineReduce({ input: {}, tables: one, reduce: () => ({ a: [] }) }),
  // @ts-expect-error a value outside the closed list
  defineMap({ input: raw, tables: { a: { form: { type: 'text', oneOf: ['x'] } } }, map: () => ({ a: [{ form: 'z' }] }) }),
  // @ts-expect-error a missing column
  defineMap({ input: raw, tables: { a: { n: { type: 'integer' }, m: { type: 'integer' } } }, map: () => ({ a: [{ n: 1 }] }) }),
  // @ts-expect-error a missing table
  defineMap({ input: raw, tables: one, map: () => ({}) }),
  // @ts-expect-error a misspelt column type
  defineMap({ input: raw, tables: { a: { n: { type: 'interger' } } }, map: () => ({ a: [] }) }),
];
