/**
 * Integration tests for resource-loader - orchestration of resource loading with config
 */


import { mkdir, rm, writeFile } from 'node:fs/promises';


import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizePath, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLogger } from '../../src/utils/logger.js';
import { loadResourcesInRun } from '../helpers/in-run.js';

const CONFIG_FILE = 'vibe-agent-toolkit.config.yaml';

/**
 * Helper to run a test within the project directory context
 */
function inProjectDir<T>(projectDir: string, fn: () => T | Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  process.chdir(projectDir);

  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(() => process.chdir(originalCwd));
    }
    process.chdir(originalCwd);
    return Promise.resolve(result);
  } catch (error) {
    process.chdir(originalCwd);
    throw error;
  }
}

/**
 * Helper to assert single resource with expected heading
 */
function expectSingleResource(resources: Array<{ headings: Array<{ text: string }> }>, expectedHeading: string): void {
  expect(resources).toHaveLength(1);
  expect(resources[0]?.headings[0]?.text).toBe(expectedHeading);
}

/**
 * Helper to assert result paths match expected values
 */
function expectProjectPaths(result: { scanPath: string; projectRoot: string }, expectedPath: string): void {
  expect(normalizePath(result.scanPath, { within: result.scanPath })).toBe(normalizePath(expectedPath, { within: expectedPath }));
  expect(normalizePath(result.projectRoot, { within: result.projectRoot })).toBe(normalizePath(expectedPath, { within: expectedPath }));
}

/**
 * Compare function for sorting optional strings
 */
function compareOptionalStrings(a: string | undefined, b: string | undefined): number {
  return (a ?? '').localeCompare(b ?? '');
}

/**
 * Extract and sort headings from resources
 */
function extractHeadingTexts(resources: Array<{ headings: Array<{ text: string }> }>): Array<string | undefined> {
  return resources.map((r) => r.headings[0]?.text).sort(compareOptionalStrings);
}

