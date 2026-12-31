/**
 * The query lane over a projection already in hand, one made in memory or one a run populated:
 * `askPopulatedProjection` in process, with no store. Shared by the unit and integration tiers.
 */

import {
  isProjectionTable,
  NO_GIT_MEMBERS,
  runRootOf,
  storedRelationSpecs,
  withPopulationRun,
  type ContentState,
  type Projection,
  type QueryProjection,
} from '@vibe-agent-toolkit/resources';
import { queryProjectionOf } from '@vibe-agent-toolkit/resources/testing';

import { createLogger } from '../../src/utils/logger.js';
import { askPopulatedProjection } from '../../src/utils/projection-query.js';

type Asked = typeof askPopulatedProjection;
/** What a test asks, given the lane's asker and the findings of the files that have no rows. */
type AskedWork<T> = (ask: Parameters<Parameters<Asked>[1]>[0], rowSetFindings: Parameters<NonNullable<Parameters<Asked>[0]['onPopulated']>>[0]['rowSetFindings']) => T;

/** The paths a fixture realizes, with the state the population left each in. Every one unkeyed; an unreadable one was found gone. */
export type Realized = ReadonlyArray<readonly [path: string, state: ContentState]>;

/** A projection with one root at `root` and the given unkeyed realizations. */
function projectionOf(root: string, realized: Realized): QueryProjection {
  const { id: rootId, real } = runRootOf(root);
  const tables = Object.fromEntries(storedRelationSpecs().filter(isProjectionTable).map((spec) => [spec.key, []]));
  return queryProjectionOf({
    ...tables,
    roots: [{ id: rootId, path: real }],
    resolutionContexts: [{ contextId: 'extent-1', species: 'extent', kind: 'tree', rootId, extentContextId: null, role: 'primary' }],
    resourceRealizations: realized.map(([path, contentState]) => ({
      extentId: 'extent-1', path, contentState, contentKey: null, contentFaultClass: contentState === 'unreadable' ? 'absent' : null, mime: 'application/json',
    })),
  } as unknown as Projection);
}

/**
 * Run `work` over `realized` with `statements` declared, store off.
 *
 * @param options - The run
 * @param options.root - The corpus root, whose config routes the instance
 * @param options.realized - The realizations
 * @param options.statements - Every statement the run may ask
 * @param work - The caller's work
 * @returns What `work` returns
 */
export function askOverRealized<T>(
  options: { readonly root: string; readonly realized: Realized; readonly statements: readonly string[] },
  work: AskedWork<T>,
): Promise<T> {
  const { root, realized, statements } = options;
  return askOverProjection({ root, projection: projectionOf(root, realized), statements, privateDirectory: undefined }, work);
}

/** The modules of a run whose statements reach no map and no reduce. */
export const NO_MODULES = { maps: { loaded: undefined, refusals: new Map() }, reduces: new Map() } as const;

/**
 * Run `work` over `projection` with `statements` declared, as a run that has no store.
 *
 * @param options - The run
 * @param options.root - The corpus root, whose config routes the instance
 * @param options.projection - Its rows
 * @param options.statements - Every statement the run may ask
 * @param options.privateDirectory - Where a run that lost its store makes its private file, or
 *   undefined for a run that was given none
 * @param work - The caller's work
 * @returns What `work` returns
 */
export function askOverProjection<T>(
  options: Pick<Parameters<typeof askPopulatedProjection<T>>[0], 'root' | 'projection' | 'statements' | 'privateDirectory'>,
  work: AskedWork<T>,
): Promise<T> {
  let findings: Parameters<AskedWork<T>>[1] = [];
  return withPopulationRun(NO_GIT_MEMBERS, (populationRun) => askPopulatedProjection(
    {
      ...options,
      modules: NO_MODULES,
      blobReferences: { rows: [] },
      outcome: { population: 'derived' },
      logger: createLogger(),
      base: undefined,
      cache: undefined,
      keepsRowSetsPrivately: options.privateDirectory !== undefined,
      foundTooFull: () => undefined, watched: undefined, modulesPrinted: undefined,
      onPopulated: ({ rowSetFindings }) => { findings = rowSetFindings; },
      populationRun,
      populationStart: performance.now(),
    },
    (ask) => work(ask, findings),
  ));
}

/**
 * What `ask` threw, or undefined when it returned.
 *
 * @param ask - The statement's run
 * @returns The thrown value
 */
export function thrownBy(ask: () => unknown): unknown {
  try {
    ask();
  } catch (error) {
    return error;
  }
  return undefined;
}

/**
 * What a statement whose CTE takes `name` throws, over an empty projection at `root`: a relation the
 * run can refuse is reserved, so the CTE is refused before it runs.
 *
 * @param root - The corpus root
 * @param name - The relation's SQL name
 * @returns The thrown value
 */
export function cteRefusalOf(root: string, name: string): Promise<unknown> {
  const sql = `WITH ${name} AS (SELECT 1 AS x) SELECT x FROM ${name}`;
  return askOverRealized({ root, realized: [], statements: [sql] }, (ask) => thrownBy(() => ask(sql)));
}
