/**
 * `vat skill review <dir>` on one skill, held to its counted work, never to time: a guard
 * that fails on a blow-up in work whatever the machine's speed. Each layout runs twice on one
 * `VAT_CACHE_DIR`, cold then warm, and every work counter the run moves is held exactly but the
 * io family's amounts: those count each operation the primitives make (a stat, a realpath, a
 * byte), the io primitives' own test pins what each operation counts, and the work counters
 * above them are what this guard holds. The io family's two intent counters are held in every
 * run, by the entry point that noted them: `io.place.purposeMismatch` at 0, and
 * `io.place.unintended` at what was measured ({@link unintendedOf}), each part derived from the
 * layout's own paths where the machine sets the amount.
 *
 * - **Alone in its project** (a fresh temp project, no git, no config): one read and one key
 *   of the SKILL.md, one stat, one git call (finding no repository), one admitted registry
 *   member, one derived extent, one skill-text scan, and one parse: a dispatch cold, a
 *   parse-cache hit warm.
 * - **Beside a tree of other markdown** under the same temp parent: exactly the same. The
 *   review never looks past the project it runs in.
 * - **Inside a configured home** (a config, a README and {@link DECOY_FILES} markdown files,
 *   the skill one level down): the review lane crawls a registry view of the whole home by
 *   design (`command-population-matrix.md`), so it admits every markdown file, stats each
 *   once, and reads and keys each one, warm as well as cold, plus the SKILL.md once more for
 *   its skill text. These counts equal main's and c3236b26f's, measured with the same
 *   layout; this branch adds only the skill-text scans. Held exactly, so the day the
 *   population grows, or someone makes a single review cheaper, this reds and the
 *   expectation is changed on purpose.
 * - **Outside the project it runs in** (the corpus runner's shape: run from inside a
 *   committed, configured project, the skill in a directory beside it): exactly the lone
 *   skill's work, plus one `skillText.outsideRoot`. A stored-document question about a file
 *   outside the run's root opens no store and builds no population of that project to answer it.
 *
 * `fs.lstat` is held apart ({@link UNHELD}): the link-chain walks it counts include paths walked
 * from the filesystem root (the temp directory, the current directory), so its count is set by
 * where the machine keeps them. It is held exactly by relation instead, each side derived from
 * the layout's own paths: beside a tree it equals alone; cold it exceeds warm by the store's two
 * canonicalizations of the run's root, each a walk of the root's real path from the filesystem
 * root; and a home exceeds the same home without its decoys by the decoys' components below the
 * root that the bare home does not pass through, each read once in the run, plus each decoy's
 * realization's one lstat.
 */

import { IO_COUNTER_NAMES, toForwardSlash, type WorkCounterDump } from '@vibe-agent-toolkit/utils';
import { normalizePath } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { newComponentsBelowRoot, runWithWorkCounters } from '../helpers/work-counter-run.js';
import { commitTestFixture } from '../test-helpers.js';

import { createSuiteContext, join, writeFileTree } from './test-common.js';

const context = createSuiteContext('vat-work-skill-review-', import.meta.url);

/** The reviewed skill's SKILL.md. */
const SKILL = '---\nname: reviewed\ndescription: Skill that runs the review pipeline end-to-end so the runner test exercises the with-review path.\n---\n\n# reviewed\n\nBody.\n';

/** Markdown files besides the skill: enough that any walk over them moves a counter by hundreds. */
const DECOY_FILES = 300;

/** {@link DECOY_FILES} linked markdown files, by path under `dir`. */
function decoys(dir: string): Record<string, string> {
  return Object.fromEntries(Array.from({ length: DECOY_FILES }, (_, index) => [
    `${dir}/area-${String(index % 10)}/doc-${String(index)}.md`,
    `# Doc ${String(index)}\n\nSee [the next](./doc-${String(index + 1)}.md).\n`,
  ]));
}

