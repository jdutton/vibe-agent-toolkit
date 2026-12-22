/**
 * Every fixed path `eslint.config.js` and `vitest.config.ts` name exists. A `files` entry that
 * matches nothing lints nothing, so a renamed file would lose its rule with no failure anywhere.
 *
 * Integration tier: loading the root ESLint config takes over a second. Its planted violations are
 * unit tests (`test/io-boundary/config-paths.test.ts`).
 */

import { existsSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { beforeAll, describe, expect, it } from 'vitest';

import rootVitestConfig from '../../../../vitest.config.js';
import { PROJECT_ROOT } from '../../src/common.js';
import { type ConfigPath, configPathFindings, type EslintBlock, eslintConfigPaths, vitestConfigPaths } from '../../src/io-boundary/config-paths.js';
import { importRootEslintConfig } from '../eslint-clean-files.js';

describe('the paths the root configs name', () => {
  const exists = (path: string): boolean => existsSync(safePath.join(PROJECT_ROOT, path));
  let blocks: readonly EslintBlock[];
  let eslintPaths: readonly ConfigPath[];

  beforeAll(async () => {
    ({ default: blocks } = await importRootEslintConfig<{ default: readonly EslintBlock[] }>());
    eslintPaths = eslintConfigPaths(blocks);
  });

  it('exist, in eslint.config.js', () => {
    expect(configPathFindings(eslintPaths, exists)).toEqual([]);
  });

  it('exist, in vitest.config.ts', () => {
    expect(configPathFindings(vitestConfigPaths(rootVitestConfig), exists)).toEqual([]);
  });

  it('include every file a sole-recording-handle block guards, each named exactly', () => {
    const guarded = blocks.filter((block) => block.rules !== undefined && 'local/sole-recording-handle' in block.rules).flatMap((block) => block.files ?? []);
    expect(guarded.length).toBeGreaterThanOrEqual(2);
    const checked = new Set(eslintPaths.map(({ pattern }) => pattern));
    expect(guarded.filter((file) => typeof file !== 'string' || file.includes('*') || !checked.has(file))).toEqual([]);
  });
});
