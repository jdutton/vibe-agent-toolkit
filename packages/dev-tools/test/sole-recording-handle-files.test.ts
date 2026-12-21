/**
 * The `local/sole-recording-handle` blocks in `eslint.config.js` select their files by exact path,
 * so renaming a subject module drops the guard with no failure anywhere: a `files` entry that
 * matches nothing lints nothing. This holds every path those blocks name to a file that exists.
 *
 * Red: rename `packages/resources/src/projection/tsconfig-subject.ts` and the list below names it.
 */
import { existsSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { importRootEslintConfig } from './eslint-clean-files.js';

interface ConfigBlock {
  readonly files?: readonly unknown[];
  readonly rules?: Readonly<Record<string, unknown>>;
}

describe('the sole-recording-handle blocks of eslint.config.js', () => {
  it('name only files that exist, and name at least the two subject modules', async () => {
    const { default: blocks } = await importRootEslintConfig<{ default: readonly ConfigBlock[] }>();
    const named = blocks
      .filter((block) => block.rules !== undefined && 'local/sole-recording-handle' in block.rules)
      .flatMap((block) => (block.files ?? []).filter((file): file is string => typeof file === 'string'));
    expect(named.length).toBeGreaterThanOrEqual(2);
    const root = resolveFromImportMeta(import.meta.url, '..', '..', '..');
    expect(named.filter((file) => !existsSync(safePath.join(root, file)))).toEqual([]);
  });
});