/** Where a layout runs the review, what it reviews, and every file it writes under a fresh temp parent. */
interface Layout {
  readonly cwd: string;
  readonly skillDir: string;
  readonly files: Readonly<Record<string, string>>;
}

const ALONE: Layout = { cwd: 'project', skillDir: 'project/reviewed', files: { 'project/reviewed/SKILL.md': SKILL } };
const BESIDE: Layout = { ...ALONE, files: { ...ALONE.files, ...decoys('decoy') } };
const IN_HOME: Layout = {
  cwd: 'home',
  skillDir: 'home/skills/reviewed',
  files: {
    'home/vibe-agent-toolkit.config.yaml': 'resources:\n  include: ["**/*.md"]\nskills:\n  include:\n    - "skills/**/SKILL.md"\n',
    'home/README.md': '# Home\n',
    ...decoys('home/docs'),
    'home/skills/reviewed/SKILL.md': SKILL,
  },
};

/** {@link IN_HOME} without its decoys: the home a decoy's own `fs.lstat` work is measured against. */
const BARE_HOME: Layout = {
  ...IN_HOME,
  files: Object.fromEntries(Object.entries(IN_HOME.files).filter(([path]) => !toForwardSlash(path).startsWith('home/docs/'))),
};

/** The counter a review moves by a machine-set amount: held by relation, apart from the exact set. */
const UNHELD = 'fs.lstat';

/** One clean review's moved counters but {@link UNHELD}, and its {@link UNHELD} count apart. */
interface Review {
  readonly held: Record<string, number>;
  readonly lstats: number | undefined;
  readonly unintended: Unintended;
}

/** A layout's cold then warm review on one `VAT_CACHE_DIR`, and the real path of the root they ran in. */
interface LayoutRuns {
  readonly root: string;
  readonly cold: Review;
  readonly warm: Review;
}

/** Each layout's runs, started by whichever test asks first, so no test depends on another's order. */
const runsByLayout = new Map<Layout, Promise<LayoutRuns>>();

/** How many components a walk from the filesystem root takes to reach `path` (a drive is not one). */
function componentsFromRoot(path: string): number {
  return toForwardSlash(path).split('/').filter((part) => part !== '' && !/^[A-Za-z]:$/u.test(part)).length;
}

/** Where a review's report starts in what it writes. */
const REPORT_START = 'Reviewing skill:';

/** A configured, committed project the review runs from, and the skill beside it, outside it. */
const OUTSIDE: Layout = {
  cwd: 'home',
  skillDir: 'elsewhere/reviewed',
  files: {
    'home/vibe-agent-toolkit.config.yaml': IN_HOME.files['home/vibe-agent-toolkit.config.yaml'] ?? '',
    'home/README.md': '# Home\n',
    ...decoys('home/docs'),
    'elsewhere/reviewed/SKILL.md': SKILL,
  },
};

/**
 * The parse-cache entries a cold review renames into the cache with an unintended note, over
 * `members` admitted files: every entry it writes, but one of a home's (measured: a home writes
 * {@link DECOY_FILES} + 2 entries and notes one fewer rename). The unnoted one is the entry a
 * parse worker writes: the worker's `renameFileAtomic` runs with no place-root frame open, so its
 * rename counts `io.place.unclassified` and notes no intent (a worker's reply carries its
 * counts and times, never its notes). The day the worker opens a frame, or its intent crosses to the parent, this reds.
 */
function coldRenames(members: number): number {
  return members > 1 ? members - 1 : members;
}

