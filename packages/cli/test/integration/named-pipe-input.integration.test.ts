/**
 * A named pipe where an input file belongs is refused as the input's, never waited on. Nobody writes
 * to these pipes, so a reader that opened one the ordinary way would hang the run for good.
 */

import { execFileSync } from 'node:child_process';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { resolveExecutable } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { readPackageJson } from '../../src/commands/claude/plugin/helpers.js';
import { parsePluginJsonFiles, readAuthorPluginJson } from '../../src/commands/claude/plugin/plugin-validators.js';
import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { readPackageJsonOrAbsent } from '../../src/utils/package-json.js';
import { readInputFile } from '../../src/utils/project-root-policy.js';
import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

const scratch = useScratchTmpdir('named-pipe-input-');

/** What `read` threw; fails when it threw nothing. */
async function refusalOf(read: () => unknown): Promise<unknown> {
  try {
    await read();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

// mkfifo is POSIX-only.
describe.skipIf(process.platform === 'win32')('a named pipe where an input file belongs', () => {
  it.each<[relativePath: string, read: (dir: string, pipe: string) => unknown]>([
    ['hooks/hooks.json', (dir) => parsePluginJsonFiles(dir)],
    ['.mcp.json', (dir) => parsePluginJsonFiles(dir)],
    ['.claude-plugin/plugin.json', (dir) => readAuthorPluginJson(dir)],
    ['package.json', (_dir, pipe) => readPackageJsonOrAbsent(pipe)],
    ['README.md', (_dir, pipe) => readInputFile(pipe, { origin: 'config', message: 'absent' })],
  ])('refuses %s', async (relativePath, read) => {
    const pipe = safePath.join(scratch(), relativePath);
    mkdirSyncReal(safePath.join(pipe, '..'), { recursive: true });
    execFileSync(resolveExecutable('mkfifo'), [pipe]);

    expect(refusalCodeOf(await refusalOf(() => read(scratch(), pipe)))).toBe('INPUT_UNREADABLE');
  });

  it('is an errno from readPackageJson, whose caller classifies it', async () => {
    execFileSync(resolveExecutable('mkfifo'), [safePath.join(scratch(), 'package.json')]);

    expect(await refusalOf(() => readPackageJson(scratch(), { side: 'source', label: 'The package' }))).toMatchObject({ code: 'EFTYPE' });
  });
});
