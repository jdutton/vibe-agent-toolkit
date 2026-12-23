/**
 * A reconnect shows nobody a connection whose chunk table is not open yet.
 *
 * An operation that found one took it as ready: `deleteResource()` called while another operation
 * was reopening a closed provider saw no table, deleted nothing and resolved. The fake holds the
 * table's opening, so the overlap is there on every run.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LanceDBRAGProvider } from '../src/lancedb-rag-provider.js';

import { createStubEmbeddingProvider } from './test-helpers.js';

const fake = vi.hoisted(() => ({
  openTable: vi.fn<() => Promise<unknown>>(),
  deleteRows: vi.fn<(where: string) => Promise<void>>(),
  closeConnection: vi.fn<() => Promise<void>>(),
}));

vi.mock('../src/lancedb-primitives.js', () => ({
  openRagStore: async () => ({ tableNames: async () => ['rag_chunks'], openTable: fake.openTable, close: fake.closeConnection }),
}));

const table = { fields: async () => [], delete: fake.deleteRows, close: async () => undefined };

/** A provider that was opened, then closed. */
async function closedProvider(): Promise<LanceDBRAGProvider> {
  const provider = await LanceDBRAGProvider.create({ dbPath: '/nonexistent/vat-reconnect-db', embeddingProvider: createStubEmbeddingProvider() });
  await provider.close();
  return provider;
}

beforeEach(() => {
  vi.resetAllMocks();
  fake.openTable.mockResolvedValue(table);
  fake.deleteRows.mockResolvedValue();
  fake.closeConnection.mockResolvedValue();
});

describe('a provider reopening its connection', () => {
  it('deletes for a deleteResource() that overlaps the reopening', async () => {
    const provider = await closedProvider();
    const opening = Promise.withResolvers<void>();
    const held = Promise.withResolvers<unknown>();
    fake.openTable.mockImplementationOnce(() => {
      opening.resolve();
      return held.promise;
    });

    const overlapping = Promise.allSettled([provider.getStats()]);
    await opening.promise;
    await provider.deleteResource('a');

    expect(fake.deleteRows).toHaveBeenCalledWith("resourceid = 'a'");
    held.resolve(table);
    await overlapping;
  });

  it('closes the connection when the table will not open, and the next operation tries again', async () => {
    const provider = await closedProvider();
    fake.closeConnection.mockClear();
    fake.openTable.mockRejectedValueOnce(new Error('no table'));

    await expect(provider.deleteResource('a')).rejects.toThrow('no table');
    expect(fake.closeConnection).toHaveBeenCalledTimes(1);
    expect(fake.deleteRows).not.toHaveBeenCalled();

    await provider.deleteResource('a');
    expect(fake.deleteRows).toHaveBeenCalledWith("resourceid = 'a'");
  });
});
