/**
 * The second copy of the types: today's sources with additions a later version could bring, each
 * with a module that uses it. An addition may not change what compiles today, so a new one is tried
 * here first.
 */

/** The two sources behind `vibe-agent-toolkit/authoring`: the function, and the types it publishes. */
export type TypeSource = 'authoring' | 'module-types';
export type TypeSources = Readonly<Record<TypeSource, string>>;

/** One replacement in one source: `from` stands there exactly once. */
export type Change = readonly [source: TypeSource, from: string, to: string];

export interface Addition {
  readonly name: string;
  readonly changes: readonly Change[];
  /** A module that needs the addition: it does not compile today. */
  readonly use: string;
}

/** The shared types, for an addition to `authoring` that needs one it does not import. */
const TYPES = "import('@vibe-agent-toolkit/schema/module-types')";

const IMPORT = "import { defineMap } from 'vibe-agent-toolkit/authoring';\n";

/** A `map` that answers later. Only an opaque `Defined` lets it be added. */
export const ASYNC_MAP: Change = ['authoring', '): Rows<NoInfer<S>>;', '): Rows<NoInfer<S>> | Promise<Rows<NoInfer<S>>>;'];

/** A new type of node, which is no addition: a module that names every type stops compiling. */
export const NEW_NODE: Change = ['module-types', '| DataScalar | DataAlias;', "| DataScalar | DataAlias | (Spanned & { readonly type: 'timestamp'; readonly value: string });"];

