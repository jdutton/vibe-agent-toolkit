/**
 * OpenAI Embedding Provider
 *
 * Uses OpenAI API for high-quality embedding generation.
 * Requires API key and internet connection.
 */

import { isVatError, safePath } from '@vibe-agent-toolkit/utils';
import { resolveAssetReference, resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';

import type { EmbeddingProvider } from '../interfaces/embedding.js';

/**
 * Configuration for OpenAIEmbeddingProvider
 */
export interface OpenAIEmbeddingConfig {
  /** OpenAI API key */
  apiKey: string;
  /** Model name (default: text-embedding-3-small). Supports text-embedding-3-small, text-embedding-3-large, text-embedding-ada-002, etc. */
  model?: string;
  /** Custom dimensions (only for text-embedding-3-* models) */
  dimensions?: number;
}

/**
 * Model dimensions map
 */
const MODEL_DIMENSIONS: Record<string, number> = {
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
};

/**
 * Maximum input tokens per request, per model.
 *
 * The third-generation models take 8192; ada-002 takes 8191. That off-by-one is
 * the entire provenance of the 8191 that used to be hardcoded into the chunker
 * and applied to every provider, local models included.
 */
const MODEL_INPUT_TOKEN_LIMITS: Record<string, number> = {
  'text-embedding-3-small': 8192,
  'text-embedding-3-large': 8192,
  'text-embedding-ada-002': 8191,
};

/** Lowest documented OpenAI embedding limit — the safe answer for an unknown model. */
const FALLBACK_INPUT_TOKEN_LIMIT = 8191;

/** The part of the OpenAI SDK's client this provider calls. */
interface OpenAIClient {
  embeddings: {
    create: (params: {
      model: string;
      input: string | string[];
      dimensions?: number;
    }) => Promise<{
      data: Array<{ embedding: number[] }>;
    }>;
  };
}

const OPENAI_MANIFEST = 'openai/package.json';

/**
 * Whether the `openai` package is there at all. A failed import has one code whether `openai` or
 * something it imports is missing, so the package is looked up on its own: the resolver answers an
 * absent unscoped package with the plain path, and throws only about a package it found.
 */
function openaiIsInstalled(): boolean {
  const here = resolveFromImportMeta(import.meta.url, '.');
  try {
    return resolveAssetReference(OPENAI_MANIFEST, here) !== safePath.resolve(here, OPENAI_MANIFEST);
  } catch (error) {
    if (!isVatError(error)) throw error;
    return true;
  }
}

/** Import the optional `openai` peer and build its client; any failure but its absence is thrown as it came. */
async function connect(apiKey: string): Promise<OpenAIClient> {
  const { OpenAI } = await import('openai').catch((error: unknown): never => {
    if (openaiIsInstalled()) throw error;
    throw new Error('OpenAI SDK not installed. Install with: bun add openai', { cause: error });
  });
  return new OpenAI({ apiKey });
}

/**
 * OpenAIEmbeddingProvider
 *
 * Cloud-based embedding generation using OpenAI API.
 * Default model: text-embedding-3-small (1536 dimensions)
 *
 * Benefits:
 * - State-of-art quality
 * - Well-tested, production-ready
 * - Higher dimensions for better accuracy
 *
 * Considerations:
 * - Requires API key
 * - API cost per token
 * - Network latency
 * - Rate limits
 */
export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'openai';
  readonly model: string;
  readonly dimensions: number;
  readonly maxInputTokens: number;

  private readonly apiKey: string;
  private client: Promise<OpenAIClient> | undefined;

  /**
   * Create OpenAIEmbeddingProvider. The `openai` package is loaded by the first
   * embed, so a missing package or a rejected key surfaces there.
   *
   * @param config - Configuration with API key
   */
  constructor(config: OpenAIEmbeddingConfig) {
    this.model = config.model ?? 'text-embedding-3-small';
    this.dimensions = config.dimensions ?? MODEL_DIMENSIONS[this.model] ?? 1536;
    this.maxInputTokens = MODEL_INPUT_TOKEN_LIMITS[this.model] ?? FALLBACK_INPUT_TOKEN_LIMIT;
    this.apiKey = config.apiKey;
  }

  /** The client the first call builds, kept for the rest. A failure to build it is not: the next call tries again. */
  private connected(): Promise<OpenAIClient> {
    this.client ??= connect(this.apiKey).catch((error: unknown): never => {
      this.client = undefined;
      throw error;
    });
    return this.client;
  }

  /** One API call. */
  private async request(input: string | string[]): Promise<Array<{ embedding: number[] }>> {
    const { embeddings } = await this.connected();
    const { data } = await embeddings.create({ model: this.model, input, dimensions: this.dimensions });
    return data;
  }

  /**
   * Embed a single text chunk
   *
   * @param text - Text to embed
   * @returns Vector embedding
   */
  async embed(text: string): Promise<number[]> {
    const [firstItem] = await this.request(text);
    if (!firstItem) {
      throw new Error('OpenAI API returned no embeddings');
    }
    return firstItem.embedding;
  }

  /**
   * Embed multiple text chunks efficiently
   *
   * Uses OpenAI's batch API for better performance.
   *
   * @param texts - Array of texts to embed
   * @returns Array of vector embeddings
   */
  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    return (await this.request(texts)).map((item) => item.embedding);
  }
}
