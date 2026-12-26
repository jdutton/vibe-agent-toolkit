/**
 * What a scan makes of a name that is not the kind of thing its name says: git lists a link as a file, whatever it leads
 * to, and lists what was deleted. A name decides which validator is asked, and never that a directory is walked.
 */
import { chmodSync, rmSync } from 'node:fs';

import { relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { CANNOT_DENY_READS, type FaultFsSession, installFaultFs, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

import { auditCommand } from '../../src/commands/audit.js';
import { documentOf, HOST, linkTo, marketplaceOf } from '../helpers/audit-matrix.js';
import { captureCommand } from '../helpers/stdout-capture.js';

const scratch = tempDirTracker('audit-met-by-name-');
const shut: string[] = [];
afterEach(() => {
  for (const path of shut.splice(0)) chmodSync(path, 0o755);
  scratch.cleanupAll();
});

const REGISTRIES = ['installed_plugins.json', 'known_marketplaces.json'] as const;
const PLUGIN = '.claude-plugin/plugin.json';
const SHOP = '.claude-plugin/marketplace.json';
const MANIFEST = '{"name":"one","version":"1.0.0"}';
const BROKEN = '{bad';
const NO_FRONTMATTER = '# Nothing\n';
const SKILL = '---\nname: one\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# One\n';
const NOTES = 'PACKAGED_AGENT_INSTRUCTION_FILE';

function shutAt(path: string, mode = 0o000): void {
  shut.push(path);
  chmodSync(path, mode);
}

function treeOf(files: Readonly<Record<string, string>>): string {
  const root = scratch.create();
  plantFiles(root, files);
  return root;
}

/** Put everything in `repo` in the index of a repository there. */
function track(repo: string): void {
  runGitOrThrow(['init', '-q'], { cwd: repo });
  // Git for Windows takes no link for one unless it is told that the disk has them.
  runGitOrThrow(['-c', 'core.symlinks=true', 'add', '-A'], { cwd: repo });
}

/** What the audit of `dir` says, each line a code or a type and the place it is of. */
async function saidOf(dir: string): Promise<{ readonly rows: string[]; readonly findings: string[] }> {
  const { data, findings } = await documentOf('named', dir, {});
  return {
    rows: data.files.map(({ type, path }) => `${type} ${path}`).toSorted((a, b) => a.localeCompare(b)),
    findings: findings.map(({ code, location, link }) => `${code} ${location ?? link ?? '?'}`).toSorted((a, b) => a.localeCompare(b)),
  };
}

/** What was asked of the disk beneath any of `dirs`. */
const beneath = (calls: FaultFsSession['calls'], dirs: readonly string[]): string[] =>
  calls.filter(({ path }) => dirs.map((dir) => safePath.relative(dir, path)).some((at) => at !== '' && !relativeEscapesRoot(at))).map(({ op, path }) => `${op} ${path}`);

/** What a link leads to: `undefined` is itself. */
const TARGETS = {
  'a directory in the tree': 'repo/held',
  'a directory outside it': 'outside/held',
  'a plugin outside it': 'outside/plug',
  nothing: 'outside/gone',
  itself: undefined,
} as const;

/** The tree with `repo/d/<name>` a link to `to`, and what an audit of `repo` says and asks the disk for beneath the link or what it leads to. */
async function throughLink(name: string, to: string | undefined, inGit: boolean): Promise<Awaited<ReturnType<typeof saidOf>> & { readonly beneath: string[] }> {
  const root = treeOf({
    'repo/one/SKILL.md': SKILL, 'repo/d/notes.md': 'x\n', 'repo/held/notes.md': 'x\n',
    'outside/held/SKILL.md': NO_FRONTMATTER, 'outside/held/installed_plugins.json': BROKEN,
    [`outside/plug/${PLUGIN}`]: BROKEN, 'outside/plug/skills/one/SKILL.md': NO_FRONTMATTER,
  });
  const link = safePath.join(root, 'repo/d', name);
  linkTo(to === undefined ? link : safePath.join(root, to), link, to === undefined ? 'file' : 'dir');
  const repo = safePath.join(root, 'repo');
  if (inGit) track(repo);
  const session = installFaultFs({ within: root });
  try {
    const said = await saidOf(repo);
    return { ...said, beneath: beneath(session.calls, [link, safePath.join(root, 'outside/held'), safePath.join(root, 'outside/plug')]) };
  } finally {
    session.restore();
  }
}

describe.skipIf(!HOST.links)('a link that has the name of a registry file', () => {
  for (const [what, to] of Object.entries(TARGETS)) {
    it.each(REGISTRIES)(`is audited as no directory when it leads to ${what}: %s`, async (name) => {
      // Git lists the link as a file; a walk reports each link that it does not follow.
      for (const [inGit, code] of [[true, 'UNKNOWN_FORMAT'], [false, 'SCAN_PATH_UNREADABLE']] as const) {
        expect(await throughLink(name, to, inGit)).toEqual({ rows: ['agent-skill one/SKILL.md', `unknown d/${name}`], findings: [`${code} d/${name}`], beneath: [] });
      }
    });
  }

  it('is validated as the registry it leads to', async () => {
    const root = treeOf({ 'repo/d/notes.md': 'x\n', 'outside/registry.json': BROKEN });
    linkTo(safePath.join(root, 'outside/registry.json'), safePath.join(root, 'repo/d/installed_plugins.json'), 'file');
    track(safePath.join(root, 'repo'));
    expect(await saidOf(safePath.join(root, 'repo'))).toEqual({ rows: ['registry d/installed_plugins.json'], findings: ['REGISTRY_INVALID_JSON d/installed_plugins.json'] });
  });
});

describe.skipIf(!HOST.links)('a link that has another name the audit knows, and leads to a directory', () => {
  it.each(['SKILL.md', PLUGIN, SHOP, 'vibe-agent-toolkit.config.yaml'])('is never walked: %s', async (name) => {
    const root = treeOf({ 'repo/d/notes.md': 'x\n', 'repo/d/.claude-plugin/notes.md': 'x\n', 'repo/d/skills/one/SKILL.md': SKILL, 'outside/SKILL.md': NO_FRONTMATTER, 'outside/installed_plugins.json': BROKEN });
    linkTo(safePath.join(root, 'outside'), safePath.join(root, 'repo/d', name), 'dir');
    track(safePath.join(root, 'repo'));
    const session = installFaultFs({ within: root });
    try {
      const { rows, findings } = await saidOf(safePath.join(root, 'repo'));
      expect(findings).toContain(`SCAN_PATH_UNREADABLE d/${name}`);
      expect(rows.filter((row) => row.includes(`${name}/`))).toEqual([]);
      expect(beneath(session.calls, [safePath.join(root, 'outside'), safePath.join(root, 'repo/d', name)])).toEqual([]);
    } finally {
      session.restore();
    }
  });
});

describe('a .claude-plugin/ that git lists', () => {
  it('is no format that is unknown when the disk does not have it', async () => {
    const root = treeOf({ [`d/${PLUGIN}`]: MANIFEST, 'd/skills/one/SKILL.md': SKILL });
    track(root);
    rmSync(safePath.join(root, 'd/.claude-plugin'), { recursive: true });
    expect(await saidOf(root)).toEqual({ rows: ['agent-skill d/skills/one/SKILL.md'], findings: [] });
  });

  it('is nothing at all when the whole plugin is gone, or a file is in its place', async () => {
    for (const inPlace of [{}, { d: 'x\n' }]) {
      const root = treeOf({ [`d/${PLUGIN}`]: MANIFEST, 'd/.mcp.json': '{}', 'one/SKILL.md': SKILL });
      track(root);
      rmSync(safePath.join(root, 'd'), { recursive: true });
      plantFiles(root, inPlace);
      expect(await saidOf(root)).toEqual({ rows: ['agent-skill one/SKILL.md'], findings: [] });
    }
  });

  it.skipIf(CANNOT_DENY_READS)('is refused once when it is there and may not be searched', async () => {
    const root = treeOf({ [`d/${PLUGIN}`]: MANIFEST, 'd/.mcp.json': BROKEN, 'd/skills/one/SKILL.md': SKILL });
    track(root);
    shutAt(safePath.join(root, 'd/.claude-plugin'));
    expect(await saidOf(root)).toEqual({ rows: ['agent-skill d/skills/one/SKILL.md', 'unknown d', 'unknown d/.claude-plugin'], findings: ['PLUGIN_INVALID_JSON d/.mcp.json', 'SCAN_PATH_UNREADABLE d/.claude-plugin'] });
  });

  it('is one when only its manifest is gone', async () => {
    const root = treeOf({ [`d/${PLUGIN}`]: MANIFEST, 'd/skills/one/SKILL.md': SKILL });
    track(root);
    rmSync(safePath.join(root, 'd', PLUGIN));
    expect(await saidOf(root)).toEqual({ rows: ['agent-skill d/skills/one/SKILL.md', 'unknown d'], findings: ['UNKNOWN_FORMAT d'] });
  });
});

/** How often the notes at `d/<path>` are reported when `d` is named, and when the directory above it is. */
async function notesOf(root: string, path: string): Promise<Record<'named' | 'met', number>> {
  const timesIn = async (dir: string, place: string): Promise<number> => (await saidOf(dir)).findings.filter((line) => line === `${NOTES} ${place}`).length;
  return { named: await timesIn(safePath.join(root, 'd'), path), met: await timesIn(root, `d/${path}`) };
}

describe('notes beside a skill are reported once, whichever validation gets to search for them', () => {
  const once = { named: 1, met: 1 };

  it('of a skill that is a marketplace', async () => {
    const root = treeOf({ 'd/SKILL.md': SKILL, 'd/CLAUDE.md': '# Notes\n', [`d/${SHOP}`]: marketplaceOf() });
    expect(await notesOf(root, 'CLAUDE.md')).toEqual(once);
  });

  it('of a skill that is a plugin', async () => {
    const root = treeOf({ 'd/SKILL.md': SKILL, 'd/CLAUDE.md': '# Notes\n', [`d/${PLUGIN}`]: MANIFEST, 'd/skills/two/SKILL.md': SKILL, 'd/skills/two/CLAUDE.md': '# Notes\n' });
    expect(await notesOf(root, 'CLAUDE.md')).toEqual(once);
    expect(await notesOf(root, 'skills/two/CLAUDE.md')).toEqual(once);
  });

  it.skipIf(CANNOT_DENY_READS)('of a skill in a plugin that could not be searched, a marketplace or not', async () => {
    for (const beside of [{}, { [`d/${SHOP}`]: marketplaceOf() }, { 'd/SKILL.md': SKILL }]) {
      const root = treeOf({ ...beside, [`d/${PLUGIN}`]: MANIFEST, 'd/bin/run.py': 'x = 1\n', 'd/skills/two/SKILL.md': SKILL, 'd/skills/two/CLAUDE.md': '# Notes\n' });
      shutAt(safePath.join(root, 'd/bin'));
      expect(await notesOf(root, 'skills/two/CLAUDE.md')).toEqual(once);
    }
  });
});

/** How the verb refuses to audit `path`. */
async function refusalOf(path: string): Promise<{ readonly exited: number | undefined; readonly code: unknown }> {
  const { stdout, exited } = await captureCommand(() => auditCommand(path, {}));
  return { exited, code: parseAllDocuments(stdout)[0]?.toJS().error?.code };
}

describe('a named path that cannot be looked into is the refusal of the input, and never a defect', () => {
  it.skipIf(!HOST.links)('a link to itself', async () => {
    const link = safePath.join(scratch.create(), 'loop');
    linkTo(link, link, 'file');
    expect(await refusalOf(link)).toEqual({ exited: 2, code: 'INPUT_UNREADABLE' });
  });

  it.skipIf(!HOST.links || CANNOT_DENY_READS)('a link to a directory that may not be searched, or to a plugin whose .claude-plugin may not', async () => {
    for (const [refused, mode] of [['d', 0o000], ['d/.claude-plugin', 0o444]] as const) {
      const root = treeOf({ [`d/${PLUGIN}`]: MANIFEST });
      linkTo(safePath.join(root, 'd'), safePath.join(root, 'link'), 'dir');
      shutAt(safePath.join(root, refused), mode);
      expect(await refusalOf(safePath.join(root, 'link'))).toEqual({ exited: 2, code: 'INPUT_UNREADABLE' });
    }
  });

  it('a registry file spelled in another case', async () => {
    const root = treeOf({ 'Installed_Plugins.json': '{}' });
    expect(await refusalOf(safePath.join(root, 'Installed_Plugins.json'))).toEqual({ exited: 2, code: 'USAGE_INVALID' });
    // Beside one that is known, or the scan would say that it examined nothing.
    plantFiles(root, { 'known_marketplaces.json': '{}' });
    expect((await saidOf(root)).rows).toEqual(['registry known_marketplaces.json']);
  });
});
