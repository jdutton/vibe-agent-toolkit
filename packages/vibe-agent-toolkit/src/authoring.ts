/** What a module of an adopter's is written with: `defineMap`, `defineReduce` and the types of what it declares, receives and returns. `ts` is the types of TypeScript 6.0.3, which VAT parses with. */

import type {
  DataKind, DataTree, DeclarationsFor, Defined, Given, MapKind, MapSpec, NodeAt, NoParameters, ParameterSpecs, ReduceInput, ReduceSpec, Rows, Source, StatusFor, TableSpecs, TsKind,
} from '@vibe-agent-toolkit/schema/module-types';
import type { Root } from 'mdast';
import type * as ts from 'typescript';

export type {
  ColumnSpec, DataAlias, DataArray, DataKind, DataNode, DataObject, DataScalar, DataTree, Defined, GlobalStatus, Json, MapKind, MapSpec, NodeAt, Parameters,
  ParameterSpec, ParameterSpecs, ReadColumn, ReduceInput, ReduceSpec, Row, Rows, RowSpecs, Source, TableSpecs, TsKind,
} from '@vibe-agent-toolkit/schema/module-types';
export type { Root } from 'mdast';

// eslint-disable-next-line unicorn/prefer-export-from -- `export type * as ts` does not compile, TypeScript being an `export =` module (TS2498), and its default export is missing for a project without `allowSyntheticDefaultImports`
export type { ts };

export type MapInput<I extends MapSpec, P extends ParameterSpecs = NoParameters> =
  Parsed<I['kinds'][number]> & Source & Given<P>;
export type Parsed<K extends MapKind> =
  K extends DataKind ? { readonly kind: K; readonly tree: DataTree; readonly nodeAt: NodeAt }
  : K extends TsKind ? { readonly kind: K; readonly tree: ts.SourceFile; readonly ts: TsApi; readonly declarationsOf: DeclarationsOf; readonly globalStatus: AskGlobal }
  : K extends 'markdown' ? { readonly kind: K; readonly tree: Root; readonly fences: readonly Fence[] }
  : K extends 'raw' ? { readonly kind: K; readonly binary: boolean } : never;

/** `info` is the words after the opening marks, or ''. `parse` gives null when the text does not parse: a broken example is not a broken file. */
export interface Fence extends Source {
  readonly info: string;
  parse<K extends DataKind | TsKind>(kind: K): Parsed<K> | null;
}

export type DeclarationsOf = DeclarationsFor<ts.Identifier, ts.Declaration>;
export type AskGlobal = StatusFor<ts.Identifier>;

/** Tests TypeScript 7.1 has under no such name, so `TsApi`, which it has all of, leaves them out: compare `node.kind`. */
type Renamed = 'isAccessor' | 'isAssertClause' | 'isAssertEntry' | 'isBuildCommand' | 'isBundle' | 'isClassLike' | 'isCommaListExpression'
  | 'isGetAccessor' | 'isImportTypeAssertionContainer' | 'isInternalDeclaration' | 'isMethodSignature' | 'isParameter' | 'isParseTreeNode'
  | 'isPropertySignature' | 'isSetAccessor' | 'isStringLiteralLike' | 'isTypeAssertionExpression';
export type TsApi = Readonly<Pick<typeof ts, 'SyntaxKind' | 'NodeFlags' | 'canHaveModifiers' | 'canHaveDecorators' | 'getNameOfDeclaration'
  | 'tokenToString' | 'getLeadingCommentRanges' | 'getTrailingCommentRanges'>> & {
  readonly [K in keyof typeof ts as K extends `is${string}` ? K extends `isJSDoc${string}` | Renamed ? never
    : (typeof ts)[K] extends (node: never) => boolean ? K : never : never]: (typeof ts)[K];
};

interface Module<S extends TableSpecs, P extends ParameterSpecs> {
  readonly tables: S;
  readonly parameters?: P;
}
interface MapModule<I extends MapSpec, S extends TableSpecs, P extends ParameterSpecs = NoParameters> extends Module<S, P> {
  readonly input: I;
  map(input: MapInput<I, P>): Rows<NoInfer<S>>;
}
/** Defines a map: a module's default export is what this returns. It may print with `console.debug`, `error`, `info`, `log` and `warn` alone. */
export function defineMap<const I extends MapSpec, const S extends TableSpecs, const P extends ParameterSpecs = NoParameters>(
  module: MapModule<I, S, P>): Defined {
  return module;
}

interface ReduceModule<I extends ReduceSpec, S extends TableSpecs, P extends ParameterSpecs = NoParameters> extends Module<S, P> {
  readonly input: I;
  reduce(input: ReduceInput<I, P>): Rows<NoInfer<S>>;
}
/** Defines a reduce, which runs once for each root, over its rows alone. */
export function defineReduce<const I extends ReduceSpec, const S extends TableSpecs, const P extends ParameterSpecs = NoParameters>(
  module: ReduceModule<I, S, P>): Defined {
  return module;
}
