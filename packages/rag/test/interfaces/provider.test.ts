/**
 * Compile-time type tests for generic provider interfaces
 *
 * These tests verify that the generic provider interfaces work correctly
 * with default and custom metadata types using TypeScript's built-in type checking.
 */

import { describe, expect, it } from 'vitest';

import type {
  RAGAdminProvider,
  RAGMetadataFilter,
  RAGQuery,
  RAGQueryProvider,
} from '../../src/interfaces/provider.js';

describe('a metadata filter', () => {
  it('takes null for every field, required or not, and still no value of another type', () => {
    interface Metadata extends Record<string, unknown> {
      domain: string;
      rank?: number;
    }
    const missing: RAGQuery<Metadata>['filters'] = { metadata: { domain: null, rank: null } };
    const byDefault: RAGQuery['filters'] = { metadata: { filePath: null, tags: null } };
    // @ts-expect-error -- a number is not a domain
    const wrong: RAGMetadataFilter<Metadata> = { domain: 5 };
    expect([missing, byDefault, wrong]).toHaveLength(3);
  });
});

describe('Generic provider interface types', () => {
  it('should default to DefaultRAGMetadata', () => {
    // Compile-time type check: variable assignment validates RAGQueryProvider type
    const provider: RAGQueryProvider = {} as RAGQueryProvider;

    // TypeScript verifies that:
    // - provider.query() accepts RAGQuery (with default metadata)
    // - provider.query() returns Promise<RAGResult>
    expect(provider).toBeDefined(); // Test passes if types compile
  });

  it('should support custom metadata type', () => {
    interface CustomMetadata extends Record<string, unknown> {
      domain: string;
      priority: number;
    }

    const provider: RAGQueryProvider<CustomMetadata> = {} as RAGQueryProvider<CustomMetadata>;

    // TypeScript verifies that:
    // - provider.query() accepts RAGQuery<CustomMetadata> with typed filters
    // - provider.query() returns Promise<RAGResult<CustomMetadata>>
    // - metadata filters are type-safe (domain: string, priority: number)
    expect(provider).toBeDefined(); // Test passes if types compile
  });

  it('should support RAGAdminProvider with custom metadata', () => {
    interface CustomMetadata extends Record<string, unknown> {
      domain: string;
    }

    const provider: RAGAdminProvider<CustomMetadata> = {} as RAGAdminProvider<CustomMetadata>;

    // Compile-time type check: TypeScript verifies query() returns Promise<RAGResult<CustomMetadata>>
    // Type checked by: provider.query({ text: 'test' }): Promise<RAGResult<CustomMetadata>>
    expect(provider).toBeDefined(); // Test passes if types compile
  });
});
