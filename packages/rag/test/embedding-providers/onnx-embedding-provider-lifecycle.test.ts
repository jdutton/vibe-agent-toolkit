/**
 * Behavioral unit tests for OnnxEmbeddingProvider's WASM session lifecycle.
 *
 * Mocks onnxruntime-web and the model-download/tokenizer utilities so these
 * tests exercise config effects (quantized, numThreads, modelPath) and
 * error/dispose paths without a real model download or WASM inference.
 */

import type * as UtilsIo from '@vibe-agent-toolkit/utils/io';
import { modelCacheDirectory } from '@vibe-agent-toolkit/utils/io';
import { errnoError } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import { OnnxEmbeddingProvider } from '../../src/embedding-providers/onnx-embedding-provider.js';
import {
  BertTokenizer,
  DEFAULT_ONNX_MODEL,
  DEFAULT_ONNX_QUANTIZED,
  ensureModelFiles,
} from '../../src/embedding-providers/onnx-utils.js';
import type * as OnnxUtils from '../../src/embedding-providers/onnx-utils.js';
import { loadOnnx } from '../../src/onnx-primitives.js';

const mockRelease = vi.fn();
const mockRun = vi.fn();
const mockSessionCreate = vi.fn();
const mockEnv = { wasm: { numThreads: 0 } };
/** What stops the library loading, or nothing. */
const library = vi.hoisted(() => ({ failure: undefined as Error | undefined, missing: undefined as Error | undefined }));

/** Why each model file was read. */
const readPurposes = vi.hoisted(() => [] as string[]);

/** What the model file holds: the planted path, as bytes. */
const modelBytes = (path: string): Uint8Array => new Uint8Array(Buffer.from(path));

vi.mock('@vibe-agent-toolkit/utils/io', async (original) => {
  const actual = await original<typeof UtilsIo>();
  return {
    ...actual,
    outside: { ...actual.outside, readFile: async (purpose: string, path: string) => {
      readPurposes.push(purpose);
      return modelBytes(path);
    } },
    resolvePackage: (from: string, specifier: string) => {
      if (library.missing !== undefined) throw library.missing;
      return actual.resolvePackage(from, specifier);
    },
  };
});

vi.mock('onnxruntime-web', () => ({
  Tensor: class MockTensor {
    constructor(
      public type: string,
      public data: unknown,
      public dims: readonly number[],
    ) {}
  },
  InferenceSession: {
    create: (bytes: Uint8Array) => mockSessionCreate(Buffer.from(bytes).toString()) as unknown,
  },
  get env() {
    if (library.failure !== undefined) throw library.failure;
    return mockEnv;
  },
}));

vi.mock('../../src/embedding-providers/onnx-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof OnnxUtils>();
  return {
    ...actual,
    ensureModelFiles: vi.fn(),
    BertTokenizer: {
      fromVocabFile: vi.fn(),
    },
  };
});

const mockEnsureModelFiles = vi.mocked(ensureModelFiles);
const mockFromVocabFile = vi.mocked(BertTokenizer.fromVocabFile);

const EMBEDDING_DIM = 384;
const SEQ_LEN = 2;

interface TokenizedBatch {
  inputIds: number[][];
  attentionMask: number[][];
  maxLen: number;
  truncatedTexts: number;
  droppedTokens: number;
}

/** Swappable per test so a batch can report truncation without a real model. */
let mockTokenizeBatch: (...args: unknown[]) => TokenizedBatch;

/**
 * A one-text tokenizer result that reports the given truncation numbers.
 * Assign to `mockTokenizeBatch` mid-test to change what the next batch loses.
 */
function batchLosing(truncatedTexts: number, droppedTokens: number): () => TokenizedBatch {
  return () => ({
    inputIds: [[101, 102]],
    attentionMask: [[1, 1]],
    maxLen: SEQ_LEN,
    truncatedTexts,
    droppedTokens,
  });
}

