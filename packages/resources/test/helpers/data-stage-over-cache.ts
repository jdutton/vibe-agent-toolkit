/**
 * The data stage run over real realizations and a run's content cache: one root, one extent, the
 * default routing, store off, no seams. What a test that seeds a fault in the population and reads
 * the stage's answer for it shares.
 */

import type { RunContentCache } from '../../src/projection/content-cache.js';
import {
  dataStageContentOf,
  NO_DATA_STAGE_SEAMS,
  runDataStage,
  type DataStageResult,
} from '../../src/projection/data-stage.js';
import { runRootOf } from '../../src/projection/identity.js';
import { dataRoutingFor, tsRoutingFor } from '../../src/projection/router.js';
import type { RowSetDemand } from '../../src/projection/row-set-instances.js';
import type { ResourceRealizationRow } from '../../src/schemas/projection-resources.js';

/** The stage's inputs, as `runDataStage` takes them. */
type DataStageInput = Parameters<typeof runDataStage>[0];

/** The projection slice the stage routes from. */
type DataStageProjection = DataStageInput['projection'];

/**
 * Run the data stage over `realizations`, each in the extent `extent-1` under `root`.
 *
 * @param input - The root, its realizations, the run's cache, the demand and the extractor
 * @returns The stage's answer
 */
export function dataStageOverCache(input: {
  readonly root: string;
  readonly realizations: readonly ResourceRealizationRow[];
  readonly cache: RunContentCache;
  readonly demand: RowSetDemand;
  readonly extractor: DataStageInput['extractor'];
}): Promise<DataStageResult> {
  return runDataStage({
    demand: input.demand,
    projection: {
      roots: [{ ...runRootOf(input.root), id: 'root-1' }],
      resolutionContexts: [{ contextId: 'extent-1', species: 'extent', kind: 'tree', rootId: 'root-1', extentContextId: null, role: 'primary' }],
      resourceRealizations: input.realizations,
    } as unknown as DataStageProjection,
    routing: { data: dataRoutingFor(undefined), ts: tsRoutingFor(undefined) },
    content: dataStageContentOf(input.cache),
    extractor: input.extractor,
    store: undefined,
    seams: NO_DATA_STAGE_SEAMS,
    maps: undefined,
  });
}
