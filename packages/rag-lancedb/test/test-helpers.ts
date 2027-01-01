/**
 * Shared test utilities for rag-lancedb tests.
 *
 * Provides common helpers for creating test fixtures, temporary directories,
 * and resource metadata to avoid duplication across test files.
 */

import { existsSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';


import type { EmbeddingProvider } from '@vibe-agent-toolkit/rag';
import type { ContentTransformOptions, LinkType, ResourceMetadata } from '@vibe-agent-toolkit/resources';
import { computeContentKey, NO_GIT_MEMBERS, parseFileCached, parserKindForPath, RunContentCache } from '@vibe-agent-toolkit/resources';
import { testDecision } from '@vibe-agent-toolkit/resources/testing';
import { safePath } from '@vibe-agent-toolkit/utils';
import { createTempDirAsync } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect } from 'vitest';
import { z, type ZodObject, type ZodType } from 'zod';

import { onnxModelUnreachable } from '../../rag/test/onnx-model-gate.js';
import { LanceDBRAGProvider } from '../src/lancedb-rag-provider.js';

/**
 * Create a temporary directory for test database.
 *
 * @returns Absolute path to the temporary directory
 *
 * @example
 * const tempDir = await createTempDir();
 * const dbPath = safePath.join(tempDir, 'db');
 */
export function createTempDir(): Promise<string> {
  return createTempDirAsync('rag-lancedb-test-');
}

/**
 * Create test ResourceMetadata from a file path.
 *
 * Parses the markdown file to extract metadata (headings, size, tokens, etc.)
 * and constructs a complete ResourceMetadata object.
 *
 * @param filePath - Absolute path to the markdown file
 * @param resourceId - Optional custom resource ID (defaults to 'test-1')
 * @returns Complete ResourceMetadata object with all required fields
 *
 * @example
 * const resource = await createTestResource('/tmp/test.md', 'my-doc');
 */
export async function createTestResource(
  filePath: string,
  resourceId = 'test-1'
): Promise<ResourceMetadata> {
  const parseResult = await parseFileCached(testDecision(filePath, 'markdown'), { dispatcher: undefined });
  return {
    id: resourceId,
    filePath,
    links: parseResult.links,
    headings: parseResult.headings,
    frontmatter: parseResult.frontmatter, // Include frontmatter from parsing
    sizeBytes: parseResult.sizeBytes,
    estimatedTokenCount: parseResult.estimatedTokenCount,
    modifiedAt: new Date(),
    // The registry's content key of the bytes the parse read, as admission records it:
    // the indexer refuses a resource whose bytes no longer key to it.
    contentKey: fileContentKey(filePath),
  };
}

/**
 * Create a test markdown file with content.
 *
 * Writes a markdown file to the specified directory and returns the full path.
 * Useful for creating test fixtures with specific content.
 *
 * @param tempDir - Directory where the file should be created
 * @param filename - Name of the file (e.g., 'test.md')
 * @param content - Markdown content to write
 * @returns Absolute path to the created file
 *
 * @example
 * const filePath = await createTestMarkdownFile(
 *   tempDir,
 *   'test.md',
 *   '# Title\n\nContent'
 * );
 */
export async function createTestMarkdownFile(
  tempDir: string,
  filename: string,
  content: string
): Promise<string> {
  const filePath = safePath.join(tempDir, filename);
  await writeFile(filePath, content);
  return filePath;
}

/**
 * Create a ContentTransformOptions with a single link rewrite rule for local files.
 *
 * @param template - Handlebars template for rewritten links (e.g. '{{link.text}} (see: {{link.href}})')
 * @param matchType - Link type to match (defaults to 'local_file')
 * @returns ContentTransformOptions ready to pass to LanceDBRAGProvider.create()
 */
export function createLinkRewriteTransform(
  template: string,
  matchType: LinkType = 'local_file'
): ContentTransformOptions {
  return {
    linkRewriteRules: [
      {
        match: { type: matchType },
        template,
      },
    ],
  };
}

/**
 * Create a markdown file with links and return a complete ResourceMetadata.
 *
 * Combines createTestMarkdownFile + createTestResource into a single call.
 * Useful for tests that need resources with parsed link metadata.
 *
 * @param tempDir - Temporary directory for the file
 * @param filename - Filename to create
 * @param content - Markdown content (typically containing links)
 * @param resourceId - Optional resource ID (defaults to 'test-1')
 * @returns ResourceMetadata with populated links array
 */