/**
 * Installs the happy-path mock surface (model files, tokenizer, session, run)
 * shared by every suite here. `firstBatch` decides what the first tokenized
 * batch reports as truncated — the only thing the suites disagree about.
 */
function installProviderMocks(firstBatch: () => TokenizedBatch): void {
  vi.clearAllMocks();
  readPurposes.length = 0;
  library.failure = undefined;
  library.missing = undefined;
  mockEnv.wasm.numThreads = 0;

  mockEnsureModelFiles.mockResolvedValue({
    modelPath: '/cache/model_quantized.onnx',
    vocabPath: '/cache/vocab.txt',
  });
  mockTokenizeBatch = firstBatch;
  mockFromVocabFile.mockResolvedValue({
    tokenizeBatch: (...args: unknown[]) => mockTokenizeBatch(...args),
  } as any);
  mockSessionCreate.mockResolvedValue({ run: mockRun, release: mockRelease });
  mockRun.mockResolvedValue({
    last_hidden_state: { data: new Float32Array(SEQ_LEN * EMBEDDING_DIM) },
  });
  mockRelease.mockResolvedValue(undefined);
}

const NO_TRUNCATION = batchLosing(0, 0);

describe('OnnxEmbeddingProvider - session lifecycle', () => {
  beforeEach(() => {
    installProviderMocks(NO_TRUNCATION);
  });

  it('looks for the default model in the default cache the ONNX test gate probes', async () => {
    // `onnxModelUnreachable` (test/onnx-model-gate.ts) decides whether a suite that embeds runs offline
    // by probing these same defaults; a provider looking elsewhere would make every
    // "cached" run download after all.
    const provider = new OnnxEmbeddingProvider();

    await provider.embed('hello');

    expect(mockEnsureModelFiles).toHaveBeenCalledWith(DEFAULT_ONNX_MODEL, modelCacheDirectory(), DEFAULT_ONNX_QUANTIZED);
  });

  it('dispose() before any embed call is a no-op', async () => {
    const provider = new OnnxEmbeddingProvider();

    await expect(provider.dispose()).resolves.toBeUndefined();

    expect(mockRelease).not.toHaveBeenCalled();
  });

  it('dispose() releases the WASM session after a successful embed', async () => {
    const provider = new OnnxEmbeddingProvider();
    await provider.embed('hello');

    await provider.dispose();

    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('reinitializes on the next embed() after dispose(), instead of reusing the released session', async () => {
    // A single provider instance may be shared across multiple RAG-provider
    // lifetimes (e.g. one shared local model amortized across several vector-DB
    // stores). Disposing it via one owner must not permanently break it for
    // whoever else still holds a reference and calls embed() again.
    const provider = new OnnxEmbeddingProvider();
    await provider.embed('hello');
    await provider.dispose();

    await provider.embed('hello again');

    expect(mockSessionCreate).toHaveBeenCalledTimes(2);
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('dispose() does not throw when initialization failed', async () => {
    mockEnsureModelFiles.mockRejectedValueOnce(new Error('network down'));
    const provider = new OnnxEmbeddingProvider();
    await expect(provider.embed('hello')).rejects.toThrow(/Failed to download ONNX model/);

    await expect(provider.dispose()).resolves.toBeUndefined();
    expect(mockRelease).not.toHaveBeenCalled();
  });

  it('asks once for a model that will not load, however many texts come, until dispose()', async () => {
    mockEnsureModelFiles.mockRejectedValueOnce(new Error('network down'));
    const provider = new OnnxEmbeddingProvider();
    // Both wait on the one load, and both are told how it ended.
    const together = await Promise.allSettled([provider.embed('a'), provider.embed('b')]);
    expect(together.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(mockEnsureModelFiles).toHaveBeenCalledTimes(1);

    await expect(provider.embed('c')).rejects.toThrow('network down');
    await expect(provider.embed('d')).rejects.toThrow('network down');
    expect(mockEnsureModelFiles).toHaveBeenCalledTimes(1);

    await provider.dispose();
    await expect(provider.embed('e')).resolves.toHaveLength(EMBEDDING_DIM);
    expect(mockEnsureModelFiles).toHaveBeenCalledTimes(2);
  });

  it('holds no session when the vocabulary will not load', async () => {
    mockFromVocabFile.mockRejectedValueOnce(new Error('no vocabulary'));
    const provider = new OnnxEmbeddingProvider();
    await expect(provider.embed('hello')).rejects.toThrow(/Failed to load ONNX model/);
    expect(mockSessionCreate).not.toHaveBeenCalled();
  });

  it('says the library is not installed only when it is not', async () => {
    library.missing = Object.assign(new Error("Cannot find module 'onnxruntime-web'"), { code: 'MODULE_NOT_FOUND' });
    await expect(new OnnxEmbeddingProvider().embed('hello')).rejects.toThrow('onnxruntime-web is not installed. Reinstall dependencies: npm install');

    library.missing = undefined;
    library.failure = errnoError('EACCES', 'open', 'ort.wasm');
    const failure = await new OnnxEmbeddingProvider().embed('hello').catch((error: unknown) => error as Error);
    expect(failure).toMatchObject({ message: expect.stringMatching(/^onnxruntime-web is installed, but it did not load: .*EACCES/u), cause: library.failure });
    expect(mockEnsureModelFiles).not.toHaveBeenCalled();
  });

  it('dispose() propagates a failure to release the session rather than leaking it silently', async () => {
    // The WASM backend has no finalizer: a session whose release() failed is
    // leaked for the life of the process. "Nothing to release" (init failed)
    // and "release refused" must not share one silent path.
    mockRelease.mockRejectedValueOnce(new Error('release refused'));
    const provider = new OnnxEmbeddingProvider();
    await provider.embed('hello');

    await expect(provider.dispose()).rejects.toThrow('release refused');
  });

  it.each([
    ['settles', (run: PromiseWithResolvers<unknown>) => run.resolve({ last_hidden_state: { data: new Float32Array(SEQ_LEN * EMBEDDING_DIM) } }), 'fulfilled'],
    ['fails', (run: PromiseWithResolvers<unknown>) => run.reject(new Error('run failed')), 'rejected'],
  ])('dispose() frees the session only once a run still using it %s', async (_how, end, status) => {
    const provider = new OnnxEmbeddingProvider();
    await provider.embed('warm');
    const run = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    mockRun.mockImplementationOnce(async () => {
      started.resolve();
      return await run.promise;
    });
    const embedding = Promise.allSettled([provider.embed('x')]);
    const disposed = provider.dispose();
    await started.promise;
    await new Promise(setImmediate);
    expect(mockRelease).not.toHaveBeenCalled();

    end(run);
    await disposed;
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect((await embedding)[0].status).toBe(status);
  });

  it('hands back a copy, whatever the library later writes in the same memory', async () => {
    const shared = Float32Array.of(1, 2);
    mockRun.mockResolvedValue({ y: { data: shared } });
    const model = await (await loadOnnx())(modelBytes('model'), 1);
    const first = await model.run({}, 'y');
    shared.fill(9);
    expect(first).toEqual(Float32Array.of(1, 2));
  });

  it('a run that starts after the release began is refused, and never reaches the library', async () => {
    const model = await (await loadOnnx())(modelBytes('model'), 1);
    const released = model.release();
    await expect(model.run({}, 'y')).rejects.toThrow('provider was closed');
    await released;
    expect(mockRun).not.toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['its own cache as its own state', {}, 'vatState'],
    ['a cache the operator named as theirs', { cacheDir: '/named/cache' }, 'operatorPath'],
    ['a model the operator named as theirs', { modelPath: '/named/model' }, 'operatorPath'],
  ])('reads %s', async (_what, config, purpose) => {
    await new OnnxEmbeddingProvider(config).embed('hello');
    expect(readPurposes).toEqual([purpose]);
  });

  it('quantized: true (the default) requests the quantized model file', async () => {
    const provider = new OnnxEmbeddingProvider();

    await provider.embed('hello');

    expect(mockEnsureModelFiles).toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
  });

  it('quantized: false requests the full-precision model file', async () => {
    const provider = new OnnxEmbeddingProvider({ quantized: false });

    await provider.embed('hello');

    expect(mockEnsureModelFiles).toHaveBeenCalledWith(expect.any(String), expect.any(String), false);
  });

  it('applies the numThreads config to the WASM runtime env', async () => {
    const provider = new OnnxEmbeddingProvider({ numThreads: 4 });

    await provider.embed('hello');

    expect(mockEnv.wasm.numThreads).toBe(4);
  });

  it('modelPath skips ensureModelFiles and loads directly from the given directory', async () => {
    const provider = new OnnxEmbeddingProvider({ modelPath: '/pre-downloaded/model' });

    await provider.embed('hello');

    expect(mockEnsureModelFiles).not.toHaveBeenCalled();
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.stringContaining('model_quantized.onnx'),
    );
  });

  it('wraps a session-creation failure with model context', async () => {
    mockSessionCreate.mockRejectedValueOnce(new Error('bad onnx file'));
    const provider = new OnnxEmbeddingProvider();

    await expect(provider.embed('hello')).rejects.toThrow(/Failed to load ONNX model/);
  });

  it('throws a descriptive error when the model does not return last_hidden_state', async () => {
    mockRun.mockResolvedValueOnce({});
    const provider = new OnnxEmbeddingProvider();

    await expect(provider.embed('hello')).rejects.toThrow(/last_hidden_state/);
  });
});

describe('OnnxEmbeddingProvider - truncation is observable', () => {
  const DROPPED_FIRST = 40;
  const DROPPED_SECOND = 2;

  beforeEach(() => {
    installProviderMocks(batchLosing(1, DROPPED_FIRST));
  });

  it('accumulates what the tokenizer silently threw away', async () => {
    const provider = new OnnxEmbeddingProvider();

    await provider.embed('a text far longer than the model can read');

    expect(provider.truncationStats).toEqual({
      textsEmbedded: 1,
      textsTruncated: 1,
      tokensDropped: DROPPED_FIRST,
    });
  });

  it('keeps accumulating across batches', async () => {
    const provider = new OnnxEmbeddingProvider();
    await provider.embed('first');
    mockTokenizeBatch = batchLosing(1, DROPPED_SECOND);

    await provider.embed('second');

    expect(provider.truncationStats).toEqual({
      textsEmbedded: 2,
      textsTruncated: 2,
      tokensDropped: DROPPED_FIRST + DROPPED_SECOND,
    });
  });

  it('calls onTruncation for every batch that loses content', async () => {
    const onTruncation = vi.fn();
    const provider = new OnnxEmbeddingProvider({ onTruncation });

    await provider.embed('too long');

    expect(onTruncation).toHaveBeenCalledTimes(1);
    expect(onTruncation).toHaveBeenCalledWith({
      textsInBatch: 1,
      textsTruncated: 1,
      tokensDropped: DROPPED_FIRST,
      maxInputTokens: 256,
      model: 'Xenova/all-MiniLM-L6-v2',
    });
  });

  it('does not call onTruncation when the batch fits', async () => {
    const onTruncation = vi.fn();
    mockTokenizeBatch = NO_TRUNCATION;
    const provider = new OnnxEmbeddingProvider({ onTruncation });

    await provider.embed('short');

    expect(onTruncation).not.toHaveBeenCalled();
    expect(provider.truncationStats.textsTruncated).toBe(0);
  });

  it('warns on stderr the first time content is dropped, and only once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const provider = new OnnxEmbeddingProvider();

      await provider.embed('too long');
      await provider.embed('also too long');

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/truncat/i);
    } finally {
      warn.mockRestore();
    }
  });

  it('stays silent when an explicit onTruncation handler owns reporting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const provider = new OnnxEmbeddingProvider({ onTruncation: () => undefined });

      await provider.embed('too long');

      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
