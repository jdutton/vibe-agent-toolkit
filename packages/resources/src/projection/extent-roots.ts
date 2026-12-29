/** Which root each file of a projection is under. */

import type { RunRoot } from './identity.js';
import type { QueryProjection } from './query-projection.js';

/** A path with the root it is relative to. */
export interface PlacedPath {
  readonly root: RunRoot;
  /** Relative to {@link root}, forward slashes. */
  readonly path: string;
}

/** What says which root an extent's realizations are under. */
export interface RootedExtents {
  /** The run's own, never the projection's rows: a stored row cannot say how this run's root was typed. */
  readonly roots: readonly RunRoot[];
  readonly resolutionContexts: readonly Pick<QueryProjection['resolutionContexts'][number], 'contextId' | 'rootId'>[];
}

/**
 * The root each extent's realizations are under: its resolution context's root, or the run's one
 * root when a realization's extent has none.
 *
 * @throws Error When an extent's root cannot be named
 */
export function rootsByExtent(projection: RootedExtents): (extentId: string) => RunRoot {
  const roots = new Map(projection.roots.map((root) => [root.id, root]));
  const rootIdOf = new Map(projection.resolutionContexts.map((context) => [context.contextId, context.rootId]));
  return (extentId) => {
    const rootId = rootIdOf.get(extentId) ?? (projection.roots.length === 1 ? projection.roots[0]?.id : undefined);
    const root = rootId === undefined ? undefined : roots.get(rootId);
    if (root === undefined) throw new Error(`The extent ${extentId} names no root in this projection, so its row-set routes have no root.`);
    return root;
  };
}
