/**
 * Operations of one provider that overlap: `close()` and `clear()` take the
 * connection, the tables and the directory from under whatever is running, so
 * they wait for it, and whatever is called after them waits for them.
 *
 * Real LanceDB: the claims are about what is left on the disk.
 */

import { setTimeout as delay } from 'node:timers/promises';

import type { EmbeddingProvider } from '@vibe-agent-toolkit/rag';
import type { ResourceMetadata } from '@vibe-agent-toolkit/resources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LanceDBRAGProvider } from '../../src/lancedb-rag-provider.js';
import { createResourceWithLinks, createStubEmbeddingProvider, setupLanceDBTestSuite } from '../test-helpers.js';

const suite = setupLanceDBTestSuite();
beforeEach(suite.beforeEach);
afterEach(suite.afterEach);

const IDS = ['a', 'b', 'c', 'd'];
const FROM_INSIDE = /from inside an operation of the same provider/;

/** One resource of one chunk per id. */
function resourcesNamed(ids: readonly string[]): Promise<ResourceMetadata[]> {
  return Promise.all(ids.map((id) => createResourceWithLinks(suite.tempDir, `${id}.md`, `# ${id}\n\nprose ${id}\n`, id)));
}

/** The suite's provider, over the stub embedder with `overrides`. */
async function openWith(overrides: Partial<EmbeddingProvider>): Promise<LanceDBRAGProvider> {
  suite.provider = await LanceDBRAGProvider.create({
    dbPath: suite.dbPath,
    storeDocuments: true,
    embeddingProvider: { ...createStubEmbeddingProvider(), ...overrides },
  });
  return suite.provider;
}

/** An `embedBatch` that runs `during` inside its `nth` call, before it answers. */
function embedBatchWith(nth: number, during: () => Promise<unknown>): Pick<EmbeddingProvider, 'embedBatch'> {
  const { embedBatch } = createStubEmbeddingProvider();
  let calls = 0;
  return {
    embedBatch: async (texts) => {
      calls++;
      if (calls === nth) await during();
      return embedBatch(texts);
    },
  };
}

/** An index run of `IDS` stopped inside its second embed until `resume()`. */
async function heldIndexRun() {
  const reached = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const provider = await openWith(
    embedBatchWith(2, () => {
      reached.resolve();
      return held.promise;
    }),
  );
  const order: string[] = [];
  const track = async <T>(name: string, operation: Promise<T>): Promise<T> => {
    try {
      return await operation;
    } finally {
      order.push(name);
    }
  };
  const indexed = track('index', provider.indexResources(await resourcesNamed(IDS), suite.content));
  await reached.promise;
  return {
    provider,
    order,
    track,
    indexed,
    /** Lets `overlapping` finish if it does not wait for the run, so that a provider that lets it is caught. */
    resume: async (overlapping: Promise<unknown>) => {
      await Promise.race([overlapping, delay(200)]);
      held.resolve();
    },
  };
}

/** The ids a fresh provider over the same database finds, sorted. */
async function idsOnDisk(): Promise<string[]> {
  const reader = await LanceDBRAGProvider.create({ dbPath: suite.dbPath, embeddingProvider: createStubEmbeddingProvider() });
  try {
    const { totalChunks } = await reader.getStats();
    if (totalChunks === 0) return [];
    const { chunks } = await reader.query({ text: 'prose', limit: 100 });
    return chunks.map((chunk) => chunk.resourceId).sort((x, y) => x.localeCompare(y));
  } finally {
    await reader.close();
  }
}

