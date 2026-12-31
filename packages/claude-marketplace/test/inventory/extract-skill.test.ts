import { chmodSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type * as AgentSkillsModule from '@vibe-agent-toolkit/agent-skills';
import { walkLinkGraph } from '@vibe-agent-toolkit/agent-skills';
import { ResourceRegistry } from '@vibe-agent-toolkit/resources';
import { CRAWL_PASS_INSIDE, CRAWL_REGISTRY_ADMIT_ID, CRAWL_REGISTRY_ENUMERATE_ID, FS_FAULT_CODE, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { DirectoryListingRefusedError } from '@vibe-agent-toolkit/utils/crawl';
import { GitTracker, runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { findProjectRoot, resetProjectRootCaches, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import {
  __readCrawlTimingSnapshot,
  __setCrawlTimingForTest,
  CANNOT_DENY_READS,
  installFaultFs,
  overOutputRowsMarkdown,
  setupAsyncTempDirSuite,
  withReaddirSyncRefused,
} from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	crawlSkillLinkRegistry,
	extractClaudeSkillInventory,
	NO_GIT_TRACKER,
	type GitTrackerSource,
} from '../../src/inventory/extract-skill.js';

/** Every walk is the real one, watched: the side it gives a fault reaches no inventory row. */
vi.mock('@vibe-agent-toolkit/agent-skills', async (importOriginal) => {
	const real = await importOriginal<typeof AgentSkillsModule>();
	return { ...real, walkLinkGraph: vi.fn(real.walkLinkGraph) };
});

const SKILL_FILENAME = 'SKILL.md';
const REFERENCE_FILENAME = 'reference.md';
const LATE_NOTE_FILENAME = 'late-note.md';
const IGNORED_NOTE_FILENAME = 'ignored-note.md';
const REFERENCE_BODY = '# reference\n';

const FIXTURE_DIR = safePath.resolve(__dirname, '../fixtures/inventory-skill');
const SKILL_MD = safePath.resolve(FIXTURE_DIR, SKILL_FILENAME);

/** The SKILL.md of the divergence fixture: one tracked link, one late link, one ignored link. */
const DIVERGENT_SKILL_MD = [
	'---',
	'name: divergent-skill',
	'description: Fixture whose linked set depends on which gitignore oracle answers',
	'---',
	'',
	'# Divergent Skill',
	'',
	`[Reference](./${REFERENCE_FILENAME})`,
	`[Late note](./${LATE_NOTE_FILENAME})`,
	`[Ignored note](./${IGNORED_NOTE_FILENAME})`,
	'',
].join('\n');

/** Write one file into the temp fixture repository, creating its directory. */
function writeRepoFile(root: string, relative: string, contents: string): void {
	mkdirSyncReal(root, { recursive: true });
	writeFileSync(safePath.join(root, relative), contents, 'utf-8');
}

/**
 * `git init` + `add` the fixture repository — tracked in the index, never committed.
 *
 * Not ceremony: `crawlSkillLinkRegistry` reaches its file set through
 * `git ls-files`, and `.gitignore` needs a repository to mean anything at all
 * ([[tmpdir-fixture-has-no-gitignore]]). The staged index is what makes the
 * tracker's snapshot a real one rather than a listing of loose files:
 * `ls-files --cached` reads the index, and nothing here reads `HEAD`. A commit
 * would add the slowest spawn of the three, plus the detached
 * `git maintenance run --auto` it starts, to a hook bound by the unit tier's
 * hook timeout.
 */
function stageRepo(root: string): void {
	const steps = [['init', '-q'], ['add', '-A']];
	for (const args of steps) {
		runGitOrThrow(args, { cwd: root });
	}
}

/** One extraction against a pre-crawled registry, reduced to what the assertions read. */
async function extractWith(
	skillMdPath: string,
	registry: ResourceRegistry,
	source: GitTrackerSource,
): Promise<{ linked: string[]; parseErrors: Array<{ path: string; message: string }> }> {
	const inv = await extractClaudeSkillInventory(skillMdPath, {
		dispatcher: undefined,
		sharedRegistry: registry,
		gitTrackerSource: source,
	});
	return { linked: inv.files.linked, parseErrors: [...inv.parseErrors] };
}

describe('extractClaudeSkillInventory', () => {
	it('returns a ClaudeSkillInventory with correct manifest, paths, and linked files', async () => {
		// `NO_GIT_TRACKER`, not an omitted argument: these two cases are about
		// frontmatter and parseErrors, and the tracker-less walk they run in is a
		// choice they are making, not a default they fell into.
		const inv = await extractClaudeSkillInventory(SKILL_MD, { dispatcher: undefined, gitTrackerSource: NO_GIT_TRACKER });

		expect(inv.kind).toBe('skill');
		expect(inv.vendor).toBe('claude-code');
		expect(inv.manifest.name).toBe('example-skill');
		expect(inv.manifest.description).toBe('Test skill for inventory extraction');
		expect(inv.files.skillMd.endsWith(SKILL_FILENAME)).toBe(true);
		expect(inv.files.linked.length).toBeGreaterThanOrEqual(1);
		expect(inv.files.linked.some(p => p.endsWith(REFERENCE_FILENAME))).toBe(true);
		expect(inv.files.packaged).toEqual([]);
		expect(inv.parseErrors).toEqual([]);
	});

	it('returns a ClaudeSkillInventory with parseErrors when SKILL.md does not exist', async () => {
		const nonExistent = safePath.resolve(FIXTURE_DIR, 'does-not-exist/SKILL.md');
		const inv = await extractClaudeSkillInventory(nonExistent, { dispatcher: undefined, gitTrackerSource: NO_GIT_TRACKER });

		expect(inv.kind).toBe('skill');
		expect(inv.vendor).toBe('claude-code');
		expect(inv.manifest.name).toBe('');
		expect(inv.parseErrors.length).toBeGreaterThanOrEqual(1);
	});
});

/**
 * The required `gitTrackerSource` option: a way to obtain the GitTracker for
 * whatever project root the walk lands on.
 *
 * ⚠️ Every case here compares against `baseline`, which is taken with
 * `NO_GIT_TRACKER` — so on this fixture they assert only that the tracker
 * changes NOTHING. That is a real property (a tracker must not alter the
 * answer, only the cost) but it is blind by construction to a lane that lost
 * its tracker. The divergence suite at the bottom of this file is what makes
 * the two states distinguishable at all; do not add a case here and believe it
 * covers that.
 *
 * The registry is crawled once and shared by every case below — not an
 * optimization detail but the only way these stay unit-speed, since each
 * extraction otherwise re-crawls the whole surrounding corpus. Its base dir is
 * the same root `walkLinkedFiles` computes, which is what makes it eligible for
 * reuse (see `registryFor`).
 */
describe('extractClaudeSkillInventory git-tracker source', () => {
	const projectRoot = findProjectRoot(dirname(SKILL_MD)) ?? dirname(SKILL_MD);
	let registry: ResourceRegistry;
	let baseline: string[];

	beforeAll(async () => {
		registry = await crawlSkillLinkRegistry(projectRoot);
		baseline = (await extractWith(SKILL_MD, registry, NO_GIT_TRACKER)).linked;
	});

	it('asks about the walk project root and routes gitignore questions through the tracker', async () => {
		const rootsAsked: string[] = [];
		let activeSetLookups = 0;

		const { linked, parseErrors } = await extractWith(SKILL_MD, registry, async root => {
			rootsAsked.push(root);
			const tracker = new GitTracker(root);
			await tracker.initialize();
			const answer = tracker.isIgnoredByActiveSet.bind(tracker);
			tracker.isIgnoredByActiveSet = (p: string): boolean => {
				activeSetLookups += 1;
				return answer(p);
			};
			return tracker;
		});

		expect(rootsAsked).toEqual([projectRoot]);
		// The tracker is not merely accepted — the walk actually consults it, which
		// is the whole point: each of these replaces a `git check-ignore` spawn.
		expect(activeSetLookups).toBeGreaterThan(0);
		expect(linked).toEqual(baseline);
		expect(parseErrors).toEqual([]);
	});

	it('degrades to the untracked walk when the source throws, without inventing a parse error — and says so on stderr', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		try {
			const { linked, parseErrors } = await extractWith(SKILL_MD, registry, () => {
				throw new Error('git ls-files unavailable');
			});

			expect(linked).toEqual(baseline);
			expect(parseErrors).toEqual([]);
			// Degraded, not silent: the source failing is a missing optimization, and
			// a run paying one `git check-ignore` per link target is told why.
			expect(warn.mock.calls.map(call => String(call[0]))).toEqual([
				expect.stringMatching(/^\[vat\] Warning: .*git tracker.*git ls-files unavailable/s),
			]);
			expect(String(warn.mock.calls[0]?.[0])).toContain(projectRoot);
		} finally {
			warn.mockRestore();
		}
	});

	it('degrades to the untracked walk when the source declines to answer for a root, silently', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		try {
			const { linked, parseErrors } = await extractWith(SKILL_MD, registry, async () => undefined);

			expect(linked).toEqual(baseline);
			expect(parseErrors).toEqual([]);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});

/**
 * A fixture that can tell the two tracker states APART.
 *
 * Every case above compares against a `baseline` taken with no tracker, so all of
 * them would still pass on a corpus where the tracker changes nothing — and the
 * committed `inventory-skill/` fixture is exactly such a corpus (measured: both
 * arms return the same single `reference.md`). A suite made only of those cases
 * cannot notice that a lane lost its tracker, which is how the library-surface
 * hole this fixture exists for stayed invisible.
 *
 * The divergence is the staleness bound documented on `GitTrackerSource`: a
 * tracker snapshots `git ls-files` at `initialize()`, so a file that appears on
 * disk AFTER that snapshot is absent from the active set and
 * `isIgnoredByActiveSet` calls it **ignored**. The no-tracker oracle asks
 * `git check-ignore`, which answers from the ignore PATTERNS and calls the same
 * file not ignored. Same link, same walk, two different `files.linked`.
 *
 * `ignored-note.md` is the negative control: a target both oracles agree is
 * ignored. Without it, "the tracker arm dropped a file" would be equally
 * explained by a tracker that drops everything.
 */
describe('extractClaudeSkillInventory tracker-state divergence', () => {
	const suite = setupAsyncTempDirSuite('extract-skill-tracker');
	let repoRoot = '';
	let repoSkillMd = '';
	let referenceMd = '';
	let lateNoteMd = '';
	let ignoredNoteMd = '';
	let staleTracker: GitTracker;
	let repoRegistry: ResourceRegistry;

	beforeAll(async () => {
		await suite.beforeAll();
		await suite.beforeEach();
		repoRoot = safePath.join(suite.getTempDir(), 'repo');
		repoSkillMd = safePath.join(repoRoot, SKILL_FILENAME);
		referenceMd = safePath.join(repoRoot, REFERENCE_FILENAME);
		lateNoteMd = safePath.join(repoRoot, LATE_NOTE_FILENAME);
		ignoredNoteMd = safePath.join(repoRoot, IGNORED_NOTE_FILENAME);

		writeRepoFile(repoRoot, '.gitignore', `${IGNORED_NOTE_FILENAME}\n`);
		writeRepoFile(repoRoot, SKILL_FILENAME, DIVERGENT_SKILL_MD);
		writeRepoFile(repoRoot, REFERENCE_FILENAME, REFERENCE_BODY);
		writeRepoFile(repoRoot, IGNORED_NOTE_FILENAME, '# ignored\n');
		stageRepo(repoRoot);

		// The snapshot is taken HERE — before `late-note.md` exists. Everything the
		// tracker will ever say about this repository is fixed at this line.
		staleTracker = new GitTracker(repoRoot);
		await staleTracker.initialize();

		writeRepoFile(repoRoot, LATE_NOTE_FILENAME, '# late\n');
		repoRegistry = await crawlSkillLinkRegistry(repoRoot);
	});

	afterAll(suite.afterAll);

	it('roots the walk at the fixture repository', () => {
		// Without this the two arms below could be walking some ancestor of the temp
		// dir, and their agreement or disagreement would be about the wrong tree.
		expect(findProjectRoot(dirname(repoSkillMd))).toBe(repoRoot);
	});

	it('keeps the post-snapshot link target when no tracker answers', async () => {
		const { linked } = await extractWith(repoSkillMd, repoRegistry, NO_GIT_TRACKER);

		// Still exact and ordered, and for this assertion's original reason: a set
		// comparison would let a later change reorder the walk without anyone noticing
		// which file it DROPPED. Only the contract being pinned has changed — this used
		// to be link order in SKILL.md, and is now `compareCodeUnits` order, the same
		// comparator the projection lane sorts with. That is deliberate: both lanes
		// emitting one order is what lets the crawler flip be verified as a
		// byte-for-byte no-op instead of an unordered set comparison.
		// `late-note.md` therefore precedes `reference.md` ('l' < 'r'), which is the
		// REVERSE of the walk order this line used to assert.
		expect(linked).toEqual([lateNoteMd, referenceMd]);
	});

	it('drops the post-snapshot link target when a tracker answers', async () => {
		const { linked } = await extractWith(repoSkillMd, repoRegistry, async () => staleTracker);

		expect(linked).toEqual([referenceMd]);
	});

	it('excludes the genuinely gitignored target in both states', async () => {
		const withTracker = await extractWith(repoSkillMd, repoRegistry, async () => staleTracker);
		const withoutTracker = await extractWith(repoSkillMd, repoRegistry, NO_GIT_TRACKER);

		expect(withTracker.linked).not.toContain(ignoredNoteMd);
		expect(withoutTracker.linked).not.toContain(ignoredNoteMd);
		// The disagreement is confined to the one post-snapshot file, not general noise.
		expect(withoutTracker.linked).not.toEqual(withTracker.linked);
	});
});

/**
 * The enumeration this route performs for itself, and the seam that has to see it.
 *
 * `crawlSkillLinkRegistry` is the registry `vat inventory` hands the incumbent
 * link walker, and it is the ONE registry-construction route that enumerates
 * outside `ResourceRegistry` — `crawlDirectory` here, `addResources` there. The
 * class's own bracket cannot reach it, and `resources/test/crawl-timing.test.ts`
 * pins that absence at the class level on purpose.
 *
 * Left uncharged, the missing time is not symmetric between the two crawlers the
 * `crawl` facet exists to compare: this registry is built for the incumbent and
 * never for the projection, so every millisecond of it went missing from exactly
 * the arm a flip decision is taken against, while the projection paid for its own
 * preparation in full. The comparison would have been well-formed and wrong.
 *
 * The counts come from the fixture rather than from literals: a bracket in the
 * wrong place — once per file instead of once per crawl — still produces a
 * plausible-looking number, and only a count tied to the corpus separates them.
 */
/**
 * The registry this route builds is the walker arm's whole population: a
 * directory it could not list is a skill whose linked files are missing from the
 * inventory with nothing saying so. It refuses by name, and the per-skill
 * `walkLinkedFiles` catch turns that into a `link walk failed` parse error on the
 * directory — reported, never a shorter inventory.
 *
 * No repository here on purpose: inside one, `git ls-files` answers the listing
 * and never enters a directory at all, so only the walk route can meet a refusal.
 */
describe('crawlSkillLinkRegistry on a directory it cannot list', () => {
	const suite = setupAsyncTempDirSuite('extract-skill-refused');
	let root = '';
	let locked = '';

	beforeAll(async () => {
		await suite.beforeAll();
		await suite.beforeEach();
		root = safePath.join(suite.getTempDir(), 'plain');
		locked = safePath.join(root, 'locked');
		writeRepoFile(root, SKILL_FILENAME, DIVERGENT_SKILL_MD);
		writeRepoFile(root, REFERENCE_FILENAME, REFERENCE_BODY);
		writeRepoFile(locked, 'note.md', '# note\n');
		// `findProjectRoot` memoizes its walk-up per ancestor, and the suites above
		// have already taught it that this temp parent resolves to THEIR repo.
		resetProjectRootCaches();
	});

	afterAll(suite.afterAll);

	it('refuses by name, root-relative, rather than building a registry short of the refused subtree', async () => {
		let thrown: unknown;
		try {
			await withReaddirSyncRefused(locked, 'EACCES', () => crawlSkillLinkRegistry(root));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(DirectoryListingRefusedError);
		const message = (thrown as Error).message;
		expect(message).toContain("'locked'");
		expect(message).toContain('EACCES');
		expect(message).not.toContain(root);
		expect(message).not.toContain('`unreadable`');
	});

	it('surfaces as a link-walk parse error on the directory, not as a shorter inventory', async () => {
		const inv = await withReaddirSyncRefused(locked, 'EACCES', () =>
			extractClaudeSkillInventory(safePath.join(root, SKILL_FILENAME), { dispatcher: undefined, gitTrackerSource: NO_GIT_TRACKER }),
		);
		expect(inv.parseErrors).toEqual([{
			path: locked,
			message: expect.stringMatching(/^link walk failed: Listing the directory 'locked' was refused \(EACCES\)/),
			unreadable: true,
		}]);
	});
});

/**
 * A linked document whose parse the crawl refused is not admitted, so the walk
 * found it on disk and listed it as an opaque linked asset — nothing said it was
 * never parsed. It is now a parse-error row on the skill naming the file and the
 * refusal code. The seed is `overOutputRowsMarkdown`: over the default
 * `outputRows` and under the heap limit whatever `--max-old-space-size` runs.
 */
/** A staged repository under `parent` holding one skill with one link; returns the repository and the SKILL.md. */
function linkedSkill(parent: string): { root: string; skillPath: string } {
	const root = safePath.join(parent, 'repo');
	const skillDir = safePath.join(root, 'skills', 'one');
	writeRepoFile(skillDir, SKILL_FILENAME, `---\nname: one\ndescription: Links one document\n---\n\n[Reference](./${REFERENCE_FILENAME})\n`);
	writeRepoFile(skillDir, REFERENCE_FILENAME, REFERENCE_BODY);
	stageRepo(root);
	resetProjectRootCaches();
	return { root, skillPath: safePath.join(skillDir, SKILL_FILENAME) };
}

describe('a filesystem error out of the link walk', () => {
	it("is one unreadable row on the path that was refused, classified as the source's, and does not throw", async () => {
		const root = findProjectRoot(FIXTURE_DIR) ?? FIXTURE_DIR;
		const registry = new ResourceRegistry({ baseDir: root });
		await registry.addResource(SKILL_MD);
		vi.spyOn(registry, 'getResourceById').mockImplementation(() => {
			throw Object.assign(new Error(`EACCES: permission denied, realpath '${root}'`), { code: 'EACCES', syscall: 'realpath', path: root });
		});

		const { linked, parseErrors } = await extractWith(SKILL_MD, registry, NO_GIT_TRACKER);

		expect(linked).toEqual([]);
		expect(parseErrors).toEqual([{
			path: root,
			message: `link walk failed: Could not walk the links of ${toForwardSlash(SKILL_MD)} (EACCES): ${toForwardSlash(root)}`,
			unreadable: true,
		}]);
		expect(vi.mocked(walkLinkGraph).mock.results.at(-1)).toMatchObject({ type: 'throw', value: { code: FS_FAULT_CODE, side: 'source' } });
	});
});

describe('a SKILL.md the registry crawl could not read', () => {
	const suite = setupAsyncTempDirSuite('extract-skill-unread');

	beforeAll(suite.beforeAll);
	afterAll(suite.afterAll);
	beforeEach(suite.beforeEach);

	const extract = (skillPath: string) => extractClaudeSkillInventory(skillPath, { dispatcher: undefined, gitTrackerSource: NO_GIT_TRACKER });

	it('is an unreadable row on the skill when the crawl cannot read what the frontmatter read could', async () => {
		const { root, skillPath } = linkedSkill(suite.getTempDir());
		const session = installFaultFs({ within: root, faults: [{ op: 'open', path: (path) => path === skillPath, errno: 'EACCES', nth: 2 }] });
		let inv: Awaited<ReturnType<typeof extract>>;
		try {
			inv = await extract(skillPath);
		} finally {
			session.restore();
		}

		expect(session.fired).toHaveLength(1);
		expect(inv.files.linked).toEqual([]);
		expect(inv.parseErrors).toEqual([{ path: skillPath, message: expect.stringContaining('EACCES'), unreadable: true }]);
	});

	it('is still walked when the OS will not resolve the project root', async () => {
		const { root, skillPath } = linkedSkill(suite.getTempDir());
		// The first two times it is asked: by the crawl, and by the registry, which settles its root once.
		const refused = { op: 'realpath', path: (path: string) => path === root, errno: 'EACCES', nth: 1 } as const;
		const session = installFaultFs({ within: root, faults: [refused, { ...refused }] });
		let inv: Awaited<ReturnType<typeof extract>>;
		try {
			inv = await extract(skillPath);
		} finally {
			session.restore();
		}

		expect(session.fired).toHaveLength(2);
		expect(inv.manifest.name).toBe('one');
		expect(inv.files.linked).toEqual([safePath.join(root, 'skills', 'one', REFERENCE_FILENAME)]);
		expect(inv.parseErrors).toEqual([]);

		// The same skill, nothing refused: its link, and no row.
		const clean = await extract(skillPath);
		expect(clean.files.linked).toEqual([safePath.join(root, 'skills', 'one', REFERENCE_FILENAME)]);
		expect(clean.parseErrors).toEqual([]);
	});

	it.skipIf(CANNOT_DENY_READS)('is one row when the frontmatter read met the same refusal', async () => {
		const { skillPath } = linkedSkill(suite.getTempDir());
		chmodSync(skillPath, 0o000);

		const { parseErrors } = await extract(skillPath);

		expect(parseErrors).toEqual([{ path: skillPath, message: expect.stringContaining('EACCES'), unreadable: true }]);
	});
});

describe('a linked document whose parse the registry refused', () => {
	const suite = setupAsyncTempDirSuite('extract-skill-parse-refused');
	let root = '';

	beforeAll(async () => {
		await suite.beforeAll();
		await suite.beforeEach();
		root = safePath.join(suite.getTempDir(), 'refused');
		writeRepoFile(root, SKILL_FILENAME, DIVERGENT_SKILL_MD.replace(`[Late note](./${LATE_NOTE_FILENAME})\n`, ''));
		writeRepoFile(root, REFERENCE_FILENAME, overOutputRowsMarkdown(SKILL_FILENAME));
		writeRepoFile(root, IGNORED_NOTE_FILENAME, '# note\n');
		resetProjectRootCaches();
	});

	afterAll(suite.afterAll);

	it('records a parse-error row naming the file and its refusal code', async () => {
		const projectRoot = findProjectRoot(root) ?? root;
		const registry = new ResourceRegistry({ baseDir: projectRoot });
		await registry.addResources([SKILL_FILENAME, REFERENCE_FILENAME, IGNORED_NOTE_FILENAME].map((name) => safePath.join(root, name)));
		registry.resolveLinks();
		const refusedPath = safePath.join(root, REFERENCE_FILENAME);
		// The fixture breaches only where it means to: the SKILL.md itself is admitted.
		expect(registry.getParseRefusedResources().map((entry) => entry.filePath)).toEqual([refusedPath]);

		const { parseErrors } = await extractWith(safePath.join(root, SKILL_FILENAME), registry, NO_GIT_TRACKER);

		expect(parseErrors).toEqual([
			{ path: refusedPath, message: expect.stringContaining('outputRows') as unknown, parseRefused: 'RESOURCE_PARSE_LIMIT_EXCEEDED' },
		]);
	});
});

describe('crawlSkillLinkRegistry crawl-timing', () => {
	const suite = setupAsyncTempDirSuite('extract-skill-timing');
	let timedRoot = '';

	beforeAll(async () => {
		await suite.beforeAll();
		await suite.beforeEach();
		timedRoot = safePath.join(suite.getTempDir(), 'repo');
		writeRepoFile(timedRoot, SKILL_FILENAME, DIVERGENT_SKILL_MD);
		writeRepoFile(timedRoot, REFERENCE_FILENAME, REFERENCE_BODY);
		writeRepoFile(timedRoot, LATE_NOTE_FILENAME, '# late\n');
		stageRepo(timedRoot);
	});

	afterAll(suite.afterAll);

	it('charges its own enumeration, which sits outside the registry class', async () => {
		__setCrawlTimingForTest(safePath.join(suite.getTempDir(), 'timing'));
		try {
			const registry = await crawlSkillLinkRegistry(timedRoot);
			const snapshot = __readCrawlTimingSnapshot();
			const rowFor = (id: string): number =>
				snapshot.entries.find(
					entry => entry.contributorId === id && entry.pass === CRAWL_PASS_INSIDE,
				)?.calls ?? 0;

			// Once per crawl, not once per file — the same accounting unit the
			// class files under this id, which is why they share it.
			expect(rowFor(CRAWL_REGISTRY_ENUMERATE_ID)).toBe(1);
			// And admission files its own row, so the enumeration bracket did not
			// swallow the phase after it. Also once per crawl: admission is charged
			// per `addResources` CALL, because the lane fans out and summing
			// overlapping per-file brackets would over-count the wall clock.
			expect(rowFor(CRAWL_REGISTRY_ADMIT_ID)).toBe(1);
			expect(registry.size()).toBeGreaterThan(1);
		} finally {
			__setCrawlTimingForTest(null);
		}
	});

	it('files it on the incumbent arm, which is the arm that builds this registry', async () => {
		__setCrawlTimingForTest(safePath.join(suite.getTempDir(), 'timing-stratum'));
		try {
			await crawlSkillLinkRegistry(timedRoot);
			const enumeration = __readCrawlTimingSnapshot().entries.find(
				entry => entry.contributorId === CRAWL_REGISTRY_ENUMERATE_ID,
			);

			// `recordRegistryPass` inherits the stratum rather than naming one, so
			// this row would follow a projection contributor if one ever called
			// here. Outside a contributor it falls back to the walker's arm, which
			// is where this route's work actually belongs.
			expect(enumeration?.stratum).toBe('crawl');
		} finally {
			__setCrawlTimingForTest(null);
		}
	});
});
