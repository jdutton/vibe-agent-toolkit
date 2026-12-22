/**
 * What OpenAIEmbeddingProvider keeps between calls: a client that was built, never a failure to build one.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenAIEmbeddingProvider } from '../../src/embedding-providers/openai-embedding-provider.js';

const sdk = vi.hoisted(() => ({ built: 0, refusal: undefined as Error | undefined }));

vi.mock('openai', () => ({
  OpenAI: class {
    embeddings = { create: () => Promise.resolve({ data: [{ embedding: [1] }] }) };

    constructor() {
      sdk.built++;
      if (sdk.refusal !== undefined) throw sdk.refusal;
    }
  },
}));

describe('the client an OpenAIEmbeddingProvider keeps', () => {
  beforeEach(() => {
    sdk.built = 0;
    sdk.refusal = undefined;
  });

  it('is built again by the next call after credentials were refused', async () => {
    const provider = new OpenAIEmbeddingProvider({ apiKey: 'key' });
    sdk.refusal = new Error('Missing credentials');
    await expect(provider.embed('one')).rejects.toBe(sdk.refusal);

    sdk.refusal = undefined;

    await expect(provider.embed('one')).resolves.toEqual([1]);
  });

  it('is built once however many calls use it', async () => {
    const provider = new OpenAIEmbeddingProvider({ apiKey: 'key' });

    await Promise.all([provider.embed('one'), provider.embedBatch(['two'])]);
    await provider.embed('three');

    expect(sdk.built).toBe(1);
  });
});