/** Every counter one review moves but its parse, which is a dispatch cold and a cache hit warm, over `members` admitted files. */
function reviewWork(members: readonly string[], layout: Layout): Record<string, number> {
  const bytes = (path: string): number => Buffer.byteLength(layout.files[path] ?? '');
  const skill = `${layout.skillDir}/SKILL.md`;
  // A lone skill's one admitted member IS its SKILL.md, read once; in a home the SKILL.md is
  // read again for its skill text, past the population's one read of it, by the packaging
  // config's resolution, which runs before the run opens and so has no store to ask: a
  // `skillText.noStore`, never a miss.
  const extraSkillRead = members.length > 1 ? 1 : 0;
  return {
    'content.read': members.length + extraSkillRead,
    'content.hashed': members.length + extraSkillRead,
    'content.hashedBytes': members.reduce((sum, path) => sum + bytes(path), 0) + extraSkillRead * bytes(skill),
    // The registry's stat of each member; the realization's own look at it is an `lstat`.
    'fs.stat': members.length,
    'git.calls': 1,
    'registry.built': 1,
    'registry.admitted': members.length,
    'extent.derived': 1,
    'skillText.storeMiss': 1,
    ...(extraSkillRead > 0 && { 'skillText.noStore': extraSkillRead }),
  };
}

/** A review's `io.place.unintended` notes, by the io entry point that noted them. */
type Unintended = Record<string, number>;

/**
 * A dump's unintended notes by entry point, with the dump's own total checked against them.
 *
 * @param dump - One CLI process's dump
 * @returns The count each entry point noted, entry points that noted none left out
 */
function unintendedByEntryPoint(dump: WorkCounterDump): Unintended {
  const byEntry = Object.fromEntries(
    Object.entries(dump.ioIntent).filter(([, entry]) => entry.unintended.count > 0).map(([name, entry]) => [name, entry.unintended.count]),
  );
  const total = Object.values(byEntry).reduce((sum, count) => sum + count, 0);
  expect(dump.counters['io.place.unintended'], 'the unintended counter is its entry points\' notes').toBe(total);
  return byEntry;
}

/**
 * The unintended notes measured for a review, each from its own cause:
 * - a cold run's store canonicalizes the run's root, a walk from the filesystem root above the
 *   project (`lstatSync`, the same walks {@link UNHELD} counts, plus one repeated look at the root)
 *   and one `realpathSync.native` of it: none warm;
 * - each parse-cache entry written cold is renamed into the cache, outside the root (`rename`);
 * - a skill outside the run's root (`outside`): its link-chain walk (`lstatSync`, one per
 *   component), its one realpath, its four opens and its directory's one listing, cold and warm.
 *
 * @param parts - The run's cold canonicalization walks (`lstats` cold minus warm, 0 warm), its
 *   parse-cache renames, and the outside skill's file when the skill is outside the root
 * @returns The notes by entry point
 */
function unintendedOf(parts: { readonly rootWalks: number; readonly renames: number; readonly outside?: string }): Unintended {
  const outsideWalk = parts.outside === undefined ? 0 : componentsFromRoot(parts.outside);
  const lstats = (parts.rootWalks > 0 ? parts.rootWalks + 1 : 0) + outsideWalk;
  return {
    ...(lstats > 0 && { lstatSync: lstats }),
    ...(parts.rootWalks > 0 && { 'realpathSync.native': 1 }),
    ...(parts.renames > 0 && { rename: parts.renames }),
    ...(parts.outside !== undefined && { realpathSync: 1, openForReading: 4, readdirSync: 1 }),
  };
}

/**
 * One review in `layout` under `parent`, the store on or off: its exit code, its report, its one
 * process's moved counters but the io family's, and its unintended notes by entry point. A
 * purpose mismatch fails here, in every run: none was measured.
 */
async function runReview(
  parent: string,
  layout: Layout,
  cacheDir: string,
  storeOff: boolean,
): Promise<{ status: number | null; report: string; counters: Record<string, number>; unintended: Unintended }> {
  const { result, dumps } = await runWithWorkCounters(context, join(parent, layout.cwd), ['skill', 'review', join(parent, layout.skillDir)], {
    cacheDir,
    tmpDir: null,
    storeOff,
    probeRoot: null,
    cores: null,
  });
  const [dump, ...others] = dumps;
  if (dump === undefined || others.length > 0) throw new Error(`expected one CLI process, got ${String(dumps.length)}`);
  expect(dump.counters['io.place.purposeMismatch'], 'a purpose call outside its places').toBe(0);
  // The report is written to stderr; an operator notice about the store comes before it.
  const reportAt = result.stderr.indexOf(REPORT_START);
  return {
    status: result.status,
    report: reportAt === -1 ? `${result.stdout}\n${result.stderr}` : result.stderr.slice(reportAt),
    counters: Object.fromEntries(
      Object.entries(dump.counters).filter(([name, value]) => value !== 0 && !(IO_COUNTER_NAMES as readonly string[]).includes(name)),
    ),
    unintended: unintendedByEntryPoint(dump),
  };
}

