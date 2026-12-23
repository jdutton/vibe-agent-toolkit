/**
 * Tests for path resolver
 */

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { normalizePath } from '@vibe-agent-toolkit/utils/io';
import { ioBesideProject, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, it, expect } from 'vitest';

import { resolveMarkdownPath } from '../../src/transformer/path-resolver.js';

const FIXTURES_DIR = safePath.join(import.meta.dirname, '../transformer-fixtures');
const SAMPLE_FILE = safePath.join(FIXTURES_DIR, 'namespace-import.ts');

const suite = tempDirTracker('path-resolver-');

/** A project, the file that imports in it, and `packages`' files under its node_modules. */
function projectWith(...files: string[]): { root: string; importer: string } {
  const root = suite.create();
  plantFiles(root, Object.fromEntries(files.map((file) => [file, file])));
  return { root, importer: safePath.join(root, 'src', 'deep', 'index.ts') };
}

/** `prompts` and `@acme/prompts`, each keeping `core.md` in `dist` and mapping `docs/` there. */
function projectWithExports(): { root: string; importer: string } {
  const root = suite.create();
  const files: Record<string, string> = { 'src/deep/prompts/docs/gone.md': 'beside the importer' };
  for (const name of ['prompts', '@acme/prompts']) {
    files[`node_modules/${name}/package.json`] = JSON.stringify({ name, exports: { './docs/*': './dist/docs/*' } });
    files[`node_modules/${name}/dist/docs/core.md`] = '# Core';
    files[`node_modules/${name}/dist/docs/core.md.d.ts`] = 'declare const core: string;';
  }
  plantFiles(root, files);
  return { root, importer: safePath.join(root, 'src', 'deep', 'index.ts') };
}

describe('resolveMarkdownPath', () => {
  describe('relative paths', () => {
    it('should resolve relative .md paths', () => {
      const result = resolveMarkdownPath('./sample.md', SAMPLE_FILE);

      expect(result).toBeDefined();
      expect(result).toContain('sample.md');
    });

    it('should resolve parent directory paths', () => {
      const nestedFile = safePath.join(FIXTURES_DIR, 'nested', 'file.ts');
      const result = resolveMarkdownPath('../sample.md', nestedFile);

      expect(result).toBeDefined();
      expect(result).toContain('sample.md');
    });

    it('should return null for non-existent files', () => {
      const result = resolveMarkdownPath('./nonexistent.md', SAMPLE_FILE);

      expect(result).toBeNull();
    });

    it('should handle multiple parent directory traversals', () => {
      const deepFile = safePath.join(FIXTURES_DIR, 'a', 'b', 'c', 'file.ts');
      const result = resolveMarkdownPath('../../../sample.md', deepFile);

      expect(result).toBeDefined();
      expect(result).toContain('sample.md');
    });
  });

  describe('absolute paths', () => {
    it('should handle absolute paths that exist', () => {
      const absolutePath = safePath.join(FIXTURES_DIR, 'sample.md');
      const result = resolveMarkdownPath(absolutePath, SAMPLE_FILE);

      expect(result).toBe(absolutePath);
    });

    it('should return null for non-existent absolute paths', () => {
      // Use a path in fixtures dir to avoid publicly-writable /tmp warning
      const absolutePath = safePath.join(FIXTURES_DIR, 'nonexistent-12345.md');
      const result = resolveMarkdownPath(absolutePath, SAMPLE_FILE);

      expect(result).toBeNull();
    });
  });

  describe('node_modules paths', () => {
    afterEach(suite.cleanupAll);

    it('finds the document, not the declaration file shipped beside it', () => {
      const { root, importer } = projectWith('node_modules/@acme/prompts/package.json', 'node_modules/@acme/prompts/core.md', 'node_modules/@acme/prompts/core.md.d.ts');
      expect(resolveMarkdownPath('@acme/prompts/core.md', importer)).toBe(safePath.join(root, 'node_modules/@acme/prompts/core.md'));
    });

    it('takes the nearest package that has it', () => {
      const { root, importer } = projectWith('node_modules/prompts/core.md', 'src/node_modules/prompts/core.md', 'src/deep/node_modules/prompts/other.md');
      expect(resolveMarkdownPath('prompts/core.md', importer)).toBe(safePath.join(root, 'src/node_modules/prompts/core.md'));
    });

    it.each(['prompts', '@acme/prompts'])('finds the document the exports of %s map the path to, and nothing for one that is not there', (name) => {
      const { root, importer } = projectWithExports();
      expect(resolveMarkdownPath(`${name}/docs/core.md`, importer)).toBe(toForwardSlash(normalizePath(safePath.join(root, 'node_modules', name, 'dist/docs/core.md'), { within: root })));
      expect(resolveMarkdownPath(`${name}/docs/gone.md`, importer)).toBeNull();
      expect(resolveMarkdownPath(`${name}/hidden/core.md`, importer)).toBeNull();
    });

    it('takes the file that is at the path before what the exports say', () => {
      const { root, importer } = projectWithExports();
      plantFiles(root, { 'node_modules/prompts/docs/core.md': '# Plain' });
      expect(resolveMarkdownPath('prompts/docs/core.md', importer)).toBe(safePath.join(root, 'node_modules/prompts/docs/core.md'));
    });

    it('says a package is broken, not that the document is missing', () => {
      const { importer } = projectWith('node_modules/prompts/package.json');
      expect(() => resolveMarkdownPath('prompts/docs/core.md', importer)).toThrow(expect.objectContaining({ code: 'ASSET_REFERENCE_UNREADABLE' }));
    });

    it('looks outside the project on purpose', async () => {
      const { root, importer } = projectWithExports();
      const moved = await ioBesideProject(root, () => [resolveMarkdownPath('prompts/docs/core.md', importer), resolveMarkdownPath('prompts/none.md', importer)]);
      expect(moved['io.place.unintended']).toBeUndefined();
    });

    it('answers null for a document no package has, its declaration alone included', () => {
      const { importer } = projectWith('node_modules/prompts/core.md.d.ts');
      expect(resolveMarkdownPath('prompts/core.md', importer)).toBeNull();
    });
  });
});