describe('close() and clear() while indexResources() runs', () => {
  it('clear() waits for the run, then removes all of it', async () => {
    const { provider, order, track, indexed, resume } = await heldIndexRun();

    const cleared = track('clear', provider.clear());
    await resume(cleared);
    const result = await indexed;
    await cleared;

    expect(order).toEqual(['index', 'clear']);
    expect(result).toMatchObject({ resourcesIndexed: 4, errors: [] });
    expect(await idsOnDisk()).toEqual([]);
    await provider.indexResources(await resourcesNamed(['later']), suite.content);
    expect(await idsOnDisk()).toEqual(['later']);
  });

  it('close() waits for the run, which writes every resource it counts', async () => {
    const { provider, order, track, indexed, resume } = await heldIndexRun();

    const closed = track('close', provider.close());
    await resume(closed);
    const result = await indexed;
    await closed;

    expect(order).toEqual(['index', 'close']);
    expect(result).toMatchObject({ resourcesIndexed: 4, chunksCreated: 4, errors: [] });
    expect(await idsOnDisk()).toEqual(IDS);
  });

  it('what is called after a waiting clear() runs after it, in the order of the calls', async () => {
    const { provider, order, track, indexed, resume } = await heldIndexRun();
    const later = await resourcesNamed(['later']);

    const cleared = track('clear', provider.clear());
    const all = [
      cleared,
      track('second index', provider.indexResources(later, suite.content)),
      track('close', provider.close()),
      track('stats', provider.getStats()),
      track('second close', provider.close()),
      track('query', provider.query({ text: 'prose' })),
      track('third close', provider.close()),
      track('delete', provider.deleteResource('later')),
      track('fourth close', provider.close()),
      track('document', provider.getDocument('later')),
    ] as const;
    await resume(cleared);
    await indexed;
    const [, , , stats, , found, , , , document] = await Promise.all(all);

    expect(order).toEqual([
      'index', 'clear', 'second index', 'close', 'stats', 'second close', 'query', 'third close', 'delete', 'fourth close', 'document',
    ]);
    expect(stats.totalChunks).toBe(1);
    expect(found.chunks.map((chunk) => chunk.resourceId)).toEqual(['later']);
    expect(document).toBeNull();
    expect(await idsOnDisk()).toEqual([]);
  });

  it('a clear() that onProgress starts runs when the run is over', async () => {
    const provider = await openWith({});
    const clears: Promise<void>[] = [];

    const result = await provider.indexResources(await resourcesNamed(IDS), suite.content, ({ current }) => {
      if (current === 2) clears.push(provider.clear());
    });
    expect(clears).toHaveLength(1);
    await Promise.all(clears);

    expect(result).toMatchObject({ resourcesIndexed: 4, errors: [] });
    expect(await idsOnDisk()).toEqual([]);
  });
});

describe('a call from inside an operation of the same provider', () => {
  it.each(['clear', 'close'] as const)('%s() is refused, awaited or not, and the run loses nothing', async (method) => {
    const refusals: Promise<unknown>[] = [];
    const provider = await openWith(
      embedBatchWith(4, async () => {
        refusals.push(expect(provider[method]()).rejects.toThrow(FROM_INSIDE));
        await expect(provider[method]()).rejects.toThrow(FROM_INSIDE);
      }),
    );

    const result = await provider.indexResources(await resourcesNamed(IDS), suite.content);
    await Promise.all(refusals);

    expect(refusals).toHaveLength(1);
    expect(result).toMatchObject({ resourcesIndexed: 4, errors: [] });
    expect(await idsOnDisk()).toEqual(IDS);
  });

  it('a read is answered at once, even while a close() waits for the run', async () => {
    const closes: Promise<void>[] = [];
    const seen: number[] = [];
    const calledClose = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const provider = await openWith(
      embedBatchWith(3, async () => {
        reached.resolve();
        await calledClose.promise;
        seen.push((await provider.getStats()).totalChunks);
      }),
    );

    const indexed = provider.indexResources(await resourcesNamed(IDS), suite.content);
    await reached.promise;
    closes.push(provider.close());
    calledClose.resolve();

    expect(await indexed).toMatchObject({ resourcesIndexed: 4, errors: [] });
    await Promise.all(closes);
    expect(seen).toEqual([2]);
    expect(await idsOnDisk()).toEqual(IDS);
  });
});

describe('an operation that fails', () => {
  it('leaves nothing waiting', async () => {
    let disposals = 0;
    const provider = await openWith({
      embed: () => Promise.reject(new Error('no embedding')),
      dispose: () => {
        disposals++;
        return disposals === 1 ? Promise.reject(new Error('no disposal')) : Promise.resolve();
      },
    });
    await provider.indexResources(await resourcesNamed(['a']), suite.content);

    const outcomes = await Promise.allSettled([provider.query({ text: 'prose' }), provider.clear(), provider.getStats(), provider.clear()]);

    expect(outcomes.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'fulfilled', 'fulfilled']);
    expect(await idsOnDisk()).toEqual([]);
  });
});