/** One clean review in `layout` under `parent`, the store on: its one process's moved counters, {@link UNHELD} apart. */
async function review(parent: string, layout: Layout, cacheDir: string): Promise<Review> {
  const { status, report, counters, unintended } = await runReview(parent, layout, cacheDir, false);
  expect(status, report).toBe(0);
  const { [UNHELD]: lstats, ...held } = counters;
  return { held, lstats, unintended };
}

/** `layout` written under a fresh temp parent and reviewed cold then warm: once per file, however many tests ask. */
function runsOf(layout: Layout): Promise<LayoutRuns> {
  const started = runsByLayout.get(layout);
  if (started !== undefined) return started;
  const runs = (async (): Promise<LayoutRuns> => {
    const parent = context.createTempDir();
    writeFileTree(parent, layout.files);
    const cacheDir = context.createTempDir();
    const cold = await review(parent, layout, cacheDir);
    const warm = await review(parent, layout, cacheDir);
    return { root: normalizePath(join(parent, layout.cwd), { within: parent }), cold, warm };
  })();
  runsByLayout.set(layout, runs);
  return runs;
}

/** `layout`'s {@link UNHELD} count cold and warm, and the real path of its root. */
async function lstatsOf(layout: Layout): Promise<{ root: string; cold: number; warm: number }> {
  const { root, cold, warm } = await runsOf(layout);
  if (cold.lstats === undefined || warm.lstats === undefined) throw new Error(`a review moved no ${UNHELD}`);
  return { root, cold: cold.lstats, warm: warm.lstats };
}

beforeAll(() => {
  context.setup();
});

afterAll(() => {
  context.cleanup();
});

