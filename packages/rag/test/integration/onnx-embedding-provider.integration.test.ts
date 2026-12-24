/**
 * Integration Tests for OnnxEmbeddingProvider
 *
 * These tests use real ONNX Runtime (onnxruntime-web WASM) inference with the
 * all-MiniLM-L6-v2 model. First run downloads model files (~23MB, int8-quantized).
 */

import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { safePath } from '@vibe-agent-toolkit/utils';
import { atLeastTierTimeout } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, inject, it } from 'vitest';

import { OnnxEmbeddingProvider } from '../../src/embedding-providers/onnx-embedding-provider.js';
import { onnxModelUnreachable } from '../onnx-model-gate.js';

import { assertBatchEmbedding, assertUnitMagnitude } from './embedding-test-helpers.js';

/**
 * Cosine similarity between two normalized vectors.
 * For L2-normalized vectors, dot product equals cosine similarity.
 */
function cosineSimilarity(a: number[], b: number[]): number {
  return a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
}

describe('OnnxEmbeddingProvider - Integration Tests', () => {
  // Model download can take a while on first run
  const provider = new OnnxEmbeddingProvider();

  it.skipIf(onnxModelUnreachable())(
    'should embed a single text',
    async () => {
      const embedding = await provider.embed('Hello world');

      expect(embedding).toBeInstanceOf(Array);
      expect(embedding).toHaveLength(384);
      expect(embedding.every((n) => typeof n === 'number')).toBe(true);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );

  it.skipIf(onnxModelUnreachable())(
    'should embed batch of texts',
    async () => {
      await assertBatchEmbedding(provider, 384);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );

  it.skipIf(onnxModelUnreachable())(
    'should produce normalized embeddings (magnitude close to 1)',
    async () => {
      const embedding = await provider.embed('Test embedding normalization');

      assertUnitMagnitude(embedding);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );

  it.skipIf(onnxModelUnreachable())(
    'should produce different embeddings for different texts',
    async () => {
      const embedding1 = await provider.embed('cat');
      const embedding2 = await provider.embed('quantum mechanics');

      expect(embedding1).not.toEqual(embedding2);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );

  it.skipIf(onnxModelUnreachable())(
    'should produce similar embeddings for similar texts',
    async () => {
      const embeddingCat = await provider.embed('cat');
      const embeddingKitten = await provider.embed('kitten');
      const embeddingSpaceship = await provider.embed('spaceship');

      const similarityCatKitten = cosineSimilarity(embeddingCat, embeddingKitten);
      const similarityCatSpaceship = cosineSimilarity(embeddingCat, embeddingSpaceship);

      // cat-kitten should be more similar than cat-spaceship
      expect(similarityCatKitten).toBeGreaterThan(similarityCatSpaceship);
      expect(similarityCatKitten).toBeGreaterThan(0.5);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );

  it.skipIf(onnxModelUnreachable())(
    'should be deterministic (same text produces same embedding)',
    async () => {
      const text = 'Deterministic test for ONNX embeddings';
      const embedding1 = await provider.embed(text);
      const embedding2 = await provider.embed(text);

      expect(embedding1).toEqual(embedding2);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );

  it(
    'should handle empty batch',
    async () => {
      const embeddings = await provider.embedBatch([]);

      expect(embeddings).toEqual([]);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );

  it.skipIf(onnxModelUnreachable())(
    'should handle long text (500+ characters)',
    async () => {
      const longText = 'This is a test sentence for embedding generation. '.repeat(15);
      expect(longText.length).toBeGreaterThan(500);

      const embedding = await provider.embed(longText);

      expect(embedding).toHaveLength(384);
      expect(embedding.every((n) => typeof n === 'number')).toBe(true);
    },
    atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
  );
});

/** The built package: a child process has no loader for the sources. */
const BUILT = pathToFileURL(safePath.join(import.meta.dirname, '../../dist/index.js')).href;

/** Dispose a provider while it embeds, the dispose a little later each time, then embed once more. */
const DISPOSED_WHILE_EMBEDDING = `
  import { OnnxEmbeddingProvider } from ${JSON.stringify(BUILT)};
  const provider = new OnnxEmbeddingProvider();
  const ends = [];
  const round = async (later) => {
    await provider.embed('warm');
    const embedding = provider.embed('some text').then(({ length }) => length, ({ message }) => message);
    for (let at = 0; at < later; at++) await null;
    await provider.dispose();
    ends.push(await embedding);
    if (later < 12) await round(later + 1);
  };
  await round(0);
  ends.push((await provider.embed('again')).length);
  await provider.dispose();
  console.log(JSON.stringify(ends));`;

it.skipIf(onnxModelUnreachable())(
  'disposed while it embeds, it ends: the embed is answered or refused, and the next one works',
  async () => {
    // In a process of its own, killed when it takes too long: the hang this is for stops every timer in it.
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', DISPOSED_WHILE_EMBEDDING], { timeout: 100_000, killSignal: 'SIGKILL' });
    const ends = JSON.parse(stdout) as unknown[];
    expect(ends).toHaveLength(14);
    expect(ends.filter((end) => end !== 384 && !String(end).includes('provider was closed'))).toEqual([]);
    expect(ends.at(-1)).toBe(384);
  },
  atLeastTierTimeout(inject('tierTestTimeout'), 120_000),
);
