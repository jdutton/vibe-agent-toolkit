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

/** `stopChild`'s own file. */
const EXEMPT = 'packages/utils/src/io/process/kill-process-tree.ts';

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

  it('is let through in the one file that wraps it, and nothing else is', async () => {
    expect(await findingsOf(EXEMPT, planted('child.kill()'))).toEqual([]);
    expect(await findingsOf(EXEMPT.replace('kill-process-tree', 'kill-process-tree-more'), planted('child.kill()'))).toHaveLength(1);
  });

  it.each([
    ['a class of bare Error', 'export class Planted extends Error {}\n', 'VatError'],
    ['a dispatch on a message', "export const told = (error: Error): boolean => error.message.includes('gone');\n", 'Do not dispatch on an error message'],
    ['a regex on a message', 'export const told = (error: Error): boolean => /gone/.test(error.message);\n', 'Do not test a regex'],
    ["git's silence in a literal", "export const said = 'git did not answer for it';\n", 'gitNoAnswerFor'],
    ["git's silence in a template", 'export const said = (root: string): string => `git did not answer for ${root}`;\n', 'gitNoAnswerFor'],
    ['an archive library loaded lazily', "export const load = (): Promise<unknown> => import('tar');\n", 'archive'],
    ['the io timer loaded lazily', "export const load = (): Promise<unknown> => import('../place/io-timing.js');\n", 'exit dump'],
  ])('leaves %s refused in that file', async (_what, code, message) => {
    expect(await findingsOf(EXEMPT, code)).toEqual([expect.stringContaining(message)]);
  });
});
