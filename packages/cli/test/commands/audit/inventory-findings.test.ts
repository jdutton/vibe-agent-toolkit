import { chmodSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { inventoryIssues, inventoryRowIssue, withRelativePath } from '../../../src/commands/audit/inventory-findings.js';

const ROOT = 'C:/Users/someone/market';
const FILE = `${ROOT}/plugins/p/hooks/hooks.json`;
const RELATIVE = 'plugins/p/hooks/hooks.json';

describe('withRelativePath', () => {
  it.each([
    ['forward slashes', FILE],
    ['backslashes, as Node writes a path on Windows', String.raw`C:\Users\someone\market\plugins\p\hooks\hooks.json`],
    ['the long-path prefix', String.raw`\\?\C:\Users\someone\market\plugins\p\hooks\hooks.json`],
  ])('replaces a path spelled with %s', (_spelling, spelled) => {
    expect(withRelativePath(`EPERM: operation not permitted, open '${spelled}'`, FILE, ROOT)).toBe(`EPERM: operation not permitted, open '${RELATIVE}'`);
  });
});

describe('inventoryRowIssue', () => {
  it('names a refused file by its relative path only', () => {
    const message = String.raw`EBUSY: resource busy or locked, open 'C:\Users\someone\market\plugins\p\hooks\hooks.json'`;
    const issue = inventoryRowIssue({ path: FILE, message, unreadable: true }, ROOT);
    expect(issue.location).toBe(RELATIVE);
    expect(JSON.stringify(issue)).not.toContain('someone');
  });

  it('names a refused file outside the root by its link, for it has no location', () => {
    const issue = inventoryRowIssue({ path: 'C:/Users/someone/ext/one/SKILL.md', message: 'EACCES', unreadable: true }, ROOT);
    expect(issue.location).toBeUndefined();
    expect(issue.link).toBe('../ext/one/SKILL.md');
  });
});

describe('inventoryIssues', () => {
  const scratch = tempDirTracker('audit-inventory-findings-');
  let root: string;
  beforeAll(() => {
    root = scratch.create();
    plantFiles(root, { 'shut/one/x.json': '{}', 'listed/x.json': '{}' });
    chmodSync(safePath.join(root, 'shut'), 0o000);
    chmodSync(safePath.join(root, 'listed'), 0o111);
  });
  afterAll(() => {
    for (const dir of ['shut', 'listed']) chmodSync(safePath.join(root, dir), 0o755);
    scratch.cleanupAll();
  });
  const refused = (path: string) => ({ path: safePath.join(root, path), message: 'EACCES', unreadable: true as const });
  const saidOf = (rows: Parameters<typeof inventoryIssues>[0], answered: readonly string[] = []) =>
    inventoryIssues(rows, root, (path) => answered.some((one) => path === safePath.join(root, one))).map(({ code, location }) => `${code} ${location ?? '?'}`);

  it.skipIf(CANNOT_DENY_READS)('says once of a refused directory what it keeps from being read, whether or not it was asked for itself', () => {
    expect(saidOf([refused('shut'), refused('shut/one/x.json')])).toEqual(['SCAN_PATH_UNREADABLE shut']);
    expect(saidOf([refused('shut/one/x.json'), refused('shut/two.json')])).toEqual(['SCAN_PATH_UNREADABLE shut']);
  });

  it.skipIf(CANNOT_DENY_READS)('says of a file that was refused itself, in a directory that would not be listed', () => {
    expect(saidOf([refused('listed'), refused('listed/x.json')])).toEqual(['SCAN_PATH_UNREADABLE listed', 'SCAN_PATH_UNREADABLE listed/x.json']);
  });

  it('says what is wrong with a file by the code of that file, and nothing of one that another reader speaks of', () => {
    const rows = ['p/.claude-plugin/plugin.json', 'p/skills/one/SKILL.md', 'p/skills/two/SKILL.md'].map((path) => ({ path: safePath.join(root, path), message: 'broken' }));
    expect(saidOf(rows, ['p/skills/two/SKILL.md'])).toEqual(['PLUGIN_INVALID_JSON p/.claude-plugin/plugin.json', 'SKILL_MISSING_FRONTMATTER p/skills/one/SKILL.md']);
  });
});
