/**
 * What a module of an adopter's declares, the TypeScript type each declaration stands for, and what
 * the module receives, which VAT builds from these same types. Types only, so an adopter's compiler
 * reaches nothing else through them; `vibe-agent-toolkit/authoring` publishes them.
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

/** What `defineMap` returns. Only VAT calls a module or builds its input: share a helper function, not a map. */
export interface Defined { readonly tables: TableSpecs }

// ---- A map: one file in, rows out
/** The list grows, so a helper shared by maps names the kinds it takes, never `MapKind`. */
export type MapKind = 'raw';
/** What a map asks for. A later version may take more kinds: type a helper by its own, as `MapInput<{ readonly kinds: readonly ['raw'] }>`. */
export interface MapSpec {
  /** With `raw` alone, every file arrives as it is and nothing is parsed. */
  readonly kinds: readonly [MapKind, ...MapKind[]];
}
export type MapInput<I extends MapSpec, P extends ParameterSpecs = NoParameters> =
  Parsed<I['kinds'][number]> & Source & Given<P>;

/** Text, and where an offset into it lies in the file. */
export interface Source {
  readonly text: string;
  /** Exactly these two fields, for ever. Both count from 1; a column counts UTF-16 units. */
  positionAt(offset: number): { readonly line: number; readonly column: number };
}
/** One member per kind, so checking `kind` narrows the rest. */
export type Parsed<K extends MapKind> =
  K extends 'raw' ? { readonly kind: K; readonly binary: boolean } : never;