describe('vat skill review on one skill', () => {
  it.each([
    ['alone in its project', ALONE, [`${ALONE.skillDir}/SKILL.md`]],
    ['beside a tree of other markdown', BESIDE, [`${BESIDE.skillDir}/SKILL.md`]],
    ['inside a configured home', IN_HOME, Object.keys(IN_HOME.files).filter((path) => path.endsWith('.md'))],
    ['inside the same home without its decoys', BARE_HOME, Object.keys(BARE_HOME.files).filter((path) => path.endsWith('.md'))],
  ] as const)('%s: exactly its counted work, cold then warm', async (_label, layout, members) => {
    const homeMembers = layout === IN_HOME ? DECOY_FILES + 2 : 2;
    expect(members.length, 'a home admits every markdown file').toBe(layout.cwd === 'home' ? homeMembers : 1);
    const { cold, warm } = await runsOf(layout);
    const work = reviewWork(members, layout);
    // Cold, a lone skill's one parse is dispatched; a home's SKILL.md is parsed once for the
    // population and asked again from the cache for its skill text. Each dispatch writes its entry.
    const coldParses = members.length === 1
      ? { 'parse.dispatched': 1, 'parse.cache.written': 1 }
      : { 'parse.dispatched': members.length, 'parse.cache.written': members.length, 'parse.cache.hit': 1 };
    expect(cold.held, 'cold').toEqual({ ...work, ...coldParses });
    expect(warm.held, 'warm').toEqual({ ...work, 'parse.cache.hit': members.length + (members.length > 1 ? 1 : 0) });
    const rootWalks = (cold.lstats ?? 0) - (warm.lstats ?? 0);
    expect(cold.unintended, 'cold, unintended').toEqual(unintendedOf({ rootWalks, renames: coldRenames(members.length) }));
    expect(warm.unintended, 'warm, unintended').toEqual({});
  });

  it(`${UNHELD}, by relation: beside equals alone, cold exceeds warm by two walks to the root, a decoy costs its walks below the root`, async () => {
    const alone = await lstatsOf(ALONE);
    const beside = await lstatsOf(BESIDE);
    const home = await lstatsOf(IN_HOME);
    const bare = await lstatsOf(BARE_HOME);
    expect({ cold: beside.cold, warm: beside.warm }, 'beside a tree').toEqual({ cold: alone.cold, warm: alone.warm });
    for (const [label, { root, cold, warm }] of [['alone', alone], ['home', home], ['bare home', bare]] as const) {
      expect(cold - warm, `${label}: the cold run's two canonicalizations of its root`).toBe(2 * componentsFromRoot(root));
    }
    // The decoys' components below the home that the bare home's paths do not pass through, each
    // read once however many walks pass through it (`withPlaceKindSnapshot`), and each decoy's
    // realization's one lstat.
    const belowHome = (paths: string[]): string[] => paths.map((path) => toForwardSlash(path).slice(`${IN_HOME.cwd}/`.length));
    const decoyPaths = Object.keys(IN_HOME.files).filter((path) => path.endsWith('.md') && !(path in BARE_HOME.files));
    const decoyWork = newComponentsBelowRoot(belowHome(decoyPaths), belowHome(Object.keys(BARE_HOME.files))) + decoyPaths.length;
    expect({ cold: home.cold - bare.cold, warm: home.warm - bare.warm }, 'a home over the same home without its decoys').toEqual({ cold: decoyWork, warm: decoyWork });
  });

  it('outside the project it runs in: exactly the lone skill\'s work, cold then warm', async () => {
    const parent = context.createTempDir();
    writeFileTree(parent, OUTSIDE.files);
    commitTestFixture(join(parent, OUTSIDE.cwd));
    const cacheDir = context.createTempDir();
    const work = reviewWork([`${OUTSIDE.skillDir}/SKILL.md`], OUTSIDE);
    // No git call either: the lone skill's one call was its question's store key, and this
    // question asks for none.
    const outside = { 'skillText.outsideRoot': 1, 'git.calls': undefined };
    const cold = await review(parent, OUTSIDE, cacheDir);
    const warm = await review(parent, OUTSIDE, cacheDir);
    expect(cold.held, 'cold').toEqual({ ...work, ...outside, 'parse.dispatched': 1, 'parse.cache.written': 1 });
    expect(warm.held, 'warm').toEqual({ ...work, ...outside, 'parse.cache.hit': 1 });
    const skillFile = normalizePath(join(parent, OUTSIDE.skillDir, 'SKILL.md'), { within: parent });
    const rootWalks = (cold.lstats ?? 0) - (warm.lstats ?? 0);
    expect(cold.unintended, 'cold, unintended').toEqual(unintendedOf({ rootWalks, renames: 1, outside: skillFile }));
    expect(warm.unintended, 'warm, unintended').toEqual(unintendedOf({ rootWalks: 0, renames: 0, outside: skillFile }));
  });

  it('outside the project it runs in: the same findings and exit code, byte for byte, with the store off as on', async () => {
    const parent = context.createTempDir();
    // A finding to compare: a link to a file that is not there.
    writeFileTree(parent, { ...OUTSIDE.files, [`${OUTSIDE.skillDir}/SKILL.md`]: `${SKILL}\nSee [the guide](./references/missing.md).\n` });
    commitTestFixture(join(parent, OUTSIDE.cwd));
    const on = await runReview(parent, OUTSIDE, context.createTempDir(), false);
    const off = await runReview(parent, OUTSIDE, context.createTempDir(), true);
    expect(off.report, 'the store-off reference reports the finding').toContain('LINK_MISSING_TARGET');
    expect({ status: on.status, report: on.report }).toEqual({ status: off.status, report: off.report });
  });
});
