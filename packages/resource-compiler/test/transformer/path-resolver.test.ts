/**
 * Tests for path resolver
 */

import { safePath } from '@vibe-agent-toolkit/utils';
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
      const { root, importer } = projectWith('node_modules/@acme/prompts/core.md', 'node_modules/@acme/prompts/core.md.d.ts');
      expect(resolveMarkdownPath('@acme/prompts/core.md', importer)).toBe(safePath.join(root, 'node_modules/@acme/prompts/core.md'));
    });

    it.each(['prompts', '@acme/prompts'])('takes the nearest %s, and never looks past it', (name) => {
      const { root, importer } = projectWith(`node_modules/${name}/core.md`, `node_modules/${name}/old.md`, `src/node_modules/${name}/core.md`, 'src/deep/node_modules/@acme/other/core.md');
      expect(resolveMarkdownPath(`${name}/core.md`, importer)).toBe(safePath.join(root, 'src/node_modules', name, 'core.md'));
      expect(resolveMarkdownPath(`${name}/old.md`, importer)).toBeNull();
    });

    it('takes the document the nearest package exports, not one an older copy above it keeps at the path', () => {
      const root = suite.create();
      plantFiles(root, {
        'node_modules/prompts/package.json': '{ "version": "1.0.0" }',
        'node_modules/prompts/core.md': '# Old',
        'src/node_modules/prompts/package.json': '{ "version": "2.0.0", "exports": { "./core.md": "./dist/core.md" } }',
        'src/node_modules/prompts/dist/core.md': '# New',
      });
      expect(resolveMarkdownPath('prompts/core.md', safePath.join(root, 'src/index.ts'))).toBe(safePath.join(root, 'src/node_modules/prompts/dist/core.md'));
    });

    it.each(['prompts', '@acme/prompts'])('finds the document the exports of %s map the path to, and nothing for one that is not there', (name) => {
      const { root, importer } = projectWithExports();
      expect(resolveMarkdownPath(`${name}/docs/core.md`, importer)).toBe(safePath.join(root, 'node_modules', name, 'dist/docs/core.md'));
      expect(resolveMarkdownPath(`${name}/docs/gone.md`, importer)).toBeNull();
      expect(resolveMarkdownPath(`${name}/hidden/core.md`, importer)).toBeNull();
    });

    it('takes what the exports say before the file at the path, and that file where they say nothing', () => {
      const { root, importer } = projectWithExports();
      plantFiles(root, { 'node_modules/prompts/docs/core.md': '# Plain', 'node_modules/prompts/docs/gone.md': '# Plain', 'node_modules/prompts/plain.md': '# Plain' });
      expect(resolveMarkdownPath('prompts/docs/core.md', importer)).toBe(safePath.join(root, 'node_modules/prompts/dist/docs/core.md'));
      expect(resolveMarkdownPath('prompts/docs/gone.md', importer)).toBeNull();
      expect(resolveMarkdownPath('prompts/plain.md', importer)).toBe(safePath.join(root, 'node_modules/prompts/plain.md'));
    });

    it('reads a package.json behind a byte-order mark, as Node does', () => {
      const root = suite.create();
      plantFiles(root, { 'node_modules/prompts/package.json': `\uFEFF${JSON.stringify({ exports: { './core.md': './dist/core.md' } })}`, 'node_modules/prompts/dist/core.md': '# Core' });
      expect(resolveMarkdownPath('prompts/core.md', safePath.join(root, 'index.ts'))).toBe(safePath.join(root, 'node_modules/prompts/dist/core.md'));
    });

    it('says a package is broken, not that the document is missing', () => {
      const { importer } = projectWith('node_modules/prompts/package.json');
      expect(() => resolveMarkdownPath('prompts/docs/core.md', importer)).toThrow(expect.objectContaining({ code: 'ASSET_REFERENCE_UNREADABLE' }));
    });

    describe('of the package the importer is in', () => {
      const own = { 'package.json': JSON.stringify({ name: 'prompts', exports: { './core.md': './dist/core.md' } }), 'dist/core.md': '# Own' };
      const installed = { 'node_modules/prompts/core.md': '# Installed', 'node_modules/prompts/dist/core.md': '# Installed' };

      it.each([['alone', {}], ['before an installed one', installed]])('takes what its own exports map the path to, %s', (_what, beside) => {
        const root = suite.create();
        plantFiles(root, { ...own, ...beside });
        expect(resolveMarkdownPath('prompts/core.md', safePath.join(root, 'src/deep/index.ts'))).toBe(safePath.join(root, 'dist/core.md'));
      });

      it('finds nothing its own exports do not map, never an installed one', () => {
        const root = suite.create();
        plantFiles(root, { ...own, ...installed, 'other.md': '# Own', 'node_modules/prompts/other.md': '# Installed' });
        expect(resolveMarkdownPath('prompts/other.md', safePath.join(root, 'index.ts'))).toBeNull();
      });

      it('names its package.json when that is broken', () => {
        const root = suite.create();
        plantFiles(root, { ...installed, 'package.json': '{' });
        expect(() => resolveMarkdownPath('prompts/core.md', safePath.join(root, 'index.ts'))).toThrow(safePath.join(root, 'package.json'));
      });

      it('is not the project for a file under node_modules', () => {
        const root = suite.create();
        plantFiles(root, { ...own, ...installed });
        expect(resolveMarkdownPath('prompts/core.md', safePath.join(root, 'node_modules/bare/index.ts'))).toBe(safePath.join(root, 'node_modules/prompts/core.md'));
      });

      it.each([
        ['another name', { 'package.json': '{ "name": "app", "exports": { "./core.md": "./dist/core.md" } }' }],
        ['no exports', { 'package.json': '{ "name": "prompts" }' }],
        ['exports that are null', { 'package.json': '{ "name": "prompts", "exports": null }' }],
        ['a nearer package.json of another name', { 'src/package.json': '{ "type": "module" }' }],
      ])('looks in node_modules when it has %s', (_what, changed) => {
        const root = suite.create();
        plantFiles(root, { ...own, ...installed, ...changed });
        expect(resolveMarkdownPath('prompts/core.md', safePath.join(root, 'src/index.ts'))).toBe(safePath.join(root, 'node_modules/prompts/core.md'));
      });
    });

    it.each([['no exports', {}], ['exports', { exports: { './*': './*' } }]])('takes a path as Node does when it doubles a slash, and none that leaves the package, of one with %s', (_what, manifest) => {
      const root = suite.create();
      const importer = safePath.join(root, 'index.ts');
      plantFiles(root, { 'node_modules/prompts/package.json': JSON.stringify(manifest), 'node_modules/prompts/core.md': '# Core', 'node_modules/other/core.md': '# Other' });
      const core = safePath.join(root, 'node_modules/prompts/core.md');
      expect(resolveMarkdownPath('prompts//core.md', importer)).toBe(core);
      expect(resolveMarkdownPath('prompts/docs/../core.md', importer)).toBe(core);
      expect(resolveMarkdownPath('prompts/../other/core.md', importer)).toBeNull();
    });

    it('refuses exports that lead out of the package', () => {
      const root = suite.create();
      plantFiles(root, { 'secret.md': '# Secret', 'node_modules/prompts/package.json': JSON.stringify({ exports: { './core.md': './../../secret.md' } }) });
      expect(() => resolveMarkdownPath('prompts/core.md', safePath.join(root, 'index.ts'))).toThrow(expect.objectContaining({ code: 'PATH_ESCAPES_ROOT' }));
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
