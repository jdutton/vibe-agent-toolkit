import nodeFs, { chmodSync, type Dir, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { DirectoryListingRefusedError } from '@vibe-agent-toolkit/utils/crawl';
import { GitTracker, runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { withReaddirSyncRefused , CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { NO_GIT_MEMBERS, RunContentCache } from '../src/projection/content-cache.js';
import { extentDigest, type ExtentContribution } from '../src/projection/contributor.js';
import { extentContextId } from '../src/projection/contributors/context-id.js';
import {
  DECLINE_IGNORED,
  EXTENT_DIRECTORY_UNLISTABLE,
  DEFAULT_CONTENT_DEMAND,
  FilesystemExtentContributor,
  unlistableRowStillHolds,
} from '../src/projection/contributors/filesystem-extent.js';
import { crawlSourceFor } from '../src/projection/crawl-source.js';
import { type ProjectionBase, ProjectionBuilder } from '../src/projection/projection.js';
import type { ContentDemand } from '../src/projection/realizations.js';
import {
  CONDITION_WITHOUT_REFERENCE,
  type RealizationConditionRow,
  type ResourceRealizationRow,
} from '../src/schemas/projection-resources.js';
import type { JsonValue } from '../src/schemas/projection-shared.js';

import { expectContributionRowsValid } from './test-helpers.js';

// Hoisted: sonarjs/no-duplicate-string blocks a literal used 3+ times.
const BUILD_OUTPUT = 'dist/bundle.js';
const BUILD_DIR = 'dist';
const NESTED_FILE = 'docs/guides/setup.md';
const NESTED_DIR = 'docs/guides';
const DECOY = 'node_modules/decoy/index.js';
const DECOY_PREFIX = 'node_modules/';
const IGNORED_LOG = 'ignored.log';
const GITIGNORE = '.gitignore';

let root: string;

/** Every root-relative path the contributor realized, in emission order. */
function pathsOf(contribution: ExtentContribution): string[] {
  return contribution.realizations.map((row) => row.path);
}

/** Run the contributor against a fresh base over the fixture root. */
async function contribute(): Promise<ExtentContribution> {
  const base = new ProjectionBuilder({ root, contentCache: new RunContentCache(NO_GIT_MEMBERS) }).base();
  return new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND).contribute(base, null);
}

/**
 * Run the contributor against a base carrying a real git oracle.
 *
 * `gitignored` is the one column only this extent can fill: the git extent
 * enumerates tracked ∪ (untracked ∧ ¬ignored), so every row it emits is
 * `gitignored: false` by construction and it cannot observe an ignored path
 * even in principle. No commit is needed — `isIgnored` falls back to
 * `git check-ignore`, which reads `.gitignore` directly.
 */
async function contributeInRepo(): Promise<ExtentContribution> {
  return contributeWithParameters(null);
}

/**
 * A projection base over {@link root} made a git repository, with a real git oracle.
 *
 * @returns The base
 */
async function baseInRepo(): Promise<ProjectionBase> {
  runGitOrThrow(['init'], { cwd: root });
  const tracker = new GitTracker(root);
  await tracker.initialize();
  return new ProjectionBuilder({ root, gitTracker: tracker, contentCache: new RunContentCache(NO_GIT_MEMBERS) }).base();
}

/**
 * Run the contributor in a git repository under a parameter set.
 *
 * A repository, because {@link DECLINE_IGNORED} is only distinguishable from the
 * default where something IS ignored — outside git nothing is, and both arms
 * would agree for the wrong reason.
 *
 * @param parameters - The parameter set to run under
 * @returns The contribution
 */
async function contributeWithParameters(parameters: JsonValue): Promise<ExtentContribution> {
  const base = await baseInRepo();
  return new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND).contribute(base, parameters);
}

/**
 * Run the contributor in a git repository under a stated content demand.
 *
 * A repository, because `deferGitignored` is only distinguishable from `eager`
 * where something IS gitignored — outside git nothing is, and the default arm
 * would pass against any of the three policies.
 *
 * @param demand - The policy to construct the contributor with, or omitted to
 *   take `DEFAULT_CONTENT_DEMAND`
 * @returns The contribution
 */
async function contributeUnder(demand?: ContentDemand): Promise<ExtentContribution> {
  const base = await baseInRepo();
  const contributor = new FilesystemExtentContributor((at) => crawlSourceFor(at, []), demand ?? DEFAULT_CONTENT_DEMAND);
  return contributor.contribute(base, null);
}

/** One realization row by its root-relative path. */
function rowFor(contribution: ExtentContribution, path: string): ResourceRealizationRow | undefined {
  return contribution.realizations.find((row) => row.path === path);
}

function writeFixtureFile(relativePath: string, contents: string): void {
  const absolute = safePath.join(root, relativePath);
  const lastSlash = absolute.lastIndexOf('/');
  mkdirSyncReal(absolute.slice(0, lastSlash), { recursive: true });
  writeFileSync(absolute, contents);
}

beforeEach(() => {
  root = toForwardSlash(mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-fs-extent-')));
  writeFixtureFile('README.md', '# readme\n');
  writeFixtureFile(NESTED_FILE, '# setup\n');
  // Build output: gitignored in any real repo, and the whole reason this extent
  // exists — Claude reads it, the git extent cannot see it.
  writeFixtureFile(BUILD_OUTPUT, 'export const x = 1;\n');
  writeFixtureFile(IGNORED_LOG, 'noise\n');
  writeFixtureFile(GITIGNORE, `${BUILD_DIR}/\n${IGNORED_LOG}\n`);
  // Decoy: NEVER_CRAWL_GLOBS territory, never user content.
  writeFixtureFile(DECOY, 'module.exports = {};\n');
});

describe('FilesystemExtentContributor gitignored column', () => {
  it('marks build output gitignored while still admitting it to the extent', async () => {
    const contribution = await contributeInRepo();
    const built = contribution.realizations.find((row) => row.path === BUILD_OUTPUT);

    expect(built?.gitignored).toBe(true);
  });

  it('leaves a tracked-able path not gitignored, so the column discriminates', async () => {
    // Without this the previous assertion would pass against a tracker that
    // simply answered `true` for everything.
    const contribution = await contributeInRepo();
    const readme = contribution.realizations.find((row) => row.path === 'README.md');

    expect(readme?.gitignored).toBe(false);
  });

  it('reports gitignored false for every row when no tracker is available', async () => {
    // The no-repo default, pinned so the tracker's contribution stays visible:
    // this is exactly the state the column was stuck in before ProjectionBase
    // exposed the oracle.
    const contribution = await contribute();

    expect(contribution.realizations.every((row) => !row.gitignored)).toBe(true);
  });
});

describe('FilesystemExtentContributor declining the ignored half', () => {
  it('realizes the ignored half by default, so declining is strictly opt-in', async () => {
    // The baseline every assertion below is a departure from. Without it a
    // decline that silently became the default would look like a pass.
    const paths = pathsOf(await contributeInRepo());

    expect(paths).toContain(BUILD_OUTPUT);
    expect(paths).toContain(IGNORED_LOG);
  });

  it('skips the gitignored half, directories included, when the run asks it to', async () => {
    const paths = pathsOf(await contributeWithParameters(DECLINE_IGNORED));

    expect(paths).not.toContain(BUILD_OUTPUT);
    expect(paths).not.toContain(IGNORED_LOG);
    // The ignored DIRECTORY goes too, and that is where the saving compounds on
    // a real tree: `dist/` is one row here and thousands on an adopter.
    expect(paths).not.toContain(BUILD_DIR);
  });

  it('keeps every non-ignored member, including a directory that holds one', async () => {
    // The discriminator. Without it the assertion above passes just as well
    // against a predicate that declined the entire tree.
    const paths = pathsOf(await contributeWithParameters(DECLINE_IGNORED));

    expect(paths).toContain('README.md');
    expect(paths).toContain(NESTED_FILE);
    expect(paths).toContain(NESTED_DIR);
  });

  it('emits no row it would itself have marked gitignored', async () => {
    // Stated against the column rather than against the fixture's path list, so
    // it stays true of a corpus this file does not know about.
    const contribution = await contributeWithParameters(DECLINE_IGNORED);

    expect(contribution.realizations.every((row) => !row.gitignored)).toBe(true);
  });

  it('mints no identity for a declined path, which is where the realpath went', async () => {
    // A skip that dropped the realization but still called `idFor` would keep
    // the `realpathSync.native` this change exists to remove — and would be
    // invisible in the path list above. `resources` is one entry per identity
    // minted, so its size is the observable proxy.
    const contribution = await contributeWithParameters(DECLINE_IGNORED);

    expect(contribution.resources).toHaveLength(contribution.realizations.length);
    expect(contribution.memberships).toHaveLength(contribution.realizations.length);
  });

  it('realizes everything under a parameter set it does not recognise', async () => {
    // The safe direction, pinned: an unrecognised parameter set must never be
    // able to NARROW a population, because a narrowed population is a green run
    // over a corpus nobody saw. One transposed letter is the whole fixture.
    const paths = pathsOf(await contributeWithParameters({ ignored: 'declne' }));

    expect(paths).toContain(BUILD_OUTPUT);
  });

  it('realizes everything outside a repository even when asked to decline', async () => {
    // Deliberately no `git init`: with no ignore oracle nothing is ignorable, so
    // the decline has nothing to act on and must not guess from `.gitignore`'s
    // mere presence.
    const base = new ProjectionBuilder({ root, contentCache: new RunContentCache(NO_GIT_MEMBERS) }).base();
    const contribution = await new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND).contribute(base, DECLINE_IGNORED);

    expect(pathsOf(contribution)).toContain(BUILD_OUTPUT);
  });

  // 🪤 The skip predicate's one safety precondition — that no symlink ever
  // reaches it — is NOT pinned here, deliberately. It is pinned in
  // `projection-filesystem-extent-symlink.test.ts`, which injects BOTH crawl
  // sources explicitly and asserts each one drops the link, with a regular file
  // planted alongside as the positive control. The filesystem assertion inside
  // `projection-git-extent-symlink.test.ts` is a control for that file's own
  // claim, not this pin: it exercises whichever single enumerator
  // `crawlSourceFor` selects on the host, so it leaves the other arm unpinned. A
  // third copy here — no symlink in the fixture, no per-arm injection — would
  // assert the same source-level fact against the weakest fixture of the three
  // and go stale separately. See `declinedPathFilter` in `filesystem-extent.ts`
  // for why that precondition is what makes `knownToExist: true` sound.
});

describe('FilesystemExtentContributor identity', () => {
  it('declares the contributor triple the registry and provenance key on', () => {
    const contributor = new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND);

    expect(contributor.id).toBe('builtin:filesystem');
    expect(contributor.kind).toBe('filesystem');
    expect(contributor.stratum).toBe('base');
  });
});