export const ADDITIONS: readonly Addition[] = [
  {
    name: 'a new kind',
    changes: [
      ['module-types', "export type MapKind = DataKind | TsKind | 'raw';", "export type MapKind = DataKind | TsKind | 'raw' | 'css';"],
      ['authoring', ": K extends 'raw' ? {", ": K extends 'css' ? { readonly kind: K; readonly tree: { readonly rules: readonly string[] } } : K extends 'raw' ? {"],
    ],
    use: `${IMPORT}export default defineMap({ input: { kinds: ['css', 'raw'] }, tables: { t: { n: { type: 'integer' } } },
      map: (file) => ({ t: [{ n: file.kind === 'css' ? file.tree.rules.length : file.text.length }] }) });`,
  },
  {
    name: 'the bytes of a raw file',
    changes: [['authoring', 'readonly binary: boolean }', 'readonly binary: boolean; bytes(): Uint8Array }']],
    use: `${IMPORT}export default defineMap({ input: { kinds: ['raw'] }, tables: { t: { n: { type: 'integer' } } },
      map: (file) => ({ t: [{ n: file.bytes().length }] }) });`,
  },
  {
    name: 'a parser the adopter brings, and the rows of other maps',
    changes: [
      ['authoring', '  ColumnSpec, DataAlias,', '  ColumnSpec, Parser, DataAlias,'],
      ['module-types', '  readonly kinds: readonly [MapKind, ...MapKind[]];\n', `  readonly kinds: readonly [MapKind, ...MapKind[]];
  readonly rows?: Readonly<Record<string, Readonly<Record<string, ReadColumn>>>>;
  readonly trees?: Readonly<Record<string, Parser<unknown>>>;\n`],
      ['module-types', '/** What a map asks for.', 'export interface Parser<T> { parse(text: string): T }\n/** What a map asks for.'],
      ['authoring', "  Parsed<I['kinds'][number]> & Source & Given<P>;", `  (Parsed<I['kinds'][number]> | Brought<I>) & Source & Given<P>
    & { readonly rows: Rows<I extends { readonly rows: infer R } ? R : unknown> };
type Brought<I> = I extends { readonly trees: infer R }
  ? { [K in keyof R]: { readonly kind: K; readonly tree: R[K] extends ${TYPES}.Parser<infer T> ? T : never } }[keyof R] : never;`],
    ],
    use: `import { defineMap, type Parser } from 'vibe-agent-toolkit/authoring';
      declare const hcl: Parser<{ readonly resource: string }>;
      export default defineMap({ input: { kinds: ['raw'], trees: { hcl }, rows: { marks: { name: { type: 'text' } } } }, tables: { t: { n: { type: 'integer' } } },
        map: (file) => ({ t: [{ n: file.kind === 'hcl' ? file.tree.resource.length : file.rows.marks[0]?.name.length ?? 0 }] }) });`,
  },
  {
    name: 'a new column and parameter type',
    changes: [
      ['module-types', "'integer' | 'real' | 'boolean' }", "'integer' | 'real' | 'boolean' | 'json' }"],
      ['module-types', "  : C extends { readonly type: 'text' } ? string", "  : C extends { readonly type: 'json' } ? { readonly plain: string } : C extends { readonly type: 'text' } ? string"],
    ],
    use: `${IMPORT}export default defineMap({ input: { kinds: ['raw'] }, tables: { t: { j: { type: 'json' } } }, parameters: { limits: { type: 'json' } },
      map: ({ parameters }) => ({ t: [{ j: parameters.limits }, { j: { plain: parameters.limits.plain } }] }) });`,
  },
  {
    name: 'more given to every module',
    changes: [['module-types', '  readonly parameters: Parameters<P>;\n', '  readonly parameters: Parameters<P>;\n  digest(text: string): string;\n']],
    use: `${IMPORT}export default defineMap({ input: { kinds: ['raw'] }, tables: { t: { d: { type: 'text', max: 64 } } },
      map: ({ digest, text }) => ({ t: [{ d: digest(text) }] }) });`,
  },
  {
    name: 'an optional field on a module',
    changes: [['authoring', '  readonly parameters?: P;\n', '  readonly parameters?: P;\n  checkParameters?(parameters: ' + TYPES + '.Parameters<P>): void;\n']],
    use: `${IMPORT}export default defineMap({ input: { kinds: ['raw'] }, tables: { t: { n: { type: 'integer' } } }, parameters: { client: { type: 'text' } },
      checkParameters: ({ client }) => { if (client === '') throw new Error('empty'); }, map: () => ({ t: [] }) });`,
  },
  {
    name: 'an asynchronous map',
    changes: [ASYNC_MAP],
    use: `${IMPORT}export default defineMap({ input: { kinds: ['raw'] }, tables: { t: { n: { type: 'integer' } } }, map: async () => ({ t: [{ n: 1 }] }) });`,
  },
  {
    name: 'a second kind of module',
    changes: [['authoring', '/** Defines a map', `type RowSpecs = Readonly<Record<string, Readonly<Record<string, ${TYPES}.ReadColumn>>>>;
interface ReduceModule<R extends RowSpecs, S extends TableSpecs, P extends ParameterSpecs> extends Module<S, P> {
  readonly input: { readonly rows: R };
  reduce(input: { readonly rows: Rows<R> } & ${TYPES}.Given<P>): Rows<NoInfer<S>>;
}
export declare function defineReduce<const R extends RowSpecs, const S extends TableSpecs, const P extends ParameterSpecs>(module: ReduceModule<R, S, P>): Defined;
/** Defines a map`]],
    use: `import { defineReduce } from 'vibe-agent-toolkit/authoring';
      export default defineReduce({ input: { rows: { marks: { name: { type: 'text' } } } }, tables: { t: { n: { type: 'integer' } } },
        reduce: ({ rows }) => ({ t: rows.marks.map(({ name }) => ({ n: name.length })) }) });`,
  },
];

/** `sources` with every change made, in order. */
export function changed(sources: TypeSources, changes: readonly Change[]): TypeSources {
  const copy: Record<TypeSource, string> = { ...sources };
  for (const [source, from, to] of changes) {
    const parts = copy[source].split(from);
    if (parts.length !== 2) throw new Error(`The ${source} source holds this ${String(parts.length - 1)} times, not once: ${from}`);
    copy[source] = parts.join(to);
  }
  return copy;
}
