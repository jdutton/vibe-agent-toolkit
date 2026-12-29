/** A failed read of what a run keeps in its store refuses the whole run, not the phase that met it. */

import { rowSetIdOf, type FactStore, type RunPopulation } from '@vibe-agent-toolkit/resources';
import { testContentKey } from '@vibe-agent-toolkit/resources/testing';
import { PROJECTION_STORE_ENV } from '@vibe-agent-toolkit/utils/io';
import { expect, it, vi } from 'vitest';

import type * as ProjectionStore from '../../src/utils/projection-store.js';
import { isRunRefusal, NO_HOME_SETTLED_LISTENER, withRunContext } from '../../src/utils/resource-loader.js';

vi.mock('../../src/utils/projection-store.js', async (original) => {
  const reject = (): Promise<never> => Promise.reject(new TypeError('a defect'));
  const store = { readBlobFacts: reject, readRowSets: reject, readMapRowSets: reject } as unknown as FactStore;
  return {
    ...(await original<typeof ProjectionStore>()),
    withLazyPopulationCache: (_options: unknown, work: (cacheOf: () => Promise<unknown>) => unknown) => work(() => Promise.resolve({ store })),
  };
});

type Reads = NonNullable<Awaited<ReturnType<RunPopulation['storeReads']>>>;
const READS: ReadonlyArray<readonly [string, (reads: Reads) => Promise<unknown>]> = [
  ['row sets', (reads) => reads.rowSets([rowSetIdOf(testContentKey('none', 'a'), 'data', 'json')], { tables: ['dataFiles'] })],
  ['maps\' row sets', (reads) => reads.mapSets([])],
];

it.each(READS)('is so for the %s', async (_name, read) => {
  vi.stubEnv(PROJECTION_STORE_ENV, 'on');
  const options = { verb: 'resources validate', projectionStore: 'on-demand', root: '/made-up', tree: 'writes', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER } as const;
  const error: unknown = await withRunContext(options, async ({ population }) => {
    const reads = await population.storeReads();
    return reads === undefined ? 'no store' : await read(reads).catch((thrown: unknown) => thrown);
  });
  vi.unstubAllEnvs();
  expect([error, isRunRefusal(error)]).toEqual([expect.objectContaining({ code: 'PROJECTION_STORE_READ_FAILED' }), true]);
});