describe('FilesystemExtentContributor membership', () => {
  it('includes build output the git extent cannot see', async () => {
    // Red if the implementation lets BUILD_OUTPUT_GLOBS (or the crawler's
    // DEFAULT_EXCLUDE) through: `dist/` would simply be absent.
    expect(pathsOf(await contribute())).toContain(BUILD_OUTPUT);
  });

  it('excludes node_modules — NEVER_CRAWL_GLOBS still applies', async () => {
    // Red if the implementation passes no exclude list at all.
    const paths = pathsOf(await contribute());

    expect(paths).not.toContain(DECOY);
    expect(paths.some((path) => toForwardSlash(path).startsWith(DECOY_PREFIX))).toBe(false);
  });

  it('realizes directories as well as files — a directory is a resource', async () => {
    const contribution = await contribute();
    const paths = pathsOf(contribution);

    expect(paths).toContain(NESTED_DIR);
    expect(paths).toContain(BUILD_DIR);
    const nestedDir = contribution.realizations.find((row) => row.path === NESTED_DIR);
    expect(nestedDir?.isDirectory).toBe(true);
  });

  it('kinds a directory row "directory" and a file row "file"', async () => {
    const contribution = await contribute();
    const kindOf = (path: string): string | undefined => {
      const realization = contribution.realizations.find((row) => row.path === path);
      return contribution.resources.find((row) => row.resourceId === realization?.resourceId)?.kind;
    };

    expect(kindOf(NESTED_DIR)).toBe('directory');
    expect(kindOf(NESTED_FILE)).toBe('file');
  });

  it('sees dot-files, which picomatch would otherwise hide', async () => {
    expect(pathsOf(await contribute())).toContain(GITIGNORE);
  });

  it('gives every enumerated identity exactly one membership in this extent', async () => {
    const contribution = await contribute();
    const contextId = contribution.contexts[0]?.contextId;

    expect(contribution.memberships).toHaveLength(contribution.resources.length);
    expect(contribution.memberships.every((row) => row.extentId === contextId)).toBe(true);
    expect(new Set(contribution.memberships.map((row) => row.resourceId)).size)
      .toBe(contribution.memberships.length);
  });

  it('realizes every path against the extent it just declared', async () => {
    const contribution = await contribute();
    const contextId = contribution.contexts[0]?.contextId;

    expect(contribution.realizations.length).toBeGreaterThan(0);
    expect(contribution.realizations.every((row) => row.extentId === contextId)).toBe(true);
  });
});

