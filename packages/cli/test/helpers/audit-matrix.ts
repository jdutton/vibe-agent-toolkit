/**
 * Folder shapes crossed with planted faults, for `vat audit`: what each shape is, how a fault is planted in it, and what
 * a run over one says that it should not. The suites that run them are `audit-matrix-*.integration.test.ts`.
 *
 * Every path here is relative to the tree's root and has forward slashes. A path is compared by where it is, not by how
 * it is spelled: {@link placeOf} takes out the links the shape has, so a finding under either spelling counts as one.
 */
import { appendFileSync, chmodSync, lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

import { exitCodeForReport, type Report } from '@vibe-agent-toolkit/schema';
import { forEachInOrder, fsFaultOf, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, plantFiles } from '@vibe-agent-toolkit/utils/testing';
import { vi } from 'vitest';
import { parseAllDocuments } from 'yaml';

import { auditCommand, type AuditCommandOptions, buildAuditReport, resetAuditCaches } from '../../src/commands/audit.js';
import { publishedReport } from '../../src/utils/document-writer.js';
import { silentLogger } from '../test-doubles.js';
import { commitTestFixture } from '../test-helpers.js';

import { captureCommand } from './stdout-capture.js';

const PLUGIN_JSON = '.claude-plugin/plugin.json';
const MARKETPLACE_JSON = '.claude-plugin/marketplace.json';
const HOOKS_JSON = 'hooks/hooks.json';
const MCP_JSON = '.mcp.json';
const SKILL_MD = 'SKILL.md';
const NOTES_MD = 'notes.md';
const CONFIG = 'vibe-agent-toolkit.config.yaml';
const REGISTRY = 'installed_plugins.json';

const EMPTY_REGISTRY = '{"version":2,"plugins":{}}';

/** One folder shape: its files, the links in it, the places an audit of it may start from, and where its parts are. */
interface Shape {
  readonly files: Readonly<Record<string, string>>;
  /** Link path to the path it leads to. */
  readonly links?: Readonly<Record<string, string>>;
  /** What an audit is given, outermost first. A file or a directory. */
  readonly from: Readonly<Record<string, string>>;
  readonly plugin?: string;
  readonly skill?: string;
  readonly marketplace?: string;
  readonly config?: string;
  readonly registry?: string;
  /** The options every audit of it is given. */
  readonly options?: AuditCommandOptions;
  /** The directory that is a git repository, everything in it committed. */
  readonly repository?: string;
  /** The faults that it is run with: one for each reader that its way in leads to. */
  readonly faults: RegExp;
  /** Each thing there is to examine, as its type and its place. */
  readonly subjects: readonly string[];
}

export const marketplaceOf = (...sources: string[]): string =>
  JSON.stringify({
    name: 'shop',
    description: 'A shop.',
    owner: { name: 'Me' },
    plugins: sources.map((source, at) => ({ name: `plug${String(at || '')}`, source, description: 'A plugin.' })),
  });

const manifestOf = (name: string): string =>
  JSON.stringify({ name, version: '1.0.0', description: 'A plugin.', author: { name: 'Me' }, license: 'MIT' });

const skillText = (name: string): string =>
  `---\nname: ${name}\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# ${name}\n\nRead [the notes](${NOTES_MD}) first.\n`;

function skillFiles(dir: string, name: string): Record<string, string> {
  return { [safePath.join(dir, SKILL_MD)]: skillText(name), [safePath.join(dir, NOTES_MD)]: '# Notes\n' };
}

/** The files of a plugin at `dir`, but for its skills. */
function pluginFiles(dir: string): Record<string, string> {
  return {
    [safePath.join(dir, PLUGIN_JSON)]: manifestOf('plug'),
    [safePath.join(dir, HOOKS_JSON)]: '{"hooks":{}}',
    [safePath.join(dir, MCP_JSON)]: '{"mcpServers":{}}',
  };
}

const NAMED = 'named';
const ABOVE = 'from above';
const PLUGIN_NAMED = 'its plugin named';
const BY_USER = 'with --user';
const BY_URL = 'by git URL';
const TOP = 't';
const HELD = 't/plugins/plug';
const HELD_SKILL = `${HELD}/skills/one`;
const ONE = 't/skills/one';

const plugin = (dir: string): string => `claude-plugin ${dir}`;
const skill = (dir: string): string => `agent-skill ${dir}/${SKILL_MD}`;
const marketplace = (dir: string): string => `marketplace ${dir}`;
const twoWays = { [ABOVE]: '', [NAMED]: TOP };
const threeWays = { ...twoWays, [PLUGIN_NAMED]: HELD };
const soundPlugin = { ...pluginFiles(TOP), ...skillFiles(ONE, 'one') };
const heldPlugin = { ...pluginFiles(HELD), ...skillFiles(HELD_SKILL, 'one') };
const shopFile = { [`t/${MARKETPLACE_JSON}`]: marketplaceOf('./plugins/plug') };

const holdsPlugin = {
  files: { ...shopFile, ...heldPlugin },
  from: threeWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL,
  subjects: [marketplace(TOP), plugin(HELD), skill(HELD_SKILL)],
};

const INSTALLED = 'claude/plugins';
const SHOP = `${INSTALLED}/marketplaces/shop`;
const installedPlugin = `${SHOP}/plugins/plug`;

/** Each file that is read, and each way in which reading it goes wrong that has code of its own. `.mcp.json` is read as `hooks.json` is. */
const EACH_READER = /^(?!\.mcp\.json (?!is not JSON)|hooks\.json (?:is a dir|is UTF)|notes\.md is a dir)/;
/** One fault for each thing that a plugin is made of, for a shape whose plugin is found in a way of its own. */
const PLUGIN_AND_SKILL = /^(?:plugin\.json is not JSON|SKILL\.md has a list|the (?:skill|plugin) directory may not)/;
/** {@link PLUGIN_AND_SKILL}, for one that is found through a link: too long a chain is met there in a way of its own. */
const THROUGH_A_LINK = /^(?:plugin\.json is (?:not JSON|at the end)|SKILL\.md (?:has a list|is at the end)|the (?:skill|plugin) directory may not|the \.claude-plugin directory is at the end)/;

/** One for each way in which an audit comes to a plugin, a skill, a marketplace or a registry. */
export const SHAPES = {
  'a plugin': { files: soundPlugin, faults: EACH_READER, from: twoWays, plugin: TOP, skill: ONE, subjects: [plugin(TOP), skill(ONE)] },
  'a marketplace that holds a plugin': { ...holdsPlugin, faults: /^(?:marketplace\.json|the (?:hooks|\.claude-plugin) directory may|CLAUDE)|^(?:plugin\.json is not JSON|SKILL\.md has a list|the (?:skill|plugin) directory may not)/ },
  'a marketplace that holds a plugin, with --compat': {
    ...holdsPlugin, options: { compat: true }, faults: /^(?:plugin\.json (?:is not JSON|may not)|hooks\.json is not JSON|SKILL\.md (?:has a list|may not)|the skill directory may not)/,
  },
  'a marketplace that holds a plugin, in a git repository': { ...holdsPlugin, from: twoWays, repository: '', faults: /^the skill directory is at the end/ },
  'a marketplace that holds a plugin, cloned': {
    // What is cloned is audited as any tree is, and each audit of it costs a clone: one fault says that it is.
    ...holdsPlugin, from: { [BY_URL]: TOP }, repository: TOP, faults: /^SKILL\.md has a list/,
  },
  'a directory Claude installs into': {
    files: {
      [`${INSTALLED}/${REGISTRY}`]: EMPTY_REGISTRY, [`${SHOP}/${MARKETPLACE_JSON}`]: marketplaceOf('./plugins/plug'),
      ...pluginFiles(installedPlugin), ...skillFiles(`${installedPlugin}/skills/one`, 'one'), ...skillFiles('claude/skills/loose', 'loose'),
    },
    faults: /^(?:the registry (?:is not JSON|may not)|marketplace\.json is not JSON|plugin\.json is not JSON|SKILL\.md has a list|the (?:skill|plugin) directory may not)/,
    from: { [BY_USER]: 'claude', 'its marketplace named': SHOP },
    registry: INSTALLED, marketplace: SHOP, plugin: installedPlugin, skill: `${installedPlugin}/skills/one`,
    subjects: [`registry ${INSTALLED}/${REGISTRY}`, marketplace(SHOP), plugin(installedPlugin), skill(`${installedPlugin}/skills/one`), skill('claude/skills/loose')],
  },
  'a marketplace that is the plugin and a skill': {
    files: { ...soundPlugin, ...skillFiles(TOP, 'plug'), [`t/${MARKETPLACE_JSON}`]: marketplaceOf('./') },
    faults: /^(?:marketplace\.json (?:is not JSON|may not)|plugin\.json is not JSON|SKILL\.md has a list|the \.claude-plugin directory may not)/,
    from: twoWays, marketplace: TOP, plugin: TOP, skill: TOP, subjects: [marketplace(TOP), plugin(TOP), skill(TOP), skill(ONE)],
  },
  'a plugin beside a marketplace of another': {
    files: { ...shopFile, ...heldPlugin, [`t/${PLUGIN_JSON}`]: manifestOf('outer') }, faults: /^(?:marketplace\.json is not JSON|plugin\.json is not JSON)/,
    from: threeWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL,
    subjects: [marketplace(TOP), plugin(TOP), plugin(HELD), skill(HELD_SKILL)],
  },
  'a marketplace whose plugin has no manifest': {
    files: { ...shopFile, ...Object.fromEntries(Object.entries(heldPlugin).filter(([path]) => !path.endsWith(PLUGIN_JSON))) }, faults: /^(?:hooks\.json is not JSON|SKILL\.md has a list)/,
    from: threeWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL, subjects: [marketplace(TOP), skill(HELD_SKILL)],
  },
  'a plugin with a plugin in it, and a grouped skill': {
    files: { ...soundPlugin, ...pluginFiles('t/sub'), ...skillFiles('t/sub/skills/group/two', 'two') }, faults: PLUGIN_AND_SKILL,
    from: { ...twoWays, [PLUGIN_NAMED]: 't/sub' }, plugin: 't/sub', skill: 't/sub/skills/group/two',
    subjects: [plugin(TOP), skill(ONE), plugin('t/sub'), skill('t/sub/skills/group/two')],
  },
  'a plugin with a linked skill': {
    files: { ...pluginFiles(TOP), ...skillFiles('ext/one', 'one') }, links: { [ONE]: 'ext/one' }, faults: THROUGH_A_LINK,
    from: twoWays, plugin: TOP, skill: 'ext/one', subjects: [plugin(TOP), skill('ext/one')],
  },
  'a marketplace with a linked plugin': {
    files: { ...shopFile, ...pluginFiles('t/ext/plug'), ...skillFiles('t/ext/plug/skills/one', 'one') }, links: { [HELD]: 't/ext/plug' }, faults: THROUGH_A_LINK,
    from: threeWays, marketplace: TOP, plugin: 't/ext/plug', skill: 't/ext/plug/skills/one',
    subjects: [marketplace(TOP), plugin('t/ext/plug'), skill('t/ext/plug/skills/one')],
  },
  'a plugin with a skill linked from outside the tree': {
    files: { ...pluginFiles('w/t'), ...skillFiles('ext/one', 'one') }, links: { 'w/t/skills/one': 'ext/one' }, faults: /^SKILL\.md has a list|^the skill directory may not/,
    from: { [ABOVE]: 'w', [NAMED]: 'w/t' }, plugin: 'w/t', skill: 'ext/one', subjects: [plugin('w/t'), skill('ext/one')],
  },
  'a marketplace beside a plugin it does not name': {
    files: { [`t/${MARKETPLACE_JSON}`]: marketplaceOf(), ...heldPlugin }, faults: /^plugin\.json is not JSON/,
    from: twoWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL, subjects: [marketplace(TOP), plugin(HELD), skill(HELD_SKILL)],
  },
  'a marketplace two plugins of which link back': {
    files: { ...heldPlugin, [`t/${MARKETPLACE_JSON}`]: marketplaceOf('./plugins/plug', './plugins/back', './plugins/again') },
    // Whether a link back is followed for ever does not depend on the fault: a few of each kind say it.
    links: { 't/plugins/back': TOP, 't/plugins/again': TOP }, faults: /^(?:marketplace\.json (?:is not JSON|may not)|SKILL\.md has a list)/,
    from: threeWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL, subjects: [marketplace(TOP), plugin(HELD), skill(HELD_SKILL)],
  },
  'a skill a config declares': {
    files: { ...skillFiles(ONE, 'one'), ...skillFiles('t/skills/two', 'two'), [`t/${CONFIG}`]: 'skills:\n  include:\n    - "skills/*/SKILL.md"\n' },
    faults: /^(?:the config (?:is not YAML|may not)|SKILL\.md (?:has a list|links to|may not)|notes\.md|the skill directory may not)/,
    from: { ...twoWays, 'its SKILL.md named': `${ONE}/${SKILL_MD}` }, config: TOP, skill: ONE, subjects: [skill(ONE), skill('t/skills/two')],
  },
  'a skill no config declares': {
    files: skillFiles(ONE, 'one'), faults: /^(?:SKILL\.md (?:has a list|links to|may not)|notes\.md (?:may not|is too)|the skill directory may not)/,
    from: { ...twoWays, 'its SKILL.md named': `${ONE}/${SKILL_MD}` }, skill: ONE, subjects: [skill(ONE)],
  },
  'a registry file': {
    files: { [`t/${REGISTRY}`]: EMPTY_REGISTRY }, faults: /^the registry (?:is not JSON|may not|is at the end)/,
    from: { [ABOVE]: '', [NAMED]: `t/${REGISTRY}` }, registry: TOP, subjects: [`registry t/${REGISTRY}`],
  },
} as const satisfies Record<string, Shape>;

export type ShapeName = keyof typeof SHAPES;
const shapeOf = (name: ShapeName): Shape => SHAPES[name];

const isBeneath = (dir: string, path: string): boolean => dir === '' || path === dir || toForwardSlash(path).startsWith(`${dir}/`);

/** `path` with each link of the shape taken out. */
function placeOf(shape: Shape, path: string): string {
  const link = Object.entries(shape.links ?? {}).find(([from]) => isBeneath(from, path));
  return link === undefined ? path : placeOf(shape, `${link[1]}${path.slice(link[0].length)}`);
}

/** The ways to spell the place `path`, through at most one link. */
function spellingsOf(shape: Shape, path: string): string[] {
  const linked = Object.entries(shape.links ?? {}).filter(([, to]) => isBeneath(to, path)).map(([from, to]) => `${from}${path.slice(to.length)}`);
  return [path, ...linked];
}

/** Do harm to the file or directory at `absolute`, in the tree at `root`. */
type Harm = (absolute: string, root: string) => void;

const LINKS = symlinkCapability();
/** What a host may be unable to make: a link, where links need a right, or a file nobody may read, on Windows and for root. */
type Need = 'links' | 'denial';
export const HOST: Readonly<Record<Need, boolean>> = { links: LINKS !== null, denial: !CANNOT_DENY_READS };

export function linkTo(target: string, path: string, type: 'file' | 'dir'): void {
  if (LINKS === null) throw new Error('this host makes no links');
  createSymlink(LINKS, target, path, type);
}

const asText = (text: string): Harm => (path) => {
  writeFileSync(path, text);
};
const asDirectory: Harm = (path) => {
  rmSync(path);
  mkdirSyncReal(path);
};
const asUtf16: Harm = (path) => {
  writeFileSync(path, Buffer.from(`${String.fromCodePoint(0xfeff)}{"name":"plug"}`, 'utf16le'));
};
const withBrokenLink: Harm = (path) => {
  appendFileSync(path, '\n[Gone](gone.md)\n');
};
const asDenied: Harm = (path) => {
  chmodSync(path, 0o000);
};
/** More than any kernel follows in one path. */
const TOO_MANY_LINKS = 70;
/** Put the original at the end of a chain of links that VAT refuses to follow to its end, and that is no cycle. */
export const asLongChain = (type: 'file' | 'dir'): Harm => (path, root) => {
  const chain = safePath.join(root, 'chain');
  mkdirSyncReal(chain);
  let next = safePath.join(chain, 'end');
  renameSync(path, next);
  for (let hop = 0; hop < TOO_MANY_LINKS; hop++) {
    const link = safePath.join(chain, `hop${String(hop)}`);
    linkTo(next, link, type);
    next = link;
  }
  linkTo(next, path, type);
};

const DENIED = 'may not be read';
const LONG_CHAIN = 'is at the end of too many links';
const DEEP = `---\nname: one\ndescription: Turns a list into a table.\nnested: ${'['.repeat(1001)}${']'.repeat(1001)}\n---\n# Deep\n`;

/** A harm, and the code and severity an audit says it with: where they differ, first those of a skill no config declares, then of one a config does. */
type Way = readonly [Harm, ...says: [string] | [undeclared: string, declared: string]];

const REFUSED = 'SCAN_PATH_UNREADABLE warning';
const TOO_DEEP = 'RESOURCE_PARSE_LIMIT_EXCEEDED error';
const NO_FRONTMATTER = 'SKILL_MISSING_FRONTMATTER error';
const anyFile: Record<string, Way> = { [DENIED]: [asDenied, REFUSED], 'is a directory': [asDirectory, REFUSED], [LONG_CHAIN]: [asLongChain('file'), REFUSED] };
const jsonFile = (code: string): Record<string, Way> => ({ 'is not JSON': [asText('{'), code], 'is UTF-16': [asUtf16, code], ...anyFile });
const directory: Record<string, Way> = { [DENIED]: [asDenied, REFUSED], [LONG_CHAIN]: [asLongChain('dir'), REFUSED] };

const beneath = (dir: string | undefined, file: string): string | undefined => (dir === undefined ? undefined : safePath.join(dir, file));

/** The one part no shape has: to be there is its fault. */
const STRAY = 'CLAUDE.md';

/** Where each part of a shape is, or `undefined` in a shape without it, and what it is a part of. */
const PARTS: Record<string, { readonly at: (shape: Shape) => string | undefined; readonly of: 'plugin' | 'skill' | 'marketplace' | 'registry' | 'config'; readonly ways: Record<string, Way> }> = {
  'plugin.json': { of: 'plugin', at: (shape) => beneath(shape.plugin, PLUGIN_JSON), ways: jsonFile('PLUGIN_INVALID_JSON error') },
  'hooks.json': { of: 'plugin', at: (shape) => beneath(shape.plugin, HOOKS_JSON), ways: jsonFile('PLUGIN_INVALID_JSON error') },
  '.mcp.json': { of: 'plugin', at: (shape) => beneath(shape.plugin, MCP_JSON), ways: jsonFile('PLUGIN_INVALID_JSON error') },
  'marketplace.json': { of: 'marketplace', at: (shape) => beneath(shape.marketplace, MARKETPLACE_JSON), ways: jsonFile('MARKETPLACE_INVALID_JSON error') },
  'the registry': { of: 'registry', at: (shape) => beneath(shape.registry, REGISTRY), ways: jsonFile('REGISTRY_INVALID_JSON error') },
  'the config': { of: 'config', at: (shape) => beneath(shape.config, CONFIG), ways: { 'is not YAML': [asText('skills: [\n'), REFUSED], ...anyFile } },
  'SKILL.md': {
    of: 'skill', at: (shape) => beneath(shape.skill, SKILL_MD),
    ways: {
      'has a list for frontmatter': [asText('---\n- a list\n---\n\n# One\n'), NO_FRONTMATTER], 'is UTF-16': [asUtf16, NO_FRONTMATTER], 'is too deep to parse': [asText(DEEP), TOO_DEEP],
      'links to nothing': [withBrokenLink, 'LINK_INTEGRITY_BROKEN error', 'LINK_MISSING_TARGET error'], ...anyFile,
    },
  },
  'notes.md': {
    of: 'skill', at: (shape) => beneath(shape.skill, NOTES_MD),
    ways: {
      'is too deep to parse': [asText(DEEP), TOO_DEEP], [DENIED]: [asDenied, 'LINK_INTEGRITY_BROKEN warning', 'LINK_TARGET_UNREADABLE error'],
      'is a directory': [asDirectory, 'LINK_INTEGRITY_BROKEN warning', 'LINK_TO_UNBUNDLED_DIRECTORY warning'], [LONG_CHAIN]: [asLongChain('file'), 'LINK_TARGET_UNREADABLE error'],
    },
  },
  [STRAY]: { of: 'plugin', at: (shape) => beneath(shape.plugin, 'CLAUDE.md'), ways: { 'is in the plugin': [asText('# Notes for work on it\n'), 'PACKAGED_AGENT_INSTRUCTION_FILE warning'] } },
  'the .claude-plugin directory': { of: 'plugin', at: (shape) => beneath(shape.plugin, '.claude-plugin'), ways: directory },
  'the hooks directory': { of: 'plugin', at: (shape) => beneath(shape.plugin, 'hooks'), ways: directory },
  'the skill directory': { of: 'skill', at: (shape) => (shape.skill === shape.plugin ? undefined : shape.skill), ways: directory },
  'the plugin directory': { of: 'plugin', at: (shape) => shape.plugin, ways: directory },
};

export const SOUND = 'sound';

interface PlantedFault {
  readonly path: string;
  readonly harm: Harm;
  /** The code and severity it is said with. */
  readonly says: string;
  /** The subject that has the part, as {@link Shape.subjects} names it, where it is one. */
  readonly of: string | undefined;
  readonly needs: readonly Need[];
}

const needsOf = (how: string): Need[] => [...(how === DENIED ? ['denial' as const] : []), ...(how === LONG_CHAIN ? ['links' as const] : [])];

function subjectOf(shape: Shape, of: string): string | undefined {
  if (of === 'plugin' && shape.plugin !== undefined) return plugin(shape.plugin);
  if (of === 'marketplace' && shape.marketplace !== undefined) return marketplace(shape.marketplace);
  return of === 'skill' && shape.skill !== undefined ? skill(shape.skill) : undefined;
}

function faultsOf(shape: Shape): Record<string, PlantedFault> {
  return Object.fromEntries(Object.entries(PARTS).flatMap(([part, { at, of, ways }]) => {
    const path = at(shape);
    if (path === undefined || (part !== STRAY && !Object.keys(shape.files).some((file) => isBeneath(path, file)))) return [];
    return Object.entries(ways).map(([how, [harm, undeclared, declared = undeclared]]) => [`${part} ${how}`, {
      path, harm, says: shape.config === undefined ? undeclared : declared, of: subjectOf(shape, of), needs: needsOf(how),
    }]);
  }));
}

/** Whether an audit that starts at `start` can meet the place `path`, and not as the very thing it was given. */
const isInView = (shape: Shape, start: string, path: string): boolean =>
  path !== placeOf(shape, start) && (spellingsOf(shape, path).some((spelling) => isBeneath(start, spelling)) || (shape.config !== undefined && path === beneath(shape.config, CONFIG)));

/** One tree of the matrix, and each place an audit of it starts from. */
interface Pair {
  readonly fault: string;
  readonly from: readonly string[];
  /** What a host must be able to make for it. */
  readonly needs: readonly Need[];
}

/** The faults there are for `name`, {@link SOUND} for none, each with the places an audit may start from and meet it. */
export function pairsOf(name: ShapeName): Pair[] {
  const shape = shapeOf(name);
  const starts = Object.entries(shape.from);
  const always: Need[] = shape.links === undefined ? [] : ['links'];
  const planted = Object.entries(faultsOf(shape)).filter(([fault]) => shape.faults.test(fault)).map(([fault, { path, needs }]) => ({
    fault, needs: [...new Set([...always, ...needs])], from: starts.filter(([, start]) => isInView(shape, start, path)).map(([from]) => from),
  }));
  return [{ fault: SOUND, needs: always, from: starts.map(([from]) => from) }, ...planted.filter(({ from }) => from.length > 0)];
}

interface Finding {
  /** Where it is, or `?` for the thing the audit was given. */
  readonly place: string;
  readonly code: string;
  readonly severity: string;
  readonly message: string;
}

/** What one run said, by place. */
interface Said {
  readonly status: string;
  /** The exit code of the run. */
  readonly exit: number;
  readonly examined: readonly string[];
  readonly findings: readonly Finding[];
}

export type AuditDocument = Pick<Report<unknown>, 'status' | 'findings'> & { readonly exit: number; readonly data: { readonly files: readonly { type: string; path: string }[] } };

/** `report`'s rows and findings, each by its place in the tree, given the directory its paths are relative to. */
function saidBy(shape: Shape, report: AuditDocument, base: string): Said {
  const place = (path: string): string => placeOf(shape, safePath.relative('/', safePath.resolve('/', base, path)));
  return {
    status: report.status,
    exit: report.exit,
    examined: report.data.files.filter(({ type }) => type !== 'unknown').map(({ type, path }) => `${type} ${place(path)}`),
    findings: report.findings.map(({ code, severity, message, location }) => ({ code, severity, message, place: location === undefined ? '?' : place(location) })),
  };
}

/** Lines of progress after which a run is taken not to end: the longest that does says seven. */
const ENDLESS = 25;
class RunDoesNotEnd extends Error {}

/** A logger that stops a run which goes on and on, by how much it says and never by the clock. */
function boundedLogger(): typeof silentLogger {
  let lines = 0;
  return { ...silentLogger, debug: () => {
    lines += 1;
    if (lines > ENDLESS) throw new RunDoesNotEnd();
  } };
}

/** The directory the paths of a report are relative to. */
const baseOf = (shape: Shape, start: string): string => (shape.files[start] === undefined ? start : safePath.join(start, '..'));

/** `report`, which has data, and the code its run ended on; one without is an audit that refused to start, and no fault here is such. */
function examining({ status, findings, data }: Report<AuditDocument['data']>, exit: number | undefined): AuditDocument {
  if (data === null || exit === undefined) throw new Error('the audit examined nothing');
  return { status, findings, data, exit };
}

/** The document that is published of an audit of `path`, by the verb itself where only the verb has the way in that `from` names. */
export async function documentOf(from: string, path: string, options: AuditCommandOptions): Promise<AuditDocument> {
  resetAuditCaches();
  if (from !== BY_USER && from !== BY_URL) {
    const { report } = await buildAuditReport(path, { ...options, validation: undefined }, 0, boundedLogger());
    const published = publishedReport('audit', report);
    return examining(published, exitCodeForReport(published));
  }
  if (from === BY_USER) vi.stubEnv('CLAUDE_CONFIG_DIR', path);
  const { stdout, exited } = await captureCommand(() => (from === BY_USER ? auditCommand(undefined, { ...options, user: true }) : auditCommand(pathToFileURL(path).href, options)));
  // Ending the process is a throw here, which the verb meets again and reports: its own document is the first.
  return examining(parseAllDocuments(stdout)[0]?.toJS() as Report<AuditDocument['data']>, exited);
}

/** What the audit of `dir` examined and said, each line a type or a code and the place it is of, as often as it is there. */
export async function saidOf(dir: string, options: AuditCommandOptions = {}, from = 'named'): Promise<{ readonly rows: string[]; readonly findings: string[] }> {
  const { data, findings } = await documentOf(from, dir, options);
  const sorted = (lines: readonly string[]): string[] => lines.toSorted((a, b) => a.localeCompare(b));
  return {
    rows: sorted(data.files.map(({ type, path }) => `${type} ${path}`)),
    findings: sorted(findings.map(({ code, location, link }) => `${code} ${location ?? link ?? '?'}`)),
  };
}

/** Why an audit said nothing. */
type Unanswered = 'does not end' | 'refuses to run';

/** What an audit of `start` said, or why it said nothing. */
async function auditFrom(shape: Shape, root: string, [from, start]: readonly [string, string], options: AuditCommandOptions): Promise<Said | Unanswered> {
  try {
    return saidBy(shape, await documentOf(from, safePath.join(root, start), options), baseOf(shape, start));
  } catch (error) {
    if (error instanceof RunDoesNotEnd) return 'does not end';
    // The command turns it into exit code 2, with nothing said of the rest of the tree.
    if (fsFaultOf(error) !== undefined) return 'refuses to run';
    throw error;
  }
}

/** Write a shape's files and links under `root`. */
function plantShape(shape: Shape, root: string): void {
  plantFiles(root, shape.files);
  for (const [from, to] of Object.entries(shape.links ?? {})) {
    mkdirSyncReal(safePath.join(root, from, '..'), { recursive: true });
    linkTo(safePath.join(root, to), safePath.join(root, from), 'dir');
  }
}

/** How often each of `items` is there. */
function countsOf(items: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
}

const repeatedIn = (examined: ReadonlyMap<string, number>): string[] => [...examined].filter(([, times]) => times > 1).map(([subject]) => `examines more than once ${subject}`);

/** Errors end a run on 1, and nothing less does. */
function wrongExit({ exit, findings }: Said): string[] {
  const expected = findings.some(({ severity }) => severity === 'error') ? 1 : 0;
  return exit === expected ? [] : [`ends on ${String(exit)}`];
}

/** What is wrong with a run over a sound tree. */
function wrongWhenSound(shape: Shape, start: string, said: Said): string[] {
  const examined = countsOf(said.examined);
  const expected = shape.subjects.filter((subject) => {
    const place = subject.slice(subject.indexOf(' ') + 1);
    return spellingsOf(shape, place).some((spelling) => isBeneath(start, spelling));
  });
  return [
    ...expected.filter((subject) => !examined.has(subject)).map((subject) => `does not examine ${subject}`),
    ...[...examined.keys()].filter((subject) => !expected.includes(subject)).map((subject) => `examines what is not there ${subject}`),
    ...repeatedIn(examined),
    ...[...countsOf(said.findings.map(({ code, place }) => `${code} on ${place}`)).keys()].map((finding) => `false ${finding}`),
    ...wrongExit(said),
  ];
}

/** The patterns that take the place `path` out of an audit of `start`. */
const excluding = (shape: Shape, start: string, path: string): string[] =>
  spellingsOf(shape, path).filter((spelling) => isBeneath(baseOf(shape, start), spelling)).map((spelling) => safePath.relative(`/${baseOf(shape, start)}`, `/${spelling}`));

/** Codes that say a path could not be read, some of them where it was read from: their message has the path. */
const NAMES_ITS_PATH = new Set(['SCAN_PATH_UNREADABLE', 'LINK_TARGET_UNREADABLE', 'LINK_TO_UNBUNDLED_DIRECTORY', 'COMPAT_NOT_CHECKED']);

/** Whether `finding` is about a fault at `path`: it is filed there, or it says that path could not be read. */
const isAbout = (path: string) => ({ place, code, severity, message }: Finding): boolean =>
  severity !== 'info' && (place === path || (NAMES_ITS_PATH.has(code) && ['/', ' '].some((before) => message.includes(`${before}${basename(path)}`)))
    || message.includes(`${basename(path)} could not be read`));

/** The file that says what `subject` is, or its directory where that is one no file says. */
function fileOf(subject: string): string {
  const [type, place = ''] = [subject.slice(0, subject.indexOf(' ')), subject.slice(subject.indexOf(' ') + 1)];
  if (type === 'claude-plugin') return safePath.join(place, PLUGIN_JSON);
  return type === 'marketplace' ? safePath.join(place, MARKETPLACE_JSON) : place;
}

/** What a run examined other than the same run over the sound tree does, but for what the fault at `path` is in the way of. */
function wronglyExamined(said: Said, sound: Said, path: string): string[] {
  const examined = countsOf(said.examined);
  return [
    ...sound.examined.filter((subject) => !examined.has(subject) && !isBeneath(path, fileOf(subject))).map((subject) => `does not examine ${subject}`),
    ...repeatedIn(examined),
  ];
}

/** The code of a run that examined nothing: it is said of no place. */
const NOTHING_EXAMINED = 'RESOURCE_CHECK_BROKEN';

/** What is wrong with a run over a tree with `fault` in it, where the same run over the sound tree says `sound`. */
function wrongWhenFaulty(said: Said, { path, says, of }: PlantedFault, sound: Said, shape: Shape): string[] {
  const about = said.findings.filter(isAbout(path));
  const codes = about.map(({ code, severity }) => `${code} ${severity}`).toSorted((a, b) => a.localeCompare(b));
  const isEmpty = said.examined.length === 0 && said.findings.some(({ code }) => code === NOTHING_EXAMINED);
  // What the sound tree's run does not examine is recorded there, once, and it says nothing of a fault in it.
  const isMissed = of !== undefined && shape.subjects.includes(of) && !sound.examined.includes(of);
  const others = said.findings.filter((finding) => finding.severity !== 'info' && !about.includes(finding) && !(isEmpty && finding.code === NOTHING_EXAMINED));
  return [
    ...(isEmpty ? ['examines nothing'] : []),
    ...(codes.length === 0 && !isEmpty && !isMissed ? [`says nothing of it${said.status === 'ok' ? ', and is ok' : ''}`] : []),
    ...(codes.length > 0 && said.status === 'ok' ? ['says it, and is ok'] : []),
    ...(codes.length > 1 ? [`says it more than once: ${codes.join(', ')}`] : []),
    ...(codes.length === 1 && codes[0] !== says ? [`says it as ${String(codes[0])}`] : []),
    ...new Set(others.map(({ code, place }) => `false ${code} on ${place}`)),
    ...wronglyExamined(said, sound, path),
    ...wrongExit(said),
  ];
}

/** What is wrong with a run that leaves out the fault at `path`: one that says nothing for it never ended is no pass. */
function wrongWhenExcluded(without: Said | Unanswered, path: string): string[] {
  if (typeof without === 'string') return [`${without} when it is excluded`];
  return without.findings.some(isAbout(path)) ? ['says it though it is excluded'] : [];
}

/** {@link wrongWhenFaulty}, and whether the fault is still said once it is excluded. */
async function wrongWhenPlanted(shape: Shape, root: string, at: readonly [string, string], planted: PlantedFault, said: Said, sound: Said): Promise<string[]> {
  const [from, start] = at;
  const { path } = planted;
  const exclude = excluding(shape, from === BY_USER ? safePath.join(start, 'plugins') : start, path);
  const without = exclude.length === 0 ? said : await auditFrom(shape, root, at, { ...shape.options, exclude });
  return [...wrongWhenFaulty(said, planted, sound, shape), ...(exclude.length === 0 ? [] : wrongWhenExcluded(without, path))];
}

type Runs = ReadonlyMap<string, Said | Unanswered>;

/** The audits of the tree at `root`, from each place a fault in it leaves to start from. */
async function runsOver(shape: Shape, planted: PlantedFault | undefined, root: string): Promise<Runs> {
  const runs = new Map<string, Said | Unanswered>();
  // What may not be entered cannot be audited from within.
  const starts = Object.entries(shape.from).filter(([, start]) => planted === undefined || (isInView(shape, start, planted.path) && !isBeneath(planted.path, placeOf(shape, start))));
  await forEachInOrder(starts, async (at) => {
    runs.set(at[0], await auditFrom(shape, root, at, shape.options ?? {}));
  });
  return runs;
}

/** What is wrong with each of `runs`, over a shape with `planted` in it or over a sound one, each after where it is from. */
async function wrongsIn(shape: Shape, planted: PlantedFault | undefined, root: string, runs: Runs, soundRuns: Runs): Promise<string[]> {
  const wrongs: string[] = [];
  await forEachInOrder([...runs], async ([from, said]) => {
    const start = shape.from[from] ?? '';
    const sound = soundRuns.get(from);
    if (typeof said === 'string') {
      wrongs.push(`${from}: ${said}`);
      return;
    }
    if (typeof sound !== 'object') throw new Error(`the sound tree is not audited ${from}`);
    const wrong = planted === undefined ? wrongWhenSound(shape, start, said) : await wrongWhenPlanted(shape, root, [from, start], planted, said, sound);
    wrongs.push(...wrong.map((what) => `${from}: ${what}`));
  });
  return wrongs;
}

/** `use`, with a shape planted under `scratch`, and with `fault` in it where one is given. */
async function withTree<T>(shape: Shape, planted: PlantedFault | undefined, scratch: string, use: (root: string) => Promise<T>): Promise<T> {
  const root = safePath.join(scratch, 'tree');
  plantShape(shape, root);
  const absolute = safePath.join(root, planted?.path ?? '');
  planted?.harm(absolute, scratch);
  if (shape.repository !== undefined) commitTestFixture(safePath.join(root, shape.repository));
  try {
    return await use(root);
  } finally {
    // Shut, it could not be removed.
    if (!lstatSync(absolute).isSymbolicLink()) chmodSync(absolute, 0o755);
  }
}

const soundRuns = new Map<ShapeName, Runs>();

/** What is wrong with the audits of a shape with `fault` in it, planted in a directory that `create` makes. */
export async function auditShape(name: ShapeName, fault: string, create: () => string): Promise<string[]> {
  const shape = shapeOf(name);
  const planted = faultsOf(shape)[fault];
  if (planted === undefined && fault !== SOUND) throw new Error(`no such fault: ${fault}`);
  const sound = soundRuns.get(name) ?? await withTree(shape, undefined, create(), (root) => runsOver(shape, undefined, root));
  soundRuns.set(name, sound);
  if (planted === undefined) return wrongsIn(shape, undefined, '', sound, sound);
  return withTree(shape, planted, create(), async (root) => wrongsIn(shape, planted, root, await runsOver(shape, planted, root), sound));
}