describe('loadResourcesWithConfig (integration test)', () => {
  let testDir: string;
  let projectDir: string;
  let logger: ReturnType<typeof createLogger>;

  beforeEach(async () => {
    // Create temporary directories
    testDir = safePath.join(normalizedTmpdir(), `resource-loader-test-${Date.now()}`);
    projectDir = safePath.join(testDir, 'project');

    await mkdir(projectDir, { recursive: true });

    // Create a basic project structure
    await mkdir(safePath.join(projectDir, 'docs'), { recursive: true });
    await mkdir(safePath.join(projectDir, 'other'), { recursive: true });

    // Create some markdown files
    await writeFile(safePath.join(projectDir, 'README.md'), '# Root README\n');
    await writeFile(safePath.join(projectDir, 'docs', 'guide.md'), '# Guide\n');
    await writeFile(safePath.join(projectDir, 'other', 'notes.md'), '# Notes\n');

    // Create package.json to mark as project root
    await writeFile(
      safePath.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'test-project' })
    );

    logger = createLogger({ debug: false });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  describe('with pathArg provided', () => {
    it('should scope the scan to pathArg while still honoring config exclude patterns', async () => {
      // A file INSIDE the requested subtree that the project excludes. This is
      // the file that distinguishes the two behaviors: re-basing the crawl onto
      // pathArg (the old behavior) voids the root-relative exclude and scans it.
      await mkdir(safePath.join(projectDir, 'docs', 'drafts'), { recursive: true });
      await writeFile(safePath.join(projectDir, 'docs', 'drafts', 'wip.md'), '# WIP\n');

      await writeFile(
        safePath.join(projectDir, CONFIG_FILE),
        'resources:\n  exclude:\n    - "docs/drafts/**"\n'
      );

      await inProjectDir(projectDir, async () => {
        const docsPath = safePath.join(projectDir, 'docs');
        const result = await loadResourcesInRun(docsPath, projectDir, 'admit', logger);

        expect(normalizePath(result.scanPath, { within: result.scanPath })).toBe(normalizePath(docsPath, { within: docsPath }));
        expect(normalizePath(result.projectRoot, { within: result.projectRoot })).toBe(normalizePath(projectDir, { within: projectDir }));
        expect(result.config).toBeDefined();

        // Scoped to docs/ (so README.md and other/notes.md are out) AND the
        // excluded docs/drafts/wip.md stayed out.
        expectSingleResource(result.registry.getAllResources(), 'Guide');
      });
    });

    it('should fail loudly when pathArg does not exist', async () => {
      await inProjectDir(projectDir, async () => {
        await expect(
          loadResourcesInRun(safePath.join(projectDir, 'nope'), projectDir, 'admit', logger)
        ).rejects.toThrow(/does not exist/);
      });
    });

    it('should crawl from pathArg with default patterns', async () => {
      await inProjectDir(projectDir, async () => {
        const otherPath = safePath.join(projectDir, 'other');
        const result = await loadResourcesInRun(otherPath, projectDir, 'admit', logger);

        expect(normalizePath(result.scanPath, { within: result.scanPath })).toBe(normalizePath(otherPath, { within: otherPath }));

        // Should find other/notes.md
        expectSingleResource(result.registry.getAllResources(), 'Notes');
      });
    });
  });

  describe('with a pathArg outside the project root', () => {
    it('enumerates it for that root, and its population says the run derived it', async () => {
      // The run's population source is homed on the project root; a crawl based
      // anywhere else is enumerated for that root, never declined and never
      // walked, so its population is a real outcome. The CLI cannot reach this
      // route, because it discovers the root FROM the path.
      const outside = safePath.join(testDir, 'outside');
      await mkdir(outside, { recursive: true });
      await writeFile(safePath.join(outside, 'elsewhere.md'), '# Elsewhere\n');

      const result = await loadResourcesInRun(outside, projectDir, 'admit', logger);

      expectSingleResource(result.registry.getAllResources(), 'Elsewhere');
      expect(result.population).toMatchObject({ outcome: { population: 'derived' }, extentSource: 'filesystem' });
    });
  });

  describe('without pathArg (using project root)', () => {
    it('should use project root and apply config patterns', async () => {
      // Create config that excludes 'other'
      await writeFile(
        safePath.join(projectDir, CONFIG_FILE),
        'resources:\n  exclude:\n    - "other/**"\n'
      );

      await inProjectDir(projectDir, async () => {
        const result = await loadResourcesInRun(undefined, projectDir, 'admit', logger);

        expectProjectPaths(result, projectDir);
        expect(result.config).toBeDefined();

        // Should find README.md and docs/guide.md (other excluded)
        const resources = result.registry.getAllResources();
        expect(resources.length).toBeGreaterThanOrEqual(2);

        const titles = extractHeadingTexts(resources);
        expect(titles).toContain('Guide');
        expect(titles).toContain('Root README');
      });
    });

    it('should use include patterns from config', async () => {
      // Create config that only includes docs/
        await writeFile(
        safePath.join(projectDir, CONFIG_FILE),
        'resources:\n  include:\n    - "docs/**/*.md"\n'
      );

      await inProjectDir(projectDir, async () => {
        const result = await loadResourcesInRun(undefined, projectDir, 'admit', logger);

        // Should only find docs/guide.md
        expectSingleResource(result.registry.getAllResources(), 'Guide');
      });
    });

    it('should work without config file', async () => {
      await inProjectDir(projectDir, async () => {
        const result = await loadResourcesInRun(undefined, projectDir, 'admit', logger);

        expectProjectPaths(result, projectDir);
        expect(result.config).toBeUndefined();

        // Should find all markdown files with default patterns
        const resources = result.registry.getAllResources();
        expect(resources.length).toBeGreaterThanOrEqual(3);
      });
    });
  });

  describe('GitTracker integration', () => {
    it('should create and initialize GitTracker for the provided project root', async () => {
      const result = await loadResourcesInRun(projectDir, projectDir, 'admit', logger);

      expect(result.gitTracker).toBeDefined();
      expect(result.gitTracker?.getStats().cacheSize).toBeGreaterThanOrEqual(0);
    });

    it('still initializes GitTracker even when the supplied root has no .git ancestor', async () => {
      // The CLI-boundary policy resolves a root before this is reached; this
      // function trusts its caller and always creates a GitTracker anchored
      // at the supplied projectRoot. Verify the new contract.
      const isolatedDir = safePath.join(testDir, 'isolated');
      await mkdir(isolatedDir, { recursive: true });
      await writeFile(safePath.join(isolatedDir, 'test.md'), '# Test\n');

      const result = await loadResourcesInRun(isolatedDir, isolatedDir, 'admit', logger);

      expect(normalizePath(result.projectRoot, { within: result.projectRoot })).toBe(normalizePath(isolatedDir, { within: isolatedDir }));
      expect(result.gitTracker).toBeDefined();
    });
  });

  describe('config conversion', () => {
    it('should convert CLI config to resources package format', async () => {
      // Create config with collections
        await writeFile(
        safePath.join(projectDir, CONFIG_FILE),
        `resources:
  collections:
    guides:
      include:
        - "docs/guides/**/*.md"
      validation:
        frontmatterSchema: schema.json
  include:
    - "**/*.md"
  exclude:
    - "node_modules/**"
`
      );

      const result = await loadResourcesInRun(projectDir, projectDir, 'admit', logger);

      expect(result.config).toBeDefined();
      expect(result.config?.resources?.collections).toBeDefined();
      expect(result.config?.resources?.collections?.['guides']).toBeDefined();
      expect(result.config?.resources?.collections?.['guides']?.include).toContain('docs/guides/**/*.md');

      // Registry should have been configured with the converted config
      expect(result.registry).toBeDefined();
    });
  });

  describe('return value structure', () => {
    it('should return all expected fields', async () => {
      const result = await loadResourcesInRun(projectDir, projectDir, 'admit', logger);

      expect(result).toHaveProperty('scanPath');
      expect(result).toHaveProperty('projectRoot');
      expect(result).toHaveProperty('config');
      expect(result).toHaveProperty('registry');
      expect(result).toHaveProperty('gitTracker');

      expect(typeof result.scanPath).toBe('string');
      expect(typeof result.projectRoot).toBe('string');
      expect(result.registry).toBeDefined();
    });
  });
});