describe('FilesystemExtentContributor rows', () => {
  it('emits one extent context that is its own base', async () => {
    const contribution = await contribute();
    const context = contribution.contexts[0];

    expect(contribution.contexts).toHaveLength(1);
    expect(context?.species).toBe('extent');
    expect(context?.kind).toBe('filesystem');
    expect(context?.extentContextId).toBeNull();
    expect(context?.role).toBeNull();
  });

  it('scopes the context — column AND id — to the root ids were minted under', async () => {
    // The id, not just the column: `resolution_contexts` is keyed on
    // `contextId` alone, so a federated projection over two roots keeps these
    // extents apart only if the root is inside the id.
    const builder = new ProjectionBuilder({ root, contentCache: new RunContentCache(NO_GIT_MEMBERS) });
    const contribution = await new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND).contribute(builder.base(), null);

    expect(contribution.contexts[0]?.rootId).toBe(builder.identities.rootId);
    expect(contribution.contexts[0]?.contextId)
      .toBe(extentContextId('filesystem', builder.identities.rootId));
  });

  it('throws what refuses its source when it contributes, not when it is started ahead', async () => {
    const refusal = new Error('planted');
    const base = new ProjectionBuilder({ root, contentCache: new RunContentCache(NO_GIT_MEMBERS) }).base();
    const contributor = new FilesystemExtentContributor(() => {
      throw refusal;
    }, DEFAULT_CONTENT_DEMAND);

    expect(contributor.startAhead(base.root)).toBeUndefined();
    await expect(contributor.contribute(base, null)).rejects.toBe(refusal);
  });

  it('produces rows the shipped schemas accept', async () => {
    expectContributionRowsValid(await contribute());
  });

  it('contributes no tags and no conditions — membership is all it claims', async () => {
    const contribution = await contribute();

    expect(contribution.tags).toEqual([]);
    expect(contribution.conditions).toEqual([]);
  });
});

