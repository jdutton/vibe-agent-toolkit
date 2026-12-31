/**
 * VAT's own SQL numbers no parameter: Node 22.16's `node:sqlite` binds no positional value to `?1`, and
 * throws, where a later Node binds it. So the text is refused on every Node, not only where it fails.
 *
 * Integration tier: it loads the repo's whole ESLint config. The fixture need not exist on disk.
 */

import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { syntaxRuleLinter } from '../eslint-clean-files.js';

const findingsOf = syntaxRuleLinter(PROJECT_ROOT, ['no-restricted-syntax']);
const IN_THE_STORE = 'packages/projection-sqlite/src/planted.ts';

describe('a numbered parameter in SQL', () => {
  it.each([
    ['alone', "export const at = '?1';\n"],
    ['in a statement', "export const sql = 'SELECT 1 WHERE a = ?12';\n"],
    ['in a template', 'export const sql = (table: string): string => `SELECT 1 FROM ${table} WHERE a = ?1`;\n'],
    ['numbered as it runs', 'export const at = (index: number): string => `?${String(index)}`;\n'],
  ])('is refused %s, naming what to write', async (_how, code) => {
    expect(await findingsOf(IN_THE_STORE, code)).toEqual([expect.stringContaining('$name')]);
  });

  it('is refused in every package', async () => {
    expect(await findingsOf('packages/cli/src/planted.ts', "export const sql = 'SELECT ?1';\n")).toHaveLength(1);
  });

  it('is told from a bare or a named one, from a query string elsewhere, and from a test', async () => {
    expect(await findingsOf(IN_THE_STORE, "export const sql = 'SELECT ?, ?, $a';\nexport const all = (names: readonly string[]): string => `(${names.map(() => '?').join()})`;\n")).toEqual([]);
    expect(await findingsOf('packages/cli/src/planted.ts', 'export const url = (query: string): string => `?${query}`;\n')).toEqual([]);
    expect(await findingsOf('packages/projection-sqlite/test/planted.test.ts', "export const at = '?1';\n")).toEqual([]);
  });

  it.each([
    ['a dispatch on a message', "export const told = (error: Error): boolean => error.message.includes('gone');\n", 'Do not dispatch on an error message'],
    ["a child's own kill", 'export const stop = (child: { kill(): boolean }): unknown => child.kill();\n', 'stopChild'],
    ["git's silence", "export const said = 'git did not answer for it';\n", 'gitNoAnswerFor'],
    ['an archive library loaded lazily', "export const load = (): Promise<unknown> => import('tar');\n", 'archive'],
  ])('leaves %s refused in the package that writes the SQL', async (_what, code, message) => {
    expect(await findingsOf(IN_THE_STORE, code)).toEqual([expect.stringContaining(message)]);
  });
});
