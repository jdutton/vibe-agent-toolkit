/**
 * The paths a lint or test config names, planted in memory. The real configs are held by the
 * integration tier.
 */

import { describe, expect, it } from 'vitest';

import { configPathFindings, eslintConfigPaths, fixedPath, vitestConfigPaths } from '../../src/io-boundary/config-paths.js';

const GONE = 'packages/x/src/gone.ts';
const PRESENT = new Set(['packages', 'packages/x/src', 'packages/x/src/here.ts']);
const exists = (path: string): boolean => PRESENT.has(path);

describe('fixedPath', () => {
  it.each([
    [GONE, GONE],
    ['./packages/x/src/', 'packages/x/src'],
    ['packages/x/src/**/*.ts', 'packages/x/src'],
    ['packages/*/src/a.ts', 'packages'],
    ['packages/{x,y}/a.ts', 'packages'],
    ['packages/x/[ab].ts', 'packages/x'],
    ['packages/x/+(a|b).ts', 'packages/x'],
    ['!packages/x/src', 'packages/x/src'],
    ['**/*.ts', undefined],
  ])('%s is %s', (pattern, expected) => {
    expect(fixedPath(pattern)).toBe(expected);
  });
});

describe('eslintConfigPaths', () => {
  it('takes files and the package paths in rule options, and no ignores', () => {
    const blocks = [
      { files: ['test/**/*.ts', ['packages/x/**', '**/*.ts']], ignores: ['packages/ignored/dist'] },
      { rules: { 'local/a': ['error', { allow: ['packages/x/src/here.ts'], nested: [{ in: GONE }] }], off: 'off', other: ['warn', { message: 'see packages/x', max: 3 }] } },
    ];
    expect(eslintConfigPaths(blocks)).toEqual([
      { from: 'eslint.config.js files', pattern: 'test/**/*.ts' },
      { from: 'eslint.config.js files', pattern: 'packages/x/**' },
      { from: 'eslint.config.js files', pattern: '**/*.ts' },
      { from: 'eslint.config.js options of local/a', pattern: 'packages/x/src/here.ts' },
      { from: 'eslint.config.js options of local/a', pattern: GONE },
    ]);
  });
});

describe('vitestConfigPaths', () => {
  it('takes the setup files, the tests and what coverage counts or leaves out', () => {
    const test = { setupFiles: ['./setup.js'], include: ['a/**'], exclude: ['**/dist/**'], coverage: { include: ['b/**'], exclude: [GONE] } };
    expect(vitestConfigPaths({ test }).map(({ pattern }) => pattern)).toEqual(['./setup.js', 'a/**', '**/dist/**', 'b/**', GONE]);
  });
});

describe('configPathFindings', () => {
  it('is clean when every fixed path exists', () => {
    expect(configPathFindings([{ from: 'c', pattern: 'packages/x/src/here.ts' }, { from: 'c', pattern: 'packages/x/src/**' }, { from: 'c', pattern: '**/*.ts' }], exists)).toEqual([]);
  });

  it('red: a renamed file, once however often a config repeats it', () => {
    const { rules, ...block } = { files: [GONE], rules: {} };
    expect(configPathFindings(eslintConfigPaths([block, { ...block, rules }]), exists)).toEqual([
      `eslint.config.js files: '${GONE}' names ${GONE}, which does not exist; name the file it became, or delete the entry`,
    ]);
  });

  it('red: no path to check is a finding, not a pass', () => {
    expect(configPathFindings([{ from: 'c', pattern: '**/*.ts' }], exists)).toEqual(['config-paths: no pattern names a fixed path, so nothing was checked; pass the loaded configs']);
  });
});
