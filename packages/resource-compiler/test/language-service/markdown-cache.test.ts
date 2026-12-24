/**
 * Tests for markdown cache with mtime-based invalidation
 */


import { chmodSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { dirname } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  getMarkdownResource,
  clearCache,
  invalidateFile,
  getCacheStats,
  type SourcedMarkdown,
} from '../../src/language-service/markdown-cache.js';

// Test fixture constant
const TEST_MD_CONTENT = '## Fragment\nContent';

// Helper to setup multiple test files
function setupTestFiles(
  dir: string,
  fileNames: string[],
): { files: string[]; cleanup: () => void } {
  const files = fileNames.map((name) => safePath.join(dir, name));
  for (const file of files) {
    writeFileSync(file, TEST_MD_CONTENT);
  }
  return {
    files,
    cleanup: () => {
      for (const file of files) {
        rmSync(file, { force: true });
      }
    },
  };
}

// Helper to setup two test files and load them into cache
function setupTwoFilesInCache(
  dir: string,
): { file1: string; file2: string; cleanup: () => void } {
  const { files, cleanup } = setupTestFiles(dir, ['file1.md', 'file2.md']);
  const file1 = files[0];
  const file2 = files[1];

  if (!file1 || !file2) {
    throw new Error('Expected 2 files');
  }

  // Load both resources into cache
  getMarkdownResource(file1, dirname(file1));
  getMarkdownResource(file2, dirname(file2));

  return { file1, file2, cleanup };
}

describe('markdown-cache', () => {
  let testDir: string;
  let testFile: string;
  /** The test file's resource, its own directory the tree it is read in. */
  const resourceOfTestFile = (): SourcedMarkdown => getMarkdownResource(testFile, dirname(testFile));

  beforeEach(() => {
    // Create temp directory for test files
    testDir = safePath.join(normalizedTmpdir(), `markdown-cache-test-${Date.now()}`);
    mkdirSyncReal(testDir, { recursive: true });
    testFile = safePath.join(testDir, 'test.md');

    // Clear cache before each test
    clearCache();
  });

  afterEach(() => {
    // Clean up test files; `force` covers the tests that never wrote one.
    rmSync(testFile, { force: true });
  });

  describe('getMarkdownResource', () => {
    it('parses the file, and keeps its whole text', () => {
      const text = `---\ntitle: Test\n---\n${TEST_MD_CONTENT}`;
      writeFileSync(testFile, text);
      const resource = resourceOfTestFile();
      expect(resource.frontmatter).toEqual({ title: 'Test' });
      expect(resource.fragments.map((fragment) => fragment.heading)).toEqual(['Fragment']);
      expect(resource.source).toBe(text);
    });

    it('reads the file again only when its modification time is another one', () => {
      writeFileSync(testFile, TEST_MD_CONTENT);
      utimesSync(testFile, 1000, 1000);
      const first = resourceOfTestFile();
      expect(resourceOfTestFile()).toBe(first);
      writeFileSync(testFile, '## Other');
      utimesSync(testFile, 2000, 2000);
      expect(resourceOfTestFile().fragments[0]?.heading).toBe('Other');
    });

    it('throws for a file that is not there, one it holds included', () => {
      expect(resourceOfTestFile).toThrow('ENOENT');
      writeFileSync(testFile, TEST_MD_CONTENT);
      resourceOfTestFile();
      rmSync(testFile);
      expect(resourceOfTestFile).toThrow('ENOENT');
    });

    it.skipIf(CANNOT_DENY_READS)('propagates a refusal to stat the file rather than caching under mtime 0', () => {
      // "Not there" and "may not look" must not share the mtime-0 slot: a
      // refused file would be cached once, forever, under the same key as an
      // absent one, and never reloaded when its permissions were fixed.
      writeFileSync(testFile, TEST_MD_CONTENT);
      chmodSync(testDir, 0o000);
      try {
        expect(() => resourceOfTestFile()).toThrow(/EACCES/);
      } finally {
        chmodSync(testDir, 0o700);
      }
      expect(resourceOfTestFile().fragments).toHaveLength(1);
    });
  });

  describe('clearCache', () => {
    it('should remove all entries from cache', () => {
      writeFileSync(testFile, TEST_MD_CONTENT);

      // Load a resource
      resourceOfTestFile();

      // Cache should have one entry
      let stats = getCacheStats();
      expect(stats.size).toBe(1);

      // Clear cache
      clearCache();

      // Cache should be empty
      stats = getCacheStats();
      expect(stats.size).toBe(0);
    });
  });

  describe('invalidateFile', () => {
    it('should remove specific file from cache', () => {
      const { file1, file2, cleanup } = setupTwoFilesInCache(testDir);

      // Cache should have two entries
      let stats = getCacheStats();
      expect(stats.size).toBe(2);

      // Invalidate file1
      invalidateFile(file1);

      // Cache should have one entry
      stats = getCacheStats();
      expect(stats.size).toBe(1);
      expect(stats.files).toContain(file2);
      expect(stats.files).not.toContain(file1);

      // Clean up
      cleanup();
    });

    it('should not throw when invalidating non-existent file', () => {
      const nonExistentFile = safePath.join(testDir, 'does-not-exist.md');

      expect(() => {
        invalidateFile(nonExistentFile);
      }).not.toThrow();
    });
  });

  describe('getCacheStats', () => {
    it('should return empty stats for empty cache', () => {
      const stats = getCacheStats();

      expect(stats.size).toBe(0);
      expect(stats.files).toEqual([]);
    });

    it('should return correct stats for populated cache', () => {
      const { file1, file2, cleanup } = setupTwoFilesInCache(testDir);

      const stats = getCacheStats();

      expect(stats.size).toBe(2);
      expect(stats.files).toHaveLength(2);
      expect(stats.files).toContain(file1);
      expect(stats.files).toContain(file2);

      // Clean up
      cleanup();
    });
  });
});