describe('FilesystemExtentContributor digest', () => {
  it('digests identically across two runs over an unchanged tree', async () => {
    // Crawl order is filesystem-defined, so this is the property that makes
    // §7.4's convergence oracle usable at all.
    expect(extentDigest(await contribute())).toBe(extentDigest(await contribute()));
  });

  it('moves when a file is added to the tree', async () => {
    const before = extentDigest(await contribute());
    writeFixtureFile('added.md', '# added\n');

    expect(extentDigest(await contribute())).not.toBe(before);
  });
});

/**
 * **Who decides whether this extent pays to read bytes.** The caller: the
 * demand is a required constructor argument, because it enters the store key.
 * `DEFAULT_CONTENT_DEMAND` is what every resources lane and `vat inventory`
 * pass, so it is asserted as well as the `'deferred'` override — a constant that
 * silently became `deferred` would empty the blob stage while every membership
 * assertion in this file stayed green.
 */
describe('FilesystemExtentContributor content demand', () => {
  it('refuses a missing or unknown demand at construction', () => {
    // Test files are not typechecked, so the required parameter alone does not
    // stop a caller omitting it — and an omitted demand once read as `eager`.
    const sourceFor = (at: string) => crawlSourceFor(at, []);
    const construct = (demand: unknown) =>
      new FilesystemExtentContributor(sourceFor, demand as ContentDemand);

    expect(() => construct(undefined)).toThrow(/content demand/i);
    expect(() => construct('lazy')).toThrow(/content demand/i);
    expect(() => construct(DEFAULT_CONTENT_DEMAND)).not.toThrow();
  });

  it('keys a tracked file under DEFAULT_CONTENT_DEMAND, which is what the blob stage consumes', async () => {
    const contribution = await contributeUnder();

    expect(rowFor(contribution, 'README.md')?.contentState).toBe('keyed');
    expect(rowFor(contribution, 'README.md')?.contentKey).not.toBeNull();
  });

  it('defers a gitignored file under DEFAULT_CONTENT_DEMAND', async () => {
    const contribution = await contributeUnder();

    expect(rowFor(contribution, BUILD_OUTPUT)?.contentState).toBe('deferred');
    expect(rowFor(contribution, BUILD_OUTPUT)?.contentKey).toBeNull();
  });

  it('keys nothing at all under "deferred", tracked half included', async () => {
    // The whole point of the parameter: the tracked half is what the default
    // demand still reads, so a policy that only changed the ignored half would be
    // indistinguishable from the default here.
    const contribution = await contributeUnder('deferred');
    const files = contribution.realizations.filter((row) => !row.isDirectory);

    expect(files.length).toBeGreaterThan(0);
    expect(files.every((row) => row.contentState === 'deferred')).toBe(true);
    expect(files.every((row) => row.contentKey === null)).toBe(true);
  });

  it('still says "none" for a directory under "deferred" — no bytes is not a deferral', async () => {
    // Precedence, asserted where it can regress: a demand policy may not relabel
    // a thing that has no content, or a consumer could not tell a corpus of
    // directories from one nobody read.
    const contribution = await contributeUnder('deferred');

    expect(rowFor(contribution, NESTED_DIR)?.contentState).toBe('none');
  });

  it('produces rows the shipped schemas accept under "deferred"', async () => {
    // `contentKey: null` with `contentState: 'deferred'` is the pair the
    // realization schema's superRefine pins in both directions. Asserted rather
    // than assumed, because widening that schema to make this change fit would
    // be the wrong fix.
    expectContributionRowsValid(await contributeUnder('deferred'));
  });
});

