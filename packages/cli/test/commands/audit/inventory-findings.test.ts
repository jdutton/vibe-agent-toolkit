import { describe, expect, it } from 'vitest';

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
  const refused = (path: string) => ({ path: `${ROOT}/${path}`, message: 'EACCES', unreadable: true as const });

  it('says of a directory it could not list that it was refused, and not again of each part it then asked for', () => {
    const rows = [refused('p/skills'), refused('p/skills/one/SKILL.md'), refused('p/hooks.json')];
    expect(inventoryIssues(rows, ROOT).map(({ location }) => location)).toEqual(['p/skills', 'p/hooks.json']);
  });

  it('says what is wrong with a file it did read, wherever it is', () => {
    const rows = [refused('p/skills'), { path: `${ROOT}/p/skills/one/SKILL.md`, message: 'no frontmatter' }];
    expect(inventoryIssues(rows, ROOT).map(({ code }) => code)).toEqual(['SCAN_PATH_UNREADABLE', 'PLUGIN_INVALID_JSON']);
  });
});
