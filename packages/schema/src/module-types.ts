/**
 * What a module of an adopter's declares, the type each declaration stands for, and the tree of a data file, which VAT
 * builds from these same types. `vibe-agent-toolkit/authoring` publishes them, and has the types that name TypeScript's.
 * Types only, so an adopter's compiler reaches nothing else through them.
 */

interface Nullable { readonly nullable?: true }
type PlainColumn = Nullable & { readonly type: 'integer' | 'real' | 'boolean' };
/** A column to write. Text states its longest value, or lists every value it can take. */
export type ColumnSpec = PlainColumn
  | (Nullable & { readonly type: 'text'; readonly max: number })
  | (Nullable & { readonly type: 'text'; readonly oneOf: readonly string[] });
/** A column to read. Every `ColumnSpec` is one too; its `max` is ignored. */
export type ReadColumn = PlainColumn | (Nullable & { readonly type: 'text'; readonly oneOf?: readonly string[] });
/** The tables a module returns. */
export type TableSpecs = Readonly<Record<string, Readonly<Record<string, ColumnSpec>>>>;
/** The rows a reduce asks for, under names config binds. */
export type RowSpecs = Readonly<Record<string, Readonly<Record<string, ReadColumn>>>>;

type Value<C> = C extends { readonly oneOf: readonly (infer V)[] } ? V
  : C extends { readonly type: 'text' } ? string : C extends { readonly type: 'boolean' } ? boolean : number;
export type Row<T> = {
  readonly [K in keyof T]: Value<T[K]> | (T[K] extends { readonly nullable: true } ? null : never);
};
export type Rows<S> = { readonly [N in keyof S]: readonly Row<S[N]>[] };

/** One value, or a list of them. A `nullable` one may be left out of config, and arrives as null. */
export type ParameterSpec = ReadColumn | (Nullable & { readonly type: 'list'; readonly of: ReadColumn });
export type ParameterSpecs = Readonly<Record<string, ParameterSpec>>;
export type Parameters<P> = {
  readonly [K in keyof P]: (P[K] extends { readonly type: 'list'; readonly of: infer C } ? readonly Row<{ of: C }>['of'][] : Value<P[K]>)
    | (P[K] extends { readonly nullable: true } ? null : never);
};
/** What a module declares when it declares no parameters. */
export type NoParameters = Record<never, never>;

// ---- What every module receives, and what defining one returns
export interface Given<P> {
  readonly parameters: Parameters<P>;
  /** Text cut to at most `max` UTF-16 units, never inside a code point. */
  bounded(text: string, max: number): { readonly text: string; readonly cut: boolean };
}

/** What `defineMap` and `defineReduce` return. Only VAT calls a module or builds its input: share a helper function, not a map. */
export interface Defined { readonly tables: TableSpecs }

// ---- A map: one file in, rows out
/** The list grows, so a helper shared by maps names the kinds it takes, never `MapKind`. */
export type MapKind = DataKind | TsKind | 'markdown' | 'raw';
/** A parsed data file. VAT's own `data` also reads `.npmrc` and Yarn settings; a map gets those as `raw` only. */
export type DataKind = 'json' | 'jsonc' | 'jsonl' | 'yaml';
/** A parsed script. A declaration file (`.d.ts`) is `dts` alone, and `js` takes JSX. */
export type TsKind = 'ts' | 'tsx' | 'dts' | 'js';
/** What a map asks for. A later version may take more kinds: type a helper by its own, as `MapInput<{ readonly kinds: readonly ['raw'] }>`. */
export interface MapSpec {
  /** A file's path decides its one kind. It arrives as that kind when it is listed, else as `raw` when that is, unparsed. */
  readonly kinds: readonly [MapKind, ...MapKind[]];
}

/** What a reduce asks for: lists of rows, by the columns it reads. It is not told their `root`. */
export interface ReduceSpec {
  readonly rows: RowSpecs;
}
/** Rows arrive sorted, first column to last: null, numbers, then text by UTF-8 bytes. */
export type ReduceInput<I extends ReduceSpec, P extends ParameterSpecs = NoParameters> = { readonly rows: Rows<I['rows']> } & Given<P>;

/** Text, and where an offset into it lies in the file. */
export interface Source {
  readonly text: string;
  /** Exactly these two fields, for ever. Both count from 1; a column counts UTF-16 units. */
  positionAt(offset: number): { readonly line: number; readonly column: number };
}

// ---- The tree of a data file
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
/**
 * From the value's first character to just past its last: quotes and a `|` header in; its anchor, tag and any comment or
 * line break after it out. A block ends where its last value does; an empty value has no length and starts on the line of
 * its `:` or `-`, else of its key. `tag` is an explicit YAML tag, spelled as `data__nodes.tag` spells it: `!!str` is `tag:yaml.org,2002:str`.
 */
interface Spanned { readonly start: number; readonly end: number; readonly tag: string | null }
export interface DataObject extends Spanned {
  readonly type: 'object';
  readonly value: { readonly [key: string]: Json };
  /** In source order, repeated keys kept. */
  readonly entries: readonly { readonly key: DataNode; readonly value: DataNode }[];
}
export interface DataArray extends Spanned { readonly type: 'array'; readonly value: readonly Json[]; readonly items: readonly DataNode[] }
export type DataScalar = Spanned & (
  | { readonly type: 'string'; readonly value: string }
  /** `lexeme` is the number as written: a version `1.10` has the value 1.1. */
  | { readonly type: 'number'; readonly value: number; readonly lexeme: string }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'null'; readonly value: null });
export interface DataAlias extends Spanned { readonly type: 'alias'; readonly value: Json; readonly target: Exclude<DataNode, DataAlias> }
/** The tree keeps the spelling. `value` is the plain meaning: aliases followed, and the last of a repeated key. */
export type DataNode = DataObject | DataArray | DataScalar | DataAlias;
/** A JSON file is one document, a JSON Lines file one for each record, and YAML may hold several, or none. */
export interface DataTree { readonly documents: readonly DataNode[] }
/** The node at a path, or null. A number is a list's index, or the key with that text; a string is only a key. An alias at the end is itself the answer. */
export type NodeAt = (from: DataNode, ...path: readonly (string | number)[]) => DataNode | null;

/**
 * - `hidden`: this file declares it, in a form VAT has on its list of those that hide a global. It says nothing of the
 *   value: `const { fetch } = globalThis` hides the name and holds the global.
 * - `imported`: it comes from another module, and `declarationsOf` gives the import. Were that only types or `const enum`s
 *   there, or only a value where a type is needed, the global would be used after all.
 * - `possiblyGlobal`: anything else, a `declare` and what VAT does not recognise included. A rule about a global reports it.
 */
export type GlobalStatus = 'hidden' | 'imported' | 'possiblyGlobal';
export type StatusFor<Name> =
  /** How a use of a name stands to the global of that name. Null for what is no such use, as a member or the name in a declaration: a rule skips it. VAT's guide to maps has the whole list. */
  (name: Name) => GlobalStatus | null;
export type DeclarationsFor<Name, Declaration> =
  /**
   * What this file declares for a name, imports included, in source order. Empty when it declares nothing with the
   * meaning this use needs: a type does not answer a value, nor a type-only import a use that runs. Null where no scope
   * decides, as for a member. Where a name is declared, the answer is that
   * declaration and those it merges with. It never says what exists at run time. To ask about a global, use `globalStatus`.
   */
  (name: Name) => readonly Declaration[] | null;
