/** What an operator sees of `node:sqlite` loading: nothing where Node has it, and what to do where it does not. */

import { afterAll, describe, expect, it } from 'vitest';

import { createIsolatedScratch, executeCli, fs, getBinPath, isolatedScratchEnv, safePath } from './test-common.js';

const BIN = getBinPath(import.meta.url);
const scratch = createIsolatedScratch('vat-sqlite-load-');
const project = safePath.join(scratch, 'project');
fs.mkdirSync(project);
fs.writeFileSync(safePath.join(project, 'a.md'), '# A\n');

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const query = async (nodeArgs: readonly string[]): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
  await executeCli(BIN, ['resources', 'query', 'SELECT path FROM resource_realizations'], {
    cwd: project,
    env: { ...isolatedScratchEnv(scratch), VAT_CACHE_DIR: safePath.join(scratch, 'cache') },
    nodeArgs,
  });

describe('vat resources query', () => {
  it('answers without the warning Node prints as it loads the module', async () => {
    const { status, stdout, stderr } = await query([]);
    expect([status, stderr]).toEqual([0, expect.not.stringContaining('ExperimentalWarning')]);
    expect(stdout).toContain('a.md');
  });

  it('says that this Node is too old when it has no such module, not that a package is missing', async () => {
    const { status, stdout, stderr } = await query(['--no-experimental-sqlite']);
    expect(status).toBe(2);
    expect(stdout + stderr).toContain('needs `node:sqlite`, which this Node does not have');
  });
});
