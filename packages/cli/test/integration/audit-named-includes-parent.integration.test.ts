/**
 * What a named directory examines includes everything its parent examines beneath it, and so does what it says.
 *
 * Each layout is audited from its top and from every directory in it. What the top says of a place beneath a directory,
 * and the directory does not when it is named itself, is recorded beside the layout and held to it exactly: a layout goes
 * red when an entry is fixed, and when it is missed in another way.
 */
import { chmodSync } from 'node:fs';

import { forEachInOrder, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { asLongChain, documentOf, HOST, marketplaceOf } from '../helpers/audit-matrix.js';

const scratch = tempDirTracker('audit-named-includes-parent-');
const shut: string[] = [];
afterEach(() => {
  for (const path of shut.splice(0)) chmodSync(path, 0o755);
  scratch.cleanupAll();
});

const MARKER = '.claude-plugin';
const PLUGIN = `${MARKER}/plugin.json`;
const SHOP = `${MARKER}/marketplace.json`;
const MANIFEST = '{"name":"plug","version":"1.0.0","description":"A plugin.","author":{"name":"T"},"license":"MIT"}';
const BROKEN = '{bad';
const NO_FRONTMATTER = '# Nothing\n';
const SKILL = '---\nname: one\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# One\n';

interface Layout {
  readonly files: Readonly<Record<string, string>>;
  /** A directory that lists what is in it, and may not be searched. */
  readonly unsearchable?: string;
  /** A file at the end of more links than VAT follows. */
  readonly chained?: string;
  /** All that the top says: two audits that say nothing would miss nothing. */
  readonly top: readonly string[];
  /** By directory: what the top says of a place beneath it, and it does not. */
  readonly misses: Readonly<Record<string, readonly string[]>>;
}

const LAYOUTS: Readonly<Record<string, Layout>> = {
  'a plugin with parts where its inventory does not look': {
    files: { [`p/${PLUGIN}`]: MANIFEST, 'p/extra/SKILL.md': NO_FRONTMATTER, [`p/nested/${PLUGIN}`]: BROKEN },
    top: ['agent-skill p/extra/SKILL.md', 'claude-plugin p', 'claude-plugin p/nested', `PLUGIN_INVALID_JSON p/nested/${PLUGIN}`, 'SKILL_MISSING_FRONTMATTER p/extra/SKILL.md'],
    misses: { p: ['agent-skill p/extra/SKILL.md', 'claude-plugin p/nested', `PLUGIN_INVALID_JSON p/nested/${PLUGIN}`, 'SKILL_MISSING_FRONTMATTER p/extra/SKILL.md'] },
  },
  'a plugin with a grouped skill': {
    files: { [`p/${PLUGIN}`]: MANIFEST, 'p/skills/group/one/SKILL.md': NO_FRONTMATTER, 'p/skills/two/SKILL.md': NO_FRONTMATTER },
    top: ['agent-skill p/skills/group/one/SKILL.md', 'agent-skill p/skills/two/SKILL.md', 'claude-plugin p', 'SKILL_MISSING_FRONTMATTER p/skills/group/one/SKILL.md', 'SKILL_MISSING_FRONTMATTER p/skills/two/SKILL.md'],
    misses: { p: ['agent-skill p/skills/group/one/SKILL.md', 'SKILL_MISSING_FRONTMATTER p/skills/group/one/SKILL.md'] },
  },
  'a skill, a plugin and a marketplace of another in one directory': {
    files: { 'd/SKILL.md': NO_FRONTMATTER, [`d/${PLUGIN}`]: '{}', [`d/${SHOP}`]: marketplaceOf('./sub'), 'd/.mcp.json': BROKEN, [`d/sub/${PLUGIN}`]: BROKEN },
    top: ['agent-skill d/SKILL.md', 'claude-plugin d', 'claude-plugin d/sub', 'marketplace d', 'PLUGIN_INVALID_JSON d/.mcp.json', `PLUGIN_INVALID_JSON d/sub/${PLUGIN}`, `PLUGIN_INVALID_SCHEMA d/${PLUGIN}`, 'SKILL_MISSING_FRONTMATTER d/SKILL.md'],
    misses: { d: ['claude-plugin d/sub', `PLUGIN_INVALID_JSON d/sub/${PLUGIN}`] },
  },
  'a skill beside a marketplace of another': {
    files: { 'd/SKILL.md': NO_FRONTMATTER, [`d/${SHOP}`]: marketplaceOf('./sub'), [`d/sub/${PLUGIN}`]: BROKEN },
    top: ['agent-skill d/SKILL.md', 'claude-plugin d/sub', 'marketplace d', `PLUGIN_INVALID_JSON d/sub/${PLUGIN}`, 'SKILL_MISSING_FRONTMATTER d/SKILL.md'],
    misses: { d: ['claude-plugin d/sub', `PLUGIN_INVALID_JSON d/sub/${PLUGIN}`] },
  },
  'a plugin that is a marketplace of itself and of another': {
    files: { [`d/${PLUGIN}`]: '{}', [`d/${SHOP}`]: marketplaceOf('./', './sub'), [`d/sub/${PLUGIN}`]: BROKEN },
    top: ['claude-plugin d', 'claude-plugin d/sub', 'marketplace d', `PLUGIN_INVALID_JSON d/sub/${PLUGIN}`, `PLUGIN_INVALID_SCHEMA d/${PLUGIN}`],
    misses: {},
  },
  'a marketplace that is not JSON': {
    files: { [`m/${SHOP}`]: BROKEN, [`m/plugins/p/${PLUGIN}`]: BROKEN },
    top: ['claude-plugin m/plugins/p', 'marketplace m', `MARKETPLACE_INVALID_JSON m/${SHOP}`, `PLUGIN_INVALID_JSON m/plugins/p/${PLUGIN}`],
    misses: { m: ['claude-plugin m/plugins/p', `PLUGIN_INVALID_JSON m/plugins/p/${PLUGIN}`] },
  },
  'a plugin beside a marketplace that is not JSON': {
    files: { [`m/${PLUGIN}`]: '{}', [`m/${SHOP}`]: BROKEN, 'm/skills/one/SKILL.md': NO_FRONTMATTER },
    top: ['agent-skill m/skills/one/SKILL.md', 'claude-plugin m', 'marketplace m', `MARKETPLACE_INVALID_JSON m/${SHOP}`, `PLUGIN_INVALID_SCHEMA m/${PLUGIN}`, 'SKILL_MISSING_FRONTMATTER m/skills/one/SKILL.md'],
    misses: {},
  },
  'a marketplace whose plugin has no plugin.json': {
    files: { [`m/${SHOP}`]: marketplaceOf('./p'), 'm/p/hooks/hooks.json': BROKEN, 'm/p/skills/one/SKILL.md': NO_FRONTMATTER },
    top: ['agent-skill m/p/skills/one/SKILL.md', 'marketplace m', 'SKILL_MISSING_FRONTMATTER m/p/skills/one/SKILL.md'],
    misses: {},
  },
  'a .claude-plugin with neither manifest': {
    files: { [`d/${MARKER}/notes.md`]: 'x\n', 'd/.mcp.json': BROKEN, 'd/skills/one/SKILL.md': NO_FRONTMATTER },
    top: ['agent-skill d/skills/one/SKILL.md', 'PLUGIN_INVALID_JSON d/.mcp.json', 'SKILL_MISSING_FRONTMATTER d/skills/one/SKILL.md', 'unknown d', 'UNKNOWN_FORMAT d'],
    misses: {},
  },
  'a .claude-plugin that may not be searched': {
    files: { [`d/${PLUGIN}`]: MANIFEST, 'd/.mcp.json': BROKEN, 'd/skills/one/SKILL.md': NO_FRONTMATTER },
    unsearchable: `d/${MARKER}`,
    top: ['agent-skill d/skills/one/SKILL.md', 'PLUGIN_INVALID_JSON d/.mcp.json', 'SCAN_PATH_UNREADABLE d', 'SKILL_MISSING_FRONTMATTER d/skills/one/SKILL.md', 'unknown d'],
    misses: {},
  },
  'a plugin.json at the end of too many links': {
    files: { [`d/${PLUGIN}`]: MANIFEST, 'd/skills/one/SKILL.md': NO_FRONTMATTER },
    chained: `d/${PLUGIN}`,
    top: ['agent-skill d/skills/one/SKILL.md', `SCAN_PATH_UNREADABLE d/${PLUGIN}`, 'SKILL_MISSING_FRONTMATTER d/skills/one/SKILL.md', `unknown d/${PLUGIN}`],
    misses: {},
  },
};

/** Each directory of `files` that an audit can be given, but for the top. */
function directoriesOf(files: Layout['files']): string[] {
  const above = (path: string): string[] => {
    const slash = path.lastIndexOf('/');
    return slash === -1 ? [] : [...above(path.slice(0, slash)), path.slice(0, slash)];
  };
  return [...new Set(Object.keys(files).flatMap(above))].filter((dir) => !dir.endsWith(MARKER));
}

/** What an audit of `dir` examined, and what it said, each with its place in the tree at `root`. */
async function saidOf(root: string, dir: string, options: Parameters<typeof documentOf>[2] = {}): Promise<{ readonly place: string; readonly what: string }[]> {
  const { data, findings } = await documentOf('named', safePath.join(root, dir), options);
  const placeOf = (path: string): string => toForwardSlash(safePath.relative(root, safePath.resolve(root, dir, path)));
  return [
    ...data.files.map(({ type, path }) => ({ place: placeOf(path), what: type })),
    // The top itself has no location: its link says that it is meant.
    ...findings.flatMap(({ code, location, link }) => (location === undefined && link === undefined ? [] : [{ place: placeOf(location ?? link ?? ''), what: code }])),
  ];
}

type Said = Awaited<ReturnType<typeof saidOf>>;

/** Each line of `said` once, in order. */
const linesOf = (said: Said): string[] => [...new Set(said.map(({ what, place }) => `${what} ${place}`))].toSorted((a, b) => a.localeCompare(b));

/** By directory: what an audit of the top of the tree at `root` says beneath it, which is in `fromTop`, and an audit of it does not. */
async function missesOf(root: string, fromTop: Said, dirs: readonly string[]): Promise<Record<string, string[]>> {
  const misses: Record<string, string[]> = {};
  await forEachInOrder(dirs, async (dir) => {
    const said = new Set(linesOf(await saidOf(root, dir)));
    const missed = linesOf(fromTop.filter(({ place }) => place === dir || place.startsWith(`${dir}/`))).filter((line) => !said.has(line));
    if (missed.length > 0) misses[dir] = missed;
  });
  return misses;
}

describe('a directory that is named examines, and says, all that its parent does beneath it, but for what is recorded', () => {
  for (const [name, { files, unsearchable, chained, top, misses }] of Object.entries(LAYOUTS)) {
    // Neither can be made where links need a right, or where nothing is refused: on Windows and for root.
    it.skipIf((unsearchable !== undefined && CANNOT_DENY_READS) || (chained !== undefined && !HOST.links))(name, async () => {
      const root = scratch.create();
      plantFiles(root, files);
      if (chained !== undefined) asLongChain('file')(safePath.join(root, chained), root);
      if (unsearchable !== undefined) {
        shut.push(safePath.join(root, unsearchable));
        chmodSync(safePath.join(root, unsearchable), 0o444);
      }
      const fromTop = await saidOf(root, '');
      // The links of a chain are the harm's, and no part of the layout.
      expect(linesOf(fromTop.filter(({ place }) => !place.startsWith('chain/')))).toEqual(top);
      expect(await missesOf(root, fromTop, directoriesOf(files))).toEqual(misses);
    });
  }
});

/** What is said of `files`, each line `what place`, of the directory `d` and of the one above it. */
async function fromBoth(files: Layout['files'], refuse: (root: string) => void = () => {}): Promise<Record<'named' | 'met', string[]>> {
  const root = scratch.create();
  plantFiles(root, files);
  refuse(root);
  const from = async (dir: string): Promise<string[]> => (await saidOf(root, dir)).map(({ what, place }) => `${what} ${place}`);
  return { named: await from('d'), met: await from('') };
}

describe('a directory is each thing it has a manifest for, whether it is named or met', () => {
  it('is a plugin and a marketplace, however little is right with either', async () => {
    const { named, met } = await fromBoth({ [`d/${PLUGIN}`]: BROKEN, [`d/${SHOP}`]: BROKEN });
    for (const said of [named, met]) {
      expect(said).toEqual(expect.arrayContaining(['claude-plugin d', 'marketplace d', `PLUGIN_INVALID_JSON d/${PLUGIN}`, `MARKETPLACE_INVALID_JSON d/${SHOP}`]));
      expect(said.filter((line) => line.startsWith('UNKNOWN_FORMAT'))).toEqual([]);
    }
  });

  it('is nothing the audit knows with a .claude-plugin that has neither', async () => {
    const { named, met } = await fromBoth({ [`d/${MARKER}/notes.md`]: 'x\n', 'd/skills/one/SKILL.md': SKILL });
    for (const said of [named, met]) expect(said).toEqual(expect.arrayContaining(['UNKNOWN_FORMAT d', 'agent-skill d/skills/one/SKILL.md']));
  });

  it('is so under --no-recursive too', async () => {
    const root = scratch.create();
    plantFiles(root, { [`d/${MARKER}/notes.md`]: 'x\n', 'd/skills/one/SKILL.md': SKILL });
    expect(await saidOf(root, 'd', { recursive: false })).toEqual([{ place: 'd', what: 'unknown' }, { place: 'd', what: 'UNKNOWN_FORMAT' }]);
  });

  it('speaks for no notes beside a skill when it is nothing the audit knows', async () => {
    const { named, met } = await fromBoth({ [`d/${MARKER}/notes.md`]: 'x\n', 'd/SKILL.md': SKILL, 'd/CLAUDE.md': '# Notes\n' });
    for (const said of [named, met]) expect(said.filter((line) => line === 'PACKAGED_AGENT_INSTRUCTION_FILE d/CLAUDE.md')).toHaveLength(1);
  });

  it.skipIf(CANNOT_DENY_READS)('is walked when its marketplace.json may not be read, with a skill beside it or not', async () => {
    for (const beside of [{}, { 'd/SKILL.md': SKILL }]) {
      const { named, met } = await fromBoth({ ...beside, [`d/${PLUGIN}`]: MANIFEST, [`d/${SHOP}`]: marketplaceOf(), [`d/nested/${PLUGIN}`]: BROKEN }, (root) => {
        chmodSync(safePath.join(root, 'd', SHOP), 0o000);
      });
      // Each as often as it is said: that the file is refused is one thing, and nothing is refused of the directory.
      const said = ['claude-plugin d', 'claude-plugin d/nested', 'marketplace d', `PLUGIN_INVALID_JSON d/nested/${PLUGIN}`, `SCAN_PATH_UNREADABLE d/${SHOP}`, ...('d/SKILL.md' in beside ? ['agent-skill d/SKILL.md'] : [])];
      for (const lines of [named, met]) expect(lines.toSorted((a, b) => a.localeCompare(b))).toEqual(said.toSorted((a, b) => a.localeCompare(b)));
    }
  });

  it.skipIf(CANNOT_DENY_READS)('is a plugin still when a part of it may not be read', async () => {
    const { named, met } = await fromBoth({ [`d/${PLUGIN}`]: MANIFEST, 'd/.mcp.json': BROKEN, 'd/bin/run.py': 'x = 1\n' }, (root) => {
      shut.push(safePath.join(root, 'd/bin'));
      chmodSync(safePath.join(root, 'd/bin'), 0o000);
    });
    for (const said of [named, met]) {
      expect(said).toEqual(expect.arrayContaining(['SCAN_PATH_UNREADABLE d', 'PLUGIN_INVALID_JSON d/.mcp.json']));
      expect(said.filter((line) => line.startsWith('UNKNOWN_FORMAT'))).toEqual([]);
    }
  });
});
