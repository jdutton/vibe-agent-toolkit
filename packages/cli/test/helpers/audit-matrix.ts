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

import type { Report } from '@vibe-agent-toolkit/schema';
import { forEachInOrder, fsFaultOf, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, plantFiles } from '@vibe-agent-toolkit/utils/testing';
import { vi } from 'vitest';
import { parseAllDocuments } from 'yaml';

import { auditCommand, type AuditCommandOptions, buildAuditReport, resetAuditCaches } from '../../src/commands/audit.js';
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
  /** Only the faults that match, where the rest say what another shape says already. */
  readonly only?: RegExp;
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

/** Naming the marketplace does not end, whatever the fault, and that is what costs. */
const LINKS_BACK = /marketplace\.json|is not JSON|a list for frontmatter/;

export const SHAPES = {
  'a plugin': { files: soundPlugin, from: twoWays, plugin: TOP, skill: ONE, subjects: [plugin(TOP), skill(ONE)] },
  'a marketplace that holds a plugin': holdsPlugin,
  'a marketplace that holds a plugin, with --compat': { ...holdsPlugin, options: { compat: true } },
  'a marketplace that holds a plugin, in a git repository': { ...holdsPlugin, from: twoWays, repository: '', only: /too many links/ },
  'a marketplace that holds a plugin, cloned': {
    ...holdsPlugin, from: { [BY_URL]: TOP, [NAMED]: TOP }, repository: TOP, only: /is not JSON|a list for frontmatter|links to nothing/,
  },
  'a directory Claude installs into': {
    files: {
      [`${INSTALLED}/${REGISTRY}`]: EMPTY_REGISTRY, [`${SHOP}/${MARKETPLACE_JSON}`]: marketplaceOf('./plugins/plug'),
      ...pluginFiles(installedPlugin), ...skillFiles(`${installedPlugin}/skills/one`, 'one'), ...skillFiles('claude/skills/loose', 'loose'),
    },
    from: { [BY_USER]: 'claude', 'its marketplace named': SHOP },
    registry: INSTALLED, marketplace: SHOP, plugin: installedPlugin, skill: `${installedPlugin}/skills/one`,
    subjects: [`registry ${INSTALLED}/${REGISTRY}`, marketplace(SHOP), plugin(installedPlugin), skill(`${installedPlugin}/skills/one`), skill('claude/skills/loose')],
  },
  'a marketplace that is the plugin': {
    files: { ...soundPlugin, [`t/${MARKETPLACE_JSON}`]: marketplaceOf('./') },
    from: twoWays, marketplace: TOP, plugin: TOP, skill: ONE, subjects: [marketplace(TOP), plugin(TOP), skill(ONE)],
  },
  'a plugin that is a skill': {
    files: { ...soundPlugin, ...skillFiles(TOP, 'plug') },
    from: twoWays, plugin: TOP, skill: TOP, subjects: [plugin(TOP), skill(TOP), skill(ONE)],
  },
  'a marketplace that is the plugin and a skill': {
    files: { ...soundPlugin, ...skillFiles(TOP, 'plug'), [`t/${MARKETPLACE_JSON}`]: marketplaceOf('./') },
    from: twoWays, marketplace: TOP, plugin: TOP, skill: TOP, subjects: [marketplace(TOP), plugin(TOP), skill(TOP), skill(ONE)],
  },
  'a plugin beside a marketplace of another': {
    files: { ...shopFile, ...heldPlugin, [`t/${PLUGIN_JSON}`]: manifestOf('outer') },
    from: threeWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL,
    subjects: [marketplace(TOP), plugin(TOP), plugin(HELD), skill(HELD_SKILL)],
  },
  'a marketplace whose plugin has no manifest': {
    files: { ...shopFile, ...Object.fromEntries(Object.entries(heldPlugin).filter(([path]) => !path.endsWith(PLUGIN_JSON))) },
    from: threeWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL, subjects: [marketplace(TOP), skill(HELD_SKILL)],
  },
  'a plugin with a grouped skill': {
    files: { ...pluginFiles(TOP), ...skillFiles('t/skills/group/one', 'one') },
    from: twoWays, plugin: TOP, skill: 't/skills/group/one', subjects: [plugin(TOP), skill('t/skills/group/one')],
  },
  'a plugin with a plugin in it': {
    files: { ...soundPlugin, ...pluginFiles('t/sub'), ...skillFiles('t/sub/skills/two', 'two') },
    from: { ...twoWays, [PLUGIN_NAMED]: 't/sub' }, plugin: 't/sub', skill: 't/sub/skills/two',
    subjects: [plugin(TOP), skill(ONE), plugin('t/sub'), skill('t/sub/skills/two')],
  },
  'a plugin with a linked skill': {
    files: { ...pluginFiles(TOP), ...skillFiles('ext/one', 'one') }, links: { [ONE]: 'ext/one' },
    from: twoWays, plugin: TOP, skill: 'ext/one', subjects: [plugin(TOP), skill('ext/one')],
  },
  'a marketplace with a linked plugin': {
    files: { ...shopFile, ...pluginFiles('t/ext/plug'), ...skillFiles('t/ext/plug/skills/one', 'one') }, links: { [HELD]: 't/ext/plug' },
    from: threeWays, marketplace: TOP, plugin: 't/ext/plug', skill: 't/ext/plug/skills/one',
    subjects: [marketplace(TOP), plugin('t/ext/plug'), skill('t/ext/plug/skills/one')],
  },
  'a plugin with a skill linked from outside the tree': {
    files: { ...pluginFiles('w/t'), ...skillFiles('ext/one', 'one') }, links: { 'w/t/skills/one': 'ext/one' },
    from: { [ABOVE]: 'w', [NAMED]: 'w/t' }, plugin: 'w/t', skill: 'ext/one', subjects: [plugin('w/t'), skill('ext/one')],
  },
  'a marketplace beside a plugin it does not name': {
    files: { [`t/${MARKETPLACE_JSON}`]: marketplaceOf(), ...heldPlugin },
    from: twoWays, marketplace: TOP, plugin: HELD, skill: HELD_SKILL, subjects: [marketplace(TOP), plugin(HELD), skill(HELD_SKILL)],
  },
  'a marketplace one plugin of which links back': {
    files: { ...heldPlugin, [`t/${MARKETPLACE_JSON}`]: marketplaceOf('./plugins/plug', './plugins/back') }, links: { 't/plugins/back': TOP },
    from: threeWays, only: LINKS_BACK, marketplace: TOP, plugin: HELD, skill: HELD_SKILL, subjects: [marketplace(TOP), plugin(HELD), skill(HELD_SKILL)],
  },
  'a marketplace two plugins of which link back': {
    files: { ...heldPlugin, [`t/${MARKETPLACE_JSON}`]: marketplaceOf('./plugins/plug', './plugins/back', './plugins/again') },
    links: { 't/plugins/back': TOP, 't/plugins/again': TOP },
    from: threeWays, only: LINKS_BACK, marketplace: TOP, plugin: HELD, skill: HELD_SKILL, subjects: [marketplace(TOP), plugin(HELD), skill(HELD_SKILL)],
  },
  'a skill a config declares': {
    files: { ...skillFiles(ONE, 'one'), ...skillFiles('t/skills/two', 'two'), [`t/${CONFIG}`]: 'skills:\n  include:\n    - "skills/*/SKILL.md"\n' },
    from: { ...twoWays, 'its SKILL.md named': `${ONE}/${SKILL_MD}` }, config: TOP, skill: ONE, subjects: [skill(ONE), skill('t/skills/two')],
  },
  'a skill no config declares': {
    files: skillFiles(ONE, 'one'), from: { ...twoWays, 'its SKILL.md named': `${ONE}/${SKILL_MD}` }, skill: ONE, subjects: [skill(ONE)],
  },
  'a registry file': {
    files: { [`t/${REGISTRY}`]: EMPTY_REGISTRY },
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
const NO_LINKS = LINKS === null;
function linkTo(target: string, path: string, type: 'file' | 'dir'): void {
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

const anyFile: Record<string, Harm> = { [DENIED]: asDenied, 'is a directory': asDirectory, [LONG_CHAIN]: asLongChain('file') };
const jsonFile: Record<string, Harm> = { 'is not JSON': asText('{'), 'is UTF-16': asUtf16, ...anyFile };
const directory: Record<string, Harm> = { [DENIED]: asDenied, [LONG_CHAIN]: asLongChain('dir') };

const beneath = (dir: string | undefined, file: string): string | undefined => (dir === undefined ? undefined : safePath.join(dir, file));

/** The one part no shape has: to be there is its fault. */
const STRAY = 'CLAUDE.md';

/** Where each part of a shape is, or `undefined` in a shape without it. */
const PARTS: Record<string, { readonly at: (shape: Shape) => string | undefined; readonly harms: Record<string, Harm> }> = {
  'plugin.json': { at: (shape) => beneath(shape.plugin, PLUGIN_JSON), harms: jsonFile },
  'hooks.json': { at: (shape) => beneath(shape.plugin, HOOKS_JSON), harms: jsonFile },
  '.mcp.json': { at: (shape) => beneath(shape.plugin, MCP_JSON), harms: jsonFile },
  'marketplace.json': { at: (shape) => beneath(shape.marketplace, MARKETPLACE_JSON), harms: jsonFile },
  'the registry': { at: (shape) => beneath(shape.registry, REGISTRY), harms: jsonFile },
  'the config': { at: (shape) => beneath(shape.config, CONFIG), harms: { 'is not YAML': asText('skills: [\n'), ...anyFile } },
  'SKILL.md': {
    at: (shape) => beneath(shape.skill, SKILL_MD),
    harms: { 'has a list for frontmatter': asText('---\n- a list\n---\n\n# One\n'), 'is UTF-16': asUtf16, 'is too deep to parse': asText(DEEP), 'links to nothing': withBrokenLink, ...anyFile },
  },
  'notes.md': { at: (shape) => beneath(shape.skill, NOTES_MD), harms: { 'is too deep to parse': asText(DEEP), ...anyFile } },
  [STRAY]: { at: (shape) => beneath(shape.plugin, 'CLAUDE.md'), harms: { 'is in the plugin': asText('# Notes for work on it\n') } },
  'the .claude-plugin directory': { at: (shape) => beneath(shape.plugin, '.claude-plugin'), harms: directory },
  'the hooks directory': { at: (shape) => beneath(shape.plugin, 'hooks'), harms: directory },
  'the skill directory': { at: (shape) => (shape.skill === shape.plugin ? undefined : shape.skill), harms: directory },
  'the plugin directory': { at: (shape) => shape.plugin, harms: directory },
};

export const SOUND = 'sound';

interface PlantedFault {
  readonly path: string;
  readonly harm: Harm;
  readonly cannotPlant: boolean;
}

function faultsOf(shape: Shape): Record<string, PlantedFault> {
  return Object.fromEntries(Object.entries(PARTS).flatMap(([part, { at, harms }]) => {
    const path = at(shape);
    if (path === undefined || (part !== STRAY && !Object.keys(shape.files).some((file) => isBeneath(path, file)))) return [];
    return Object.entries(harms).map(([how, harm]) => [`${part} ${how}`, {
      path, harm, cannotPlant: (how === DENIED && CANNOT_DENY_READS) || (NO_LINKS && how === LONG_CHAIN),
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
  /** Whether this host can make the fault. */
  readonly canPlant: boolean;
}

/** The faults there are for `name`, {@link SOUND} for none, each with the places an audit may start from and meet it. */
export function pairsOf(name: ShapeName): Pair[] {
  const shape = shapeOf(name);
  const starts = Object.entries(shape.from);
  const canPlantShape = shape.links === undefined || !NO_LINKS;
  const planted = Object.entries(faultsOf(shape)).filter(([fault]) => shape.only?.test(fault) !== false).map(([fault, { path, cannotPlant }]) => ({
    fault, canPlant: !cannotPlant && canPlantShape, from: starts.filter(([, start]) => isInView(shape, start, path)).map(([from]) => from),
  }));
  return [{ fault: SOUND, canPlant: canPlantShape, from: starts.map(([from]) => from) }, ...planted.filter(({ from }) => from.length > 0)];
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
  readonly examined: readonly string[];
  readonly findings: readonly Finding[];
}

type AuditDocument = Pick<Report<unknown>, 'status' | 'findings'> & { readonly data: { readonly files: readonly { type: string; path: string }[] } };

/** `report`'s rows and findings, each by its place in the tree, given the directory its paths are relative to. */
function saidBy(shape: Shape, report: AuditDocument, base: string): Said {
  const place = (path: string): string => placeOf(shape, safePath.relative('/', safePath.resolve('/', base, path)));
  return {
    status: report.status,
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

/** `report`, which has data; one without is an audit that refused to start, and no fault here is such. */
function examining({ status, findings, data }: Report<AuditDocument['data']>): AuditDocument {
  if (data === null) throw new Error('the audit examined nothing');
  return { status, findings, data };
}

/** The document of an audit of `path`, by the verb itself where only the verb has the way in that `from` names. */
export async function documentOf(from: string, path: string, options: AuditCommandOptions): Promise<AuditDocument> {
  resetAuditCaches();
  if (from !== BY_USER && from !== BY_URL) {
    const { report } = await buildAuditReport(path, { ...options, validation: undefined }, 0, boundedLogger());
    return examining(report);
  }
  if (from === BY_USER) vi.stubEnv('CLAUDE_CONFIG_DIR', path);
  const { stdout } = await captureCommand(() => (from === BY_USER ? auditCommand(undefined, { ...options, user: true }) : auditCommand(pathToFileURL(path).href, options)));
  // Ending the process is a throw here, which the verb meets again and reports: its own document is the first.
  return examining(parseAllDocuments(stdout)[0]?.toJS() as Report<AuditDocument['data']>);
}

/** What an audit of `start` said, or why it said nothing. */
async function auditFrom(shape: Shape, root: string, [from, start]: readonly [string, string], options: AuditCommandOptions): Promise<Said | 'does not end' | 'refuses to run'> {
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

/** What is wrong with a run over a sound tree. */
function wrongWhenSound(shape: Shape, start: string, said: Said): string[] {
  const examined = countsOf(said.examined);
  const expected = shape.subjects.filter((subject) => {
    const place = subject.slice(subject.indexOf(' ') + 1);
    return spellingsOf(shape, place).some((spelling) => isBeneath(start, spelling));
  });
  return [
    ...expected.filter((subject) => !examined.has(subject)).map((subject) => `does not examine ${subject}`),
    ...[...examined].filter(([, times]) => times > 1).map(([subject]) => `examines more than once ${subject}`),
    ...[...countsOf(said.findings.map(({ code, place }) => `${code} on ${place}`)).keys()].map((finding) => `false ${finding}`),
  ];
}

/** What `inner` leaves out that `outer`, from above it, examines beneath it. */
function leftOut(shape: Shape, start: string, inner: Said, outer: Said): string[] {
  const seen = new Set(inner.examined);
  const given = placeOf(shape, start);
  return [...new Set(outer.examined)].filter((subject) => isBeneath(given, subject.slice(subject.indexOf(' ') + 1)) && !seen.has(subject));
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

/** What is wrong with a run over a tree with a fault at `path`. */
function wrongWhenFaulty(said: Said, path: string): string[] {
  const about = said.findings.filter(isAbout(path));
  const codes = about.map(({ code }) => code).toSorted((a, b) => a.localeCompare(b));
  const others = said.findings.filter((finding) => finding.severity !== 'info' && !about.includes(finding));
  return [
    ...(codes.length === 0 ? [`says nothing of it${said.status === 'ok' ? ', and is ok' : ''}`] : []),
    ...(codes.length > 0 && said.status === 'ok' ? ['says it, and is ok'] : []),
    ...(codes.length > 1 ? [`says it more than once: ${codes.join(', ')}`] : []),
    ...new Set(others.map(({ code, place }) => `false ${code} on ${place}`)),
  ];
}

/** {@link wrongWhenFaulty}, and whether the fault is still said once it is excluded. */
async function wrongWhenPlanted(shape: Shape, root: string, at: readonly [string, string], path: string, said: Said): Promise<string[]> {
  const [from, start] = at;
  if (!isInView(shape, start, path)) return [];
  const exclude = excluding(shape, from === BY_USER ? safePath.join(start, 'plugins') : start, path);
  const without = exclude.length === 0 ? said : await auditFrom(shape, root, at, { ...shape.options, exclude });
  const still = exclude.length > 0 && typeof without === 'object' && without.findings.some(isAbout(path));
  return [...wrongWhenFaulty(said, path), ...(still ? ['says it though it is excluded'] : [])];
}

/** Audit the tree at `root`, a shape with `fault` planted, from each place: what is wrong, each after where from. */
async function wrongsIn(shape: Shape, planted: PlantedFault | undefined, root: string): Promise<string[]> {
  const outer: [string, Said][] = [];
  const wrongs: string[] = [];
  // What may not be entered cannot be audited from within.
  const starts = Object.entries(shape.from).filter(([, start]) => planted === undefined || !isBeneath(planted.path, placeOf(shape, start)));
  await forEachInOrder(starts, async (at) => {
    const [from, start] = at;
    const said = await auditFrom(shape, root, at, shape.options ?? {});
    if (typeof said === 'string') {
      wrongs.push(`${from}: ${said}`);
      return;
    }
    const wrong = planted === undefined ? wrongWhenSound(shape, start, said) : await wrongWhenPlanted(shape, root, at, planted.path, said);
    const less = outer.flatMap(([above, saidAbove]) => leftOut(shape, start, said, saidAbove).map((subject) => `leaves out ${subject}, examined ${above}`));
    wrongs.push(...[...wrong, ...less].map((what) => `${from}: ${what}`));
    outer.push([from, said]);
  });
  return wrongs;
}

/** What is wrong with the audits of a shape with `fault` in it, planted under `scratch`. */
export async function auditShape(name: ShapeName, fault: string, scratch: string): Promise<string[]> {
  const shape = shapeOf(name);
  const planted = faultsOf(shape)[fault];
  if (planted === undefined && fault !== SOUND) throw new Error(`no such fault: ${fault}`);
  const root = safePath.join(scratch, 'tree');
  plantShape(shape, root);
  const absolute = safePath.join(root, planted?.path ?? '');
  planted?.harm(absolute, scratch);
  if (shape.repository !== undefined) commitTestFixture(safePath.join(root, shape.repository));
  try {
    return await wrongsIn(shape, planted, root);
  } finally {
    // Shut, it could not be removed.
    if (!lstatSync(absolute).isSymbolicLink()) chmodSync(absolute, 0o755);
  }
}
