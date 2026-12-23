/**
 * `exportedPath` against Node itself: `require.resolve` for what a `require` takes, and by the rules for
 * what only an `import` does.
 */

import { createRequire } from 'node:module';

import { safePath } from '@vibe-agent-toolkit/utils';
import { realpathNativeSync } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { exportedPath } from '../../src/transformer/package-exports.js';

const suite = tempDirTracker('package-exports-');
afterEach(suite.cleanupAll);

/** Where Node's own resolver goes, relative to the package. */
function nodesAnswer(exports: unknown, subpath: string): string {
  const root = suite.create();
  const files = ['a.md', 'b.md', 'dist/a.md', 'dist/deep/a.md', 'deep/a.md', 'dist/deep/a/deep/a.md'];
  plantFiles(root, { 'node_modules/pkg/package.json': JSON.stringify({ exports }), ...Object.fromEntries(files.map((file) => [`node_modules/pkg/${file}`, ''])) });
  const found = createRequire(safePath.join(root, 'index.js')).resolve(`pkg/${subpath.slice(2)}`);
  return safePath.relative(realpathNativeSync(safePath.join(root, 'node_modules/pkg'), root), found);
}

describe('exportedPath', () => {
  it.each<[what: string, exports: unknown, subpath: string]>([
    ['a path', { './a.md': './dist/a.md' }, './a.md'],
    ['a pattern', { './*.md': './dist/*.md' }, './deep/a.md'],
    ['a pattern used twice', { './*.md': './dist/*/*.md' }, './deep/a.md'],
    ['the pattern that says most', { './*': './b.md', './deep/*': './dist/deep/*', './deep/*.txt': './b.md' }, './deep/a.md'],
    ['the longer of two patterns with one beginning', { './*': './b.md', './*.md': './dist/*.md' }, './a.md'],
    ['a path before a pattern', { './*': './b.md', './a.md': './dist/a.md' }, './a.md'],
    ['conditions in conditions', { './a.md': { browser: './b.md', node: { deno: './b.md', default: './dist/a.md' } } }, './a.md'],
    ['a condition with nothing in it, then another', { './a.md': { node: { deno: './b.md' }, default: './dist/a.md' } }, './a.md'],
    ['a list, past what is no target in it', { './a.md': ['dist/a.md', '../a.md', './../a.md', './node_modules/a.md', { node: 'b.md' }, null, './dist/a.md', './b.md'] }, './a.md'],
    ['the first of a list', { './a.md': [{ deno: './b.md' }, './dist/a.md', './b.md'] }, './a.md'],
  ])('answers %s as Node does', (_what, exports, subpath) => {
    expect(exportedPath(exports, subpath)).toMatch(/^\.\//);
    expect(safePath.join(exportedPath(exports, subpath) ?? '')).toBe(nodesAnswer(exports, subpath));
  });

  it('takes what an import would, and what only a require would where there is nothing else', () => {
    expect(exportedPath({ './a.md': { require: './b.md', import: './a.md' } }, './a.md')).toBe('./a.md');
    expect(exportedPath({ './a.md': { require: './b.md' } }, './a.md')).toBe('./b.md');
  });

  it('tells a path the exports close from one they say nothing of', () => {
    expect(exportedPath({ './*': './*', './a.md': null }, './a.md')).toBeNull();
    expect(exportedPath({ './a.md': { deno: './b.md' } }, './a.md')).toBeNull();
    // Closed to an import, whatever a require would take.
    expect(exportedPath({ './a.md': { import: null, require: './b.md' } }, './a.md')).toBeNull();
    for (const exports of [undefined, null, './index.js', ['./index.js'], { import: './index.js' }, { './b.md': './b.md' }, { './deep/*': './*' }, { './a*.md': './b.md' }]) {
      expect(exportedPath(exports, './a.md')).toBeUndefined();
    }
    // A key with a `*` is a pattern, also to a path spelled the same; one with two is none.
    expect(exportedPath({ './*/*.md': './b.md' }, './*/*.md')).toBeUndefined();
  });
});
