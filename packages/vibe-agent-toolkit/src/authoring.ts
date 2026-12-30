/** What a module of an adopter's is written with: `defineMap`, and the types of what it declares, receives and returns. */

import type { Defined, MapInput, MapSpec, NoParameters, ParameterSpecs, Rows, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';

export type {
  ColumnSpec, DataAlias, DataArray, DataKind, DataNode, DataObject, DataScalar, DataTree, Defined, Json, MapInput, MapKind, MapSpec, NodeAt, Parameters,
  ParameterSpec, ParameterSpecs, Parsed, ReadColumn, Row, Rows, Source, TableSpecs,
} from '@vibe-agent-toolkit/schema/module-types';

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