export async function createResourceWithLinks(
  tempDir: string,
  filename: string,
  content: string,
  resourceId = 'test-1',
): Promise<ResourceMetadata> {
  const filePath = await createTestMarkdownFile(tempDir, filename, content);
  return createTestResource(filePath, resourceId);
}

/**
 * Query a provider and return all chunk content joined as a single string.
 *
 * Encapsulates the common pattern of querying, extracting chunk content,
 * and joining for assertion.
 *
 * @param provider - LanceDB provider to query
 * @param text - Search query text
 * @param limit - Max results (defaults to 10)
 * @returns All chunk content concatenated with newlines
 */
export async function queryAllContent(
  provider: LanceDBRAGProvider,
  text: string,
  limit = 10,
): Promise<string> {
  const result = await provider.query({ text, limit });
  return result.chunks.map((c) => c.content).join('\n');
}

/**
 * Setup helper for LanceDB integration/system tests
 *
 * Provides common beforeEach/afterEach setup for tests that need
 * temporary directories and LanceDB providers.
 *
 * @param autoCreateProvider - If true, automatically create provider in beforeEach
 * @returns Suite helper with tempDir, dbPath, provider, and lifecycle hooks
 *
 * @example
 * // Manual provider creation:
 * const suite = setupLanceDBTestSuite();
 * beforeEach(async () => {
 *   await suite.beforeEach();
 *   suite.provider = await LanceDBRAGProvider.create({ dbPath: suite.dbPath });
 * });
 *
 * // Automatic provider creation:
 * const suite = setupLanceDBTestSuite(true);
 * beforeEach(suite.beforeEach);
 */
/**
 * An embedding provider that returns fixed-width vectors without a runtime.
 *
 * Lets a unit test drive the indexing lane without loading ONNX/WASM. Shared
 * rather than copied: two suites need the same thing, and a second copy would
 * be a duplication finding rather than a convenience.
 *
 * `maxInputTokens` is REQUIRED, not decoration: chunk sizing reads it, and a
 * provider that omits it fails every document with "leaves no room for
 * content" — which lands as an ordinary per-resource error, so a suite counting
 * errors would read a broken stub as an extra broken document. 256 matches the
 * local all-MiniLM-L6-v2 limit; any positive number would do, since no suite
 * using this asserts chunk boundaries against a real model.
 *
 * @param dimensions - The vector length it declares and makes (another model's, to a suite that needs one)
 * @returns A deterministic, runtime-free embedding provider
 */
export function createStubEmbeddingProvider(dimensions = 4): EmbeddingProvider {
  const vector = Array.from({ length: dimensions }, (_, index) => (index === dimensions - 1 ? 1 : 0));
  return {
    name: 'stub',
    model: `stub-model-${dimensions}`,
    dimensions,
    maxInputTokens: 256,
    embed: () => Promise.resolve([...vector]),
    embedBatch: (texts: string[]) => Promise.resolve(texts.map(() => [...vector])),
  };
}

/**
 * Minimal resource metadata pointing at `filePath`, with nothing parsed.
 *
 * Hand-built rather than derived by parsing, because callers deliberately name
 * files that do not exist (deriving the metadata would have to read them) or
 * want the indexing lane, rather than the fixture, to be the thing under test.
 *
 * @param id - The resource id chunks and errors will be filed under
 * @param filePath - Absolute path the indexer will read and parse
 * @returns Metadata the indexing lane accepts
 */
export function createBareResource(id: string, filePath: string): ResourceMetadata {
  return {
    id,
    filePath,
    links: [],
    headings: [],
    frontmatter: {},
    sizeBytes: 0,
    estimatedTokenCount: 0,
    modifiedAt: new Date(0),
    // The registry's content key of the bytes as they are now, as admission would
    // record it: the indexer refuses a resource whose bytes no longer key to it.
    // A file that does not exist gets the key of no bytes, which its failed read never reaches.
    contentKey: existsSync(filePath) ? fileContentKey(filePath) : computeContentKey(new Uint8Array(), 'markdown'),
  };
}

