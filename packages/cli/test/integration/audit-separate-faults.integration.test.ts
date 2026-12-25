/** Two faults are two findings: nothing that an audit found is dropped for a finding of another fault, or for one that the report does not have. */
import { chmodSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { type AuditDocument, documentOf, marketplaceOf } from '../helpers/audit-matrix.js';

const scratch = tempDirTracker('audit-separate-faults-');
const shut: string[] = [];
afterEach(() => {
  for (const path of shut.splice(0)) chmodSync(path, 0o755);
  scratch.cleanupAll();
});

const REFUSED = 'SCAN_PATH_UNREADABLE';
const PLUGIN_JSON = '.claude-plugin/plugin.json';
const SHOP_JSON = '.claude-plugin/marketplace.json';
const CONFIG = 'vibe-agent-toolkit.config.yaml';
const MANIFEST = '{"name":"plug","version":"1.0.0","description":"A plugin.","author":{"name":"Me"},"license":"MIT"}';
const skill = (name: string, body = ''): string => `---\nname: ${name}\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# ${name}\n${body}`;
const DEEP = `---\nname: a\ndescription: Turns a list into a table.\nnested: ${'['.repeat(1001)}${']'.repeat(1001)}\n---\n# Deep\n`;
const ignoring = (code: string): Record<string, string> => ({ [CONFIG]: `resources:\n  validation:\n    severity:\n      ${code}: ignore\n` });
const links = symlinkCapability();
const withLinks = it.skipIf(links === null);
const withDenial = it.skipIf(CANNOT_DENY_READS);

/** A tree of `files`, with `linked` paths each leading to the path it names, and what is in `denied` shut. */
function treeOf(files: Readonly<Record<string, string>>, { linked = {}, denied = [] }: { linked?: Record<string, readonly [string, 'file' | 'dir']>; denied?: readonly string[] } = {}): string {
  const root = scratch.create();
  plantFiles(root, files);
  for (const [from, [to, type]] of Object.entries(linked)) {
    rmSync(safePath.join(root, from), { force: true });
    if (links !== null) createSymlink(links, safePath.join(root, to), safePath.join(root, from), type);
  }
  for (const path of denied) {
    chmodSync(safePath.join(root, path), 0o000);
    shut.push(safePath.join(root, path));
  }
  return root;
}

const auditOf = (path: string, options: Parameters<typeof documentOf>[2] = {}): Promise<AuditDocument> => documentOf('named', path, options);
/** Each finding that is no mere remark, as `code place`. */
const saidIn = ({ findings }: AuditDocument): string[] => findings.filter(({ severity }) => severity !== 'info').map(({ code, location }) => `${code} ${location ?? '?'}`);

describe('a finding that the project ignores speaks for nothing', () => {
  withDenial('for a SKILL.md that was refused, and that another skill links', async () => {
    const files = { ...ignoring('LINK_TARGET_UNREADABLE'), 'a/SKILL.md': skill('a', '\n[B](../b/SKILL.md)\n'), 'b/SKILL.md': skill('b') };
    const document = await auditOf(treeOf(files, { denied: ['b/SKILL.md'] }));
    expect(saidIn(document)).toEqual([`${REFUSED} b/SKILL.md`]);
  });

  withDenial('for what --compat could not look at', async () => {
    const files = { ...ignoring(REFUSED), [`p/${PLUGIN_JSON}`]: MANIFEST, 'p/skills/one/SKILL.md': skill('one'), 'p/skills/lock/a.txt': 'a' };
    const document = await auditOf(safePath.join(treeOf(files, { denied: ['p/skills/lock'] }), 'p'), { compat: true });
    expect(saidIn(document)).toEqual(['COMPAT_NOT_CHECKED skills/lock']);
  });
});

describe('a link that was not followed', () => {
  withLinks.each([
    ['no frontmatter', '# Nothing\n', 'PLUGIN_INVALID_JSON'],
    ['frontmatter too deep to parse', DEEP, 'RESOURCE_PARSE_LIMIT_EXCEEDED'],
  ])('is not said of a SKILL.md with %s, which the plugin was read through', async (_what, text, code) => {
    const root = treeOf({ [`w/p/${PLUGIN_JSON}`]: MANIFEST, 'w/p/skills/a/x.txt': 'x', 'ext/a.md': text }, { linked: { 'w/p/skills/a/SKILL.md': ['ext/a.md', 'file'] } });
    expect(saidIn(await auditOf(safePath.join(root, 'w')))).toEqual([`${code} p/skills/a/SKILL.md`]);
  });
});

describe('one broken file', () => {
  withLinks('is a finding of each of two plugins that link it', async () => {
    const files = { [`p/${PLUGIN_JSON}`]: MANIFEST, [`q/${PLUGIN_JSON}`]: MANIFEST.replace('plug', 'other'), 'shared.json': '{' };
    const root = treeOf(files, { linked: { 'p/.mcp.json': ['shared.json', 'file'], 'q/.mcp.json': ['shared.json', 'file'] } });
    expect(saidIn(await auditOf(root))).toEqual(['PLUGIN_INVALID_JSON p/.mcp.json', 'PLUGIN_INVALID_JSON q/.mcp.json']);
  });
});

describe('one refused directory', () => {
  withDenial('is said once, by the skill that needs a document in it', async () => {
    const files = { [`p/${PLUGIN_JSON}`]: MANIFEST, 'p/skills/a/SKILL.md': skill('a', '\n[Used](r/used.md)\n'), 'p/skills/a/r/used.md': '# Used\n' };
    const document = await auditOf(safePath.join(treeOf(files, { denied: ['p/skills/a/r'] }), 'p'), { warnUnreferencedFiles: true });
    expect(saidIn(document)).toHaveLength(1);
  });
});

describe('--exclude of one of two paths to a plugin', () => {
  const shop = {
    [`m/${SHOP_JSON}`]: marketplaceOf('./plugins/b', './plugins/a'), [`m/plugins/a/${PLUGIN_JSON}`]: MANIFEST,
    'm/plugins/a/skills/x/SKILL.md': skill('x', '\n[Gone](gone.md)\n'),
  };
  const shopWithLink = (): string => safePath.join(treeOf(shop, { linked: { 'm/plugins/b': ['m/plugins/a', 'dir'] } }), 'm');

  withLinks.each([['plugins/b', 'a'], ['plugins/b/**', 'a'], ['plugins/b/skills/**', 'a'], ['plugins/a', 'b']])('%s leaves the other', async (pattern, other) => {
    expect(saidIn(await auditOf(shopWithLink(), { exclude: [pattern] }))).toEqual([`LINK_INTEGRITY_BROKEN plugins/${other}/skills/x/SKILL.md`]);
  });

  withLinks('says what is wrong in it once when neither is excluded, and counts it once', async () => {
    const document = await auditOf(shopWithLink());
    expect(saidIn(document)).toHaveLength(1);
    expect(document.data.files).toHaveLength(3);
  });

  it('leaves out the row of a directory that a pattern names with a slash at its end', async () => {
    const root = treeOf({ [SHOP_JSON]: marketplaceOf('./plugins/a', './plugins/b'), [`plugins/a/${PLUGIN_JSON}`]: MANIFEST, [`plugins/b/${PLUGIN_JSON}`]: '{bad' });
    for (const pattern of ['plugins/b/', '**/b/']) {
      expect((await auditOf(root, { exclude: [pattern] })).data.files.map(({ path }) => path)).toEqual(['.', 'plugins/a']);
    }
  });

  it('is matched from the directory the operator named, in a plugin with no manifest too', async () => {
    const plugins = Object.fromEntries(['a', 'b'].map((name) => [`plugins/${name}/skills/${name}/SKILL.md`, skill(name)]));
    const root = treeOf({ [SHOP_JSON]: marketplaceOf('./plugins/a', './plugins/b'), [`plugins/b/${PLUGIN_JSON}`]: MANIFEST, ...plugins });
    expect((await auditOf(root, { exclude: ['skills/**'] })).data.files.map(({ path }) => path)).toEqual(['.', 'plugins/a/skills/a/SKILL.md', 'plugins/b', 'plugins/b/skills/b/SKILL.md']);
  });
});