/**
 * A directory the walk could not list is a gap in the POPULATION, and the
 * projection lane refuses the run for it rather than answering with a shorter
 * list — see `ListingRefusals` in `crawl-source.ts` for why (a cached
 * population cannot carry the gap),
 * and for the one case it does NOT stop (gitignored territory, pinned by
 * `projection-crawl-source-refused-listing.test.ts`).
 *
 * 🪤 `crawlDirectory` used to swallow the refusal, so `vat resources validate`
 * on its default lane reported `status: success` over a tree with a `--x`
 * directory inside the population.
 */
describe('FilesystemExtentContributor refuses a population it could not enumerate', () => {
  it("throws DirectoryListingRefusedError naming the directory root-relative, with the errno and this lane's remedy", async () => {
    const locked = safePath.join(root, NESTED_DIR);
    // No repository here, so the walk arm runs and the remedy is the
    // no-repository one; the in-repository variant ("gitignore it", both arms,
    // real chmod) is pinned in `projection-crawl-source-refused-listing.test.ts`.
    const thrown = await withReaddirSyncRefused(locked, 'EACCES', async () => {
      try {
        await contribute();
        return undefined;
      } catch (error) {
        return error;
      }
    });

    expect(thrown).toBeInstanceOf(DirectoryListingRefusedError);
    const message = (thrown as Error).message;
    expect(message).toContain(`'${NESTED_DIR}'`);
    expect(message).toContain('EACCES');
    // The projection reads no include/exclude, so its remedy must not PRESCRIBE
    // one — four spellings of `resources.exclude` were tried against this lane
    // and none changed anything — and must say so, since the adopter who tried
    // them is the one reading this. Outside a repository "gitignore it" is a
    // dead knob too, so the remedy names the missing repository instead.
    expect(message).not.toMatch(/add it to resources\.exclude/);
    expect(message).toMatch(/regardless of resources\.include or resources\.exclude/);
    expect(message).toMatch(/no git repository/i);
    expect(message).not.toMatch(/gitignore it/);
    // Root-relative: an absolute path here is the developer's $HOME in a CI log.
    expect(message).not.toContain(root);
  });

  it('enumerates the whole tree when nothing refuses (positive control)', async () => {
    expect(pathsOf(await contribute())).toContain(NESTED_FILE);
  });
});

