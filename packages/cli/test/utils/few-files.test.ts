/** What `runCheckOnFiles` settles with no run. */

import type { ProjectConfig, ResourceCheck } from '@vibe-agent-toolkit/resources';
import { describe, expect, it } from 'vitest';

import { forAFewFiles, requirePlainPaths, silencesOf } from '../../src/utils/few-files.js';

const DATA = 'SELECT r.path FROM data__documents JOIN data__routes r USING (blob, variant)';
const TS = 'SELECT path FROM ts_imports';
const DECLARED = { data: { include: ['settings/*.json'] }, ts: { exclude: ['dist/**'] } };
const checkOf = (sql: string): ResourceCheck => ({ description: 'a check', sql });
const configOf = (extractors?: object): ProjectConfig => ({
  version: 1, resources: { ...(extractors && { extractors }), maps: { repo_text: { module: 'vat:text-search', include: ['**'] } }, reduces: { ts_count: { module: './tools/count.ts', rows: { of: TS } } } },
}) as unknown as ProjectConfig;

describe('the config a check over a few files is run with', () => {
  it.each([
    ['data', DATA, { data: DECLARED.data, ts: { ...DECLARED.ts, allowEmpty: true } }],
    ['ts', TS, { data: { ...DECLARED.data, allowEmpty: true }, ts: DECLARED.ts }],
    ['ts, through a reduce', 'SELECT path FROM ts_count__counts', { data: { ...DECLARED.data, allowEmpty: true }, ts: DECLARED.ts }],
    ['neither', 'SELECT path FROM git_content', { data: { ...DECLARED.data, allowEmpty: true }, ts: { ...DECLARED.ts, allowEmpty: true } }],
  ])('excuses each declared block but the one the check reads: %s', (_reads, sql, extractors) => {
    const config = configOf(DECLARED);
    expect(forAFewFiles(config, checkOf(sql))).toEqual({ ...config, resources: { ...config.resources, extractors } });
  });

  it('is the project\'s own where it declares neither block, and keeps what a block says of itself', () => {
    const config = configOf();
    expect(forAFewFiles(config, checkOf(DATA))).toBe(config);
    const empty = configOf({ data: { ...DECLARED.data, allowEmpty: true } });
    expect(forAFewFiles(empty, checkOf(DATA))).toEqual(empty);
  });
});

describe('what is asked of a run, to say why a check may have no rows', () => {
  it.each([['data', DATA], ['ts', TS]])('is whether a file has rows of `%s`, where config declares no such block', (block, sql) => {
    expect(silencesOf(undefined, [sql])).toEqual([{ probe: `SELECT 1 FROM ${block}__routes LIMIT 1`, said: expect.stringContaining(`the rows of \`${block}\``) as string }]);
    expect(silencesOf(DECLARED as never, [sql])).toEqual([]);
  });

  it('is whether a config compiles a file, and that alone, where a statement reads what imports lead to: a file may import nothing for a good reason', () => {
    const asked = [{ probe: 'SELECT 1 FROM ts_program_files LIMIT 1', said: expect.stringContaining('`ts_import_targets`') as string }];
    expect(silencesOf(undefined, ['SELECT path FROM ts_import_targets'])).toEqual(asked);
    expect(silencesOf(undefined, [TS, 'SELECT path FROM ts_import_targets'])).toEqual(asked);
  });

  it('is nothing where neither is read', () => {
    expect(silencesOf(undefined, ['SELECT path FROM git_content'])).toEqual([]);
  });
});

describe('the paths of a few files', () => {
  it.each([
    [['/etc/a']], [['C:/a']], [['../a']], [['a/../b']], [['./a']], [['a//b']], [[String.raw`a\b`]], [['.git/config']], [['a/.GIT/config']], [['']], [['a.txt', 'A.txt']], [['Docs/a', 'docs/b']],
    [['a', 'a/b']], [['caf\u00E9', 'cafe\u0301']],
  ])('are refused where not every machine has a repository with them: %j', (paths) => {
    expect(() => { requirePlainPaths(paths); }).toThrow(JSON.stringify(paths.at(-1)));
  });

  it('are taken as they are otherwise', () => {
    expect(() => { requirePlainPaths(['a.txt', 'docs/a.md', 'docs/b.md', '.github/x.yml', '.gitignore']); }).not.toThrow();
  });
});
