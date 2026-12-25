/**
 * Shipping code stops a child with `stopChild` or `killProcessTree`: a child that never started has no
 * pid, and until its error arrives Node's own `kill` signals pid 0 for it, the caller's whole group.
 *
 * Integration tier: it loads the repo's whole ESLint config. The fixture need not exist on disk.
 */

import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { syntaxRuleLinter } from '../eslint-clean-files.js';

const findingsOf = syntaxRuleLinter(PROJECT_ROOT, ['no-restricted-syntax']);

/** A call of a child's own `kill`, in the spelling `call`. */
const planted = (call: string): string => `export const stop = (child: { kill(signal?: string): boolean }): unknown => ${call};\n`;

describe("a child's own kill", () => {
  it.each([
    'packages/cli/src/planted.ts',
    'packages/dev-tools/src/planted.ts',
    'packages/utils/src/io/process/planted.ts',
    'packages/utils/src/io/archive/primitives.ts',
    'packages/utils/src/git-no-answer.ts',
    'packages/utils/src/errors/vat-error.ts',
  ])('is refused in %s, naming what to call', async (file) => {
    expect(await findingsOf(file, planted('child.kill()'))).toEqual([expect.stringContaining('stopChild')]);
  });

  it.each(["child.kill('SIGTERM')", "child?.kill('SIGKILL')", "child['kill']()"])('is refused as %s', async (call) => {
    expect(await findingsOf('packages/cli/src/planted.ts', planted(call))).toEqual([expect.stringContaining('stopChild')]);
  });

  it('says nothing about the process kill, which takes the pid, nor about a test', async () => {
    expect(await findingsOf('packages/utils/src/planted.ts', "export const end = (pid: number): boolean => process.kill(pid, 'SIGTERM');\n")).toEqual([]);
    expect(await findingsOf('packages/cli/test/planted.test.ts', planted('child.kill()'))).toEqual([]);
  });
});