/** A stored refusal row about `path`, as the driver would hand it back. */
function unlistableRowFor(path: string): RealizationConditionRow {
  return {
    extentId: 'extent:test',
    path,
    code: EXTENT_DIRECTORY_UNLISTABLE,
    severity: 'warning',
    message: 'stored',
    resourceId: null,
    ...CONDITION_WITHOUT_REFERENCE,
  };
}

describe('unlistableRowStillHolds', () => {
  it.skipIf(CANNOT_DENY_READS)(
    'holds while the directory still refuses a listing (POSIX, not root)',
    () => {
      // A real mode bit: the check opens the directory without listing it, which
      // `withReaddirSyncRefused`'s patch on `readdirSync` does not reach.
      const locked = safePath.join(root, NESTED_DIR);
      chmodSync(locked, 0o000);
      try {
        expect(unlistableRowStillHolds(unlistableRowFor(NESTED_DIR), root)).toBe(true);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it('does not hold once the directory lists', () => {
    expect(unlistableRowStillHolds(unlistableRowFor(NESTED_DIR), root)).toBe(false);
  });

  it('opens the directory once, reads at most one name, and closes it', () => {
    writeFixtureFile(`${NESTED_DIR}/second.md`, '# second\n');
    const realOpen = nodeFs.opendirSync;
    let reads: MockInstance<Dir['readSync']> | undefined;
    const opened = vi.spyOn(nodeFs, 'opendirSync').mockImplementation((...args) => {
      const directory = realOpen(...args);
      reads = vi.spyOn(directory, 'readSync');
      return directory;
    });
    try {
      expect(unlistableRowStillHolds(unlistableRowFor(NESTED_DIR), root)).toBe(false);

      expect(opened.mock.calls.map(([path]) => path)).toEqual([safePath.resolve(root, NESTED_DIR)]);
      expect(reads?.mock.calls.length, 'names read').toBe(1);
      const directory = opened.mock.results[0]?.value as Dir;
      expect(() => directory.readSync(), 'the directory is closed').toThrow(/closed/i);
    } finally {
      opened.mockRestore();
    }
  });

  it.each([['EACCES', true], ['EIO', true], ['ENOENT', false]])('a listing refused with %s: holds is %s', (code, holds) => {
    const opened = vi.spyOn(nodeFs, 'opendirSync').mockImplementation(() => {
      throw Object.assign(new Error(`${code}: refused`), { code });
    });
    try {
      expect(unlistableRowStillHolds(unlistableRowFor(NESTED_DIR), root)).toBe(holds);
      expect(opened).toHaveBeenCalledTimes(1);
    } finally {
      opened.mockRestore();
    }
  });

  it('does not hold for a directory that is gone', () => {
    rmSync(safePath.join(root, NESTED_DIR), { recursive: true, force: true });

    expect(unlistableRowStillHolds(unlistableRowFor(NESTED_DIR), root)).toBe(false);
  });

  it('does not hold for a path that is now a FILE — ENOTDIR is absence, not a refusal', () => {
    // The `no-blind-catch` split: `existsSync` is true for a file, and
    // opening it as a directory throws — ENOTDIR. Read as "still refusing", the
    // stored row would be served about a directory that no longer exists,
    // which is exactly the stale population the check is there to prevent.
    rmSync(safePath.join(root, NESTED_DIR), { recursive: true, force: true });
    writeFileSync(safePath.join(root, NESTED_DIR), 'a file where the directory was');

    expect(unlistableRowStillHolds(unlistableRowFor(NESTED_DIR), root)).toBe(false);
  });
});