/**
 * The content key a registry records for `filePath` as it is on disk now — what a
 * hand-built resource must carry, because the indexer refuses one whose bytes
 * no longer key to it.
 *
 * @param filePath - An existing file
 * @returns The registry's content key: the parser kind its path routes to, over its raw bytes
 */
export function fileContentKey(filePath: string): ResourceMetadata['contentKey'] {
  return computeContentKey(readFileSync(filePath), parserKindForPath(filePath));
}

/**
 * A fresh content reader for one `indexResources` call, as each `vat rag index` run has its own:
 * it reads from disk, as that run does.
 *
 * @returns The reader
 */
export function indexReader(): RunContentCache {
  return new RunContentCache(NO_GIT_MEMBERS);
}

export function setupLanceDBTestSuite(autoCreateProvider = false): {
  tempDir: string;
  dbPath: string;
  provider: LanceDBRAGProvider | null;
  /**
   * The content reader a test hands `indexResources`: a fresh one on every read of the field, as
   * each `vat rag index` run has its own, so a test that rewrites a file between two indexing
   * calls is not served the first call's read.
   */
  readonly content: RunContentCache;
  beforeEach: () => Promise<void>;
  afterEach: () => Promise<void>;
} {
  const suite = {
    get content(): RunContentCache {
      return indexReader();
    },
    tempDir: '',
    dbPath: '',
    provider: null as LanceDBRAGProvider | null,
    beforeEach: async () => {
      suite.tempDir = await createTempDir();
      suite.dbPath = safePath.join(suite.tempDir, 'db');
      if (autoCreateProvider) {
        suite.provider = await LanceDBRAGProvider.create({ dbPath: suite.dbPath });
      }
    },
    afterEach: async () => {
      if (suite.provider) {
        await suite.provider.close();
      }
      await rm(suite.tempDir, { recursive: true, force: true });
    },
  };
  return suite;
}

/**
 * A `describe` whose tests embed with the local ONNX model, each over a database of its own. It is skipped where the model
 * is in no cache and huggingface.co, which it is then fetched from, cannot be reached.
 *
 * @param name - The name of the group
 * @param tests - Registers its tests, given the suite they share
 */
export function describeWithModel(name: string, tests: (suite: ReturnType<typeof setupLanceDBTestSuite>) => void): void {
  describe.skipIf(onnxModelUnreachable())(name, () => {
    const suite = setupLanceDBTestSuite();
    beforeEach(suite.beforeEach);
    afterEach(suite.afterEach);
    tests(suite);
  });
}

/**
 * The provider a `setupLanceDBTestSuite(true)` suite created in its `beforeEach`.
 *
 * @throws When the suite holds no provider: it was set up without `autoCreateProvider`
 */
export function suiteProvider(suite: { readonly provider: LanceDBRAGProvider | null }): LanceDBRAGProvider {
  if (suite.provider === null) throw new Error('the suite holds no provider: set it up with autoCreateProvider');
  return suite.provider;
}

/**
 * A provider over the suite's database that keeps documents, under `metadataSchema` and a runtime-free embedder.
 *
 * @param suite - The suite whose database to open
 * @param metadataSchema - The metadata schema to open it with
 */
export function openWithSchema(suite: { readonly dbPath: string }, metadataSchema: ZodObject): Promise<LanceDBRAGProvider> {
  return LanceDBRAGProvider.create({ dbPath: suite.dbPath, storeDocuments: true, embeddingProvider: createStubEmbeddingProvider(), metadataSchema });
}

/** Index one document whose metadata is `field`, declared as `type`, then close that provider. */
export async function indexField(
  suite: { readonly dbPath: string; readonly tempDir: string; readonly content: RunContentCache },
  type: ZodType,
  value: unknown,
  id = 'a',
): Promise<void> {
  const path = await createTestMarkdownFile(suite.tempDir, `${id}.md`, `# ${id}\n\nprose\n`);
  const provider = await openWithSchema(suite, z.object({ field: type }));
  const result = await provider.indexResources([{ ...createBareResource(id, path), frontmatter: { field: value } }], suite.content);
  await provider.close();
  expect(result).toMatchObject({ errors: [], resourcesIndexed: 1 });
}
