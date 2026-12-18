import { promises as fs } from 'node:fs';


import { toForwardSlash, safePath } from '@vibe-agent-toolkit/utils';
import { setupAsyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';

import { ResourceCollection } from '../../src/resource-collection.js';
import { ResourceQuery } from '../../src/resource-query.js';
import { ResourceRegistry } from '../../src/resource-registry.js';
import { crawlInRun } from '../helpers/population-run.js';

describe('Resource Collection System - End to End', () => {
  const suite = setupAsyncTempDirSuite('e2e-collections');
  let tempDir: string;
  let registry: ResourceRegistry;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(async () => {
    await suite.beforeEach();
    tempDir = suite.getTempDir();
    // Initialize registry with baseDir for unique path-relative IDs
    registry = new ResourceRegistry({ baseDir: tempDir });

    // Create test directory structure
    await fs.mkdir(safePath.join(tempDir, 'docs/api'), { recursive: true });
    await fs.mkdir(safePath.join(tempDir, 'docs/guides'), { recursive: true });
    await fs.mkdir(safePath.join(tempDir, 'docs/internal'), { recursive: true });

    // Create test files with varied content
    await fs.writeFile(safePath.join(tempDir, 'README.md'), '# Project README\n\nWelcome to the project.', 'utf-8');
    await fs.writeFile(safePath.join(tempDir, 'docs/api/reference.md'), '# API Reference\n\nAPI documentation here.', 'utf-8');
    await fs.writeFile(safePath.join(tempDir, 'docs/api/guide.md'), '# API Guide\n\nGuide to using the API.', 'utf-8');
    await fs.writeFile(safePath.join(tempDir, 'docs/guides/getting-started.md'), '# Getting Started\n\nStart here.', 'utf-8');
    await fs.writeFile(safePath.join(tempDir, 'docs/internal/notes.md'), '# Internal Notes\n\nPrivate notes.', 'utf-8');

    // Create duplicate content - same as README
    await fs.writeFile(safePath.join(tempDir, 'docs/guides/README.md'), '# Project README\n\nWelcome to the project.', 'utf-8');
  });

  it('should crawl directory and build complete registry', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    expect(registry.size()).toBe(6);
    expect(registry.isEmpty()).toBe(false);
  });

  it('should query resources with glob patterns', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    const apiDocs = ResourceQuery.from(registry.getAllResources())
      .matchesPattern('**/api/**')
      .execute();

    expect(apiDocs).toHaveLength(2);
    expect(apiDocs.every((r) => toForwardSlash(r.filePath).includes('/api/'))).toBe(true);
  });

  it('should filter resources with multiple criteria', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    const filtered = ResourceQuery.from(registry.getAllResources())
      .matchesPattern('**/docs/**')
      .filter((r) => r.sizeBytes > 20)
      .execute();

    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((r) => toForwardSlash(r.filePath).includes('/docs/'))).toBe(true);
  });

  it('should detect content-based duplicates', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    const duplicates = registry.getDuplicates();

    expect(duplicates).toHaveLength(1); // One duplicate group
    expect(duplicates[0]).toHaveLength(2); // README.md and docs/guides/README.md
    expect(duplicates[0]?.every((r) => r.filePath.endsWith('README.md'))).toBe(true);
  });

  it('should get unique resources by content key', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    const unique = registry.getUniqueByContentKey();

    expect(unique).toHaveLength(5); // 6 total - 1 duplicate = 5 unique
  });

  it('should combine query with collection operations', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    // Query for all resources, then get collection with duplicates
    const collection = ResourceQuery.from(registry.getAllResources())
      .filter((r) => r.sizeBytes > 10)
      .toCollection();

    expect(collection.size()).toBe(6);

    const duplicates = collection.getDuplicates();
    expect(duplicates).toHaveLength(1); // README.md duplicated
    expect(duplicates[0]).toHaveLength(2);
  });

  it('should support name-based lookups', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    const readmeFiles = registry.getResourcesByName('README.md');

    expect(readmeFiles).toHaveLength(2);
    expect(readmeFiles.every((r) => r.filePath.endsWith('README.md'))).toBe(true);
  });

  it('should support content-key lookups', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    // Get first README's content key
    const readme = registry.getResourcesByName('README.md')[0];
    expect(readme).toBeDefined();

    if (!readme) {
      throw new Error('README not found');
    }

    const sameContent = registry.getResourcesByContentKey(readme.contentKey);
    expect(sameContent).toHaveLength(2);
  });

  it('should exclude directories with patterns', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
      exclude: ['**/internal/**'],
    });

    expect(registry.size()).toBe(5);
    const all = registry.getAllResources();
    expect(all.every((r) => !toForwardSlash(r.filePath).includes('/internal/'))).toBe(true);
  });

  it('should transform query results before collecting', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    const collection = ResourceQuery.from(registry.getAllResources())
      .filter((r) => toForwardSlash(r.filePath).includes('/docs/'))
      .map((r) => ({ ...r, id: r.id.toUpperCase() }))
      .toCollection();

    expect(collection.size()).toBe(5);
    const all = collection.getAllResources();
    expect(all.every((r) => r.id === r.id.toUpperCase())).toBe(true);
  });

  it('should support complex workflow: filter, dedupe, collect', async () => {
    await crawlInRun(registry, {
      ignoredRefusals: 'record', dataClaims: 'none',
      unreadable: 'refuse',
      outputs: [],
      baseDir: tempDir,
      include: ['**/*.md'],
    });

    // 1. Get all resources (includes duplicates)
    const allResources = ResourceQuery.from(registry.getAllResources())
      .filter((r) => r.sizeBytes > 15)
      .execute();

    // 2. Create collection and get unique by content key
    const collection = new ResourceCollection(allResources);
    const unique = collection.getUniqueByContentKey();

    // 3. Verify results - 6 total, 1 duplicate = 5 unique
    expect(unique).toHaveLength(5);

    // 4. Verify we can query the unique set
    const uniqueApiDocs = ResourceQuery.from(unique)
      .matchesPattern('**/api/**')
      .execute();

    expect(uniqueApiDocs).toHaveLength(2);
  });
});
