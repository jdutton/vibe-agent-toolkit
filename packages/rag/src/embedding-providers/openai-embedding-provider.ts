/**
 * OpenAI Embedding Provider
 *
 * Uses OpenAI API for high-quality embedding generation.
 * Requires API key and internet connection.
 */

import type { EmbeddingProvider } from '../interfaces/embedding.js';

import { type EmbeddingService, embeddingService, requestEmbeddings } from './openai-request.js';

/**
 * Configuration for OpenAIEmbeddingProvider
 */
export interface OpenAIEmbeddingConfig {
  /** OpenAI API key. `OPENAI_API_KEY` is read when this is `undefined`, not when it is empty. */
  apiKey: string | undefined;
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

  /** Private to the engine, so that a provider that is printed does not show the key. */
  readonly #service: EmbeddingService;
  /** Only a configured size is sent: a model that has one size may refuse to be asked for it. */
  private readonly askedDimensions: number | undefined;

  /**
   * Create OpenAIEmbeddingProvider. A key or a base URL that cannot be used
   * surfaces with the first embed.
   *
   * @param config - Configuration with API key
   */
  constructor(config: OpenAIEmbeddingConfig) {
    this.model = config.model ?? 'text-embedding-3-small';
    this.dimensions = config.dimensions ?? MODEL_DIMENSIONS[this.model] ?? 1536;
    this.maxInputTokens = MODEL_INPUT_TOKEN_LIMITS[this.model] ?? FALLBACK_INPUT_TOKEN_LIMIT;
    this.askedDimensions = config.dimensions;
    this.#service = embeddingService(config.apiKey);
  }

  /** One API call. */
  private async request(input: string | string[]): Promise<number[][]> {
    return await requestEmbeddings(this.#service, { model: this.model, input, dimensions: this.askedDimensions });
  }

  /**
   * Embed a single text chunk
   *
   * @param text - Text to embed
   * @returns Vector embedding
   */
  async embed(text: string): Promise<number[]> {
    // One text has exactly one vector, or the request fails.
    return (await this.request(text)).flat();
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

    return await this.request(texts);
  }
}
