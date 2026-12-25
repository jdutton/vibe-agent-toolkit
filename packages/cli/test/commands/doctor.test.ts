/**
 * Unit tests for doctor command
 */

import { existsSync, readFileSync } from 'node:fs';

import { VatError } from '@vibe-agent-toolkit/utils';
import { ASSET_REFERENCE_UNREADABLE_CODE, resolveAssetReference } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  countByOutcome,
  formatDoctorSummary,
  renderDoctorBlock,
  renderDoctorText,
  selectDisplayChecks,
} from '../../src/commands/doctor-render.js';
import type { DoctorCheckResult } from '../../src/commands/doctor-schema.js';
import {
  checkCliBuildSync,
  checkConfigFile,
  checkConfigValid,
  checkGitInstalled,
  checkGitRepository,
  checkNodeVersion,
  checkVatVersion,
  doctorReport,
  readOwnManifest,
} from '../../src/commands/doctor.js';
import { errno } from '../helpers/refusal-doubles.js';
import {
  assertCheck,
  assertCheckFailed,
  assertCheckPassed,
  assertCheckSkipped,
  assertCheckUndetermined,
  mockDoctorConfig,
  mockDoctorEnvironment,
  mockDoctorFileSystem,
  restoreProcessVersion,
} from '../helpers/vat-doctor-test-helpers.js';

// Mock modules before importing
vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
}));
vi.mock('@vibe-agent-toolkit/utils/process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    getToolVersion: vi.fn(),
  };
});
vi.mock('@vibe-agent-toolkit/utils/git', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runGit: vi.fn(),
}));
vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));
vi.mock('@vibe-agent-toolkit/utils/io', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  // doctor's presence probes go through utils' link-following; in this fake filesystem they answer
  // from the same `existsSync` script as every other presence question the tests stage.
  const fakeFs = await import('node:fs');
  const { dirname } = await import('node:path');
  const readFake = (path: string): string => fakeFs.readFileSync(path) as unknown as string;
  return {
    ...actual,
    outside: { ...(actual['outside'] as Record<string, unknown>), readFileSync: (_purpose: string, path: string) => Buffer.from(readFake(path)) },
    readTextContentSync: (path: string) => ({ text: readFake(path) }),
    resolveAssetReference: vi.fn(actual['resolveAssetReference'] as (...args: unknown[]) => unknown),
    followedKindSync: vi.fn((path: string) => (fakeFs.existsSync(path) ? 'directory' : 'absent')),
    pathPresent: vi.fn((path: string) => fakeFs.existsSync(path)),
    // The schema loader takes the base directory's real path to strip it from messages; this
    // fake filesystem has no links, so every path is its own real path.
    realpathNativeSync: vi.fn((path: string) => path),
    // The config walk-up probes each level through utils' own link-chain walk, which this fake
    // filesystem cannot answer: it climbs the same `existsSync` script instead.
    findConfigFile: vi.fn((start: string): string | null => {
      for (let dir = start; ; dir = dirname(dir)) {
        const candidate = `${dir}/vibe-agent-toolkit.config.yaml`;
        if (fakeFs.existsSync(candidate)) return candidate;
        if (dirname(dir) === dir) return null;
      }
    }),
  };
});
vi.mock('../../src/utils/config-loader.js', () => ({
  loadConfig: vi.fn(),
}));

// Constants
const CHECK_NODE_VERSION = 'Node.js version';
const CHECK_CONFIG_VALID = 'Configuration valid';
const CHECK_VAT_VERSION = 'vat version';
const CHECK_CLI_BUILD = 'CLI build status';
const CLI_PACKAGE_NAME = '@vibe-agent-toolkit/cli';
const UNREADABLE = 'EACCES: permission denied';
/** What the OS actually throws for a refused read: a message AND an errno. */
const refusedRead = (): never => {
  throw errno('EACCES', UNREADABLE);
};
/** A throw with no errno is not the filesystem talking — it is a defect. */
const DEFECT = 'TypeError: not the filesystem';
const ADVISORY_CHECK = 'p3-advisory';
const UNINSTALLED_SCHEMA = '@no-such-scope/no-such-package/schema.json';
const CANNOT_READ_MANIFEST = 'Cannot read the CLI manifest';

/** `checkConfigValid` over one collection schema whose resolution throws `error`, cleaned up after. */
async function checkWithSchemaResolutionThrowing(error: Error): Promise<DoctorCheckResult> {
  mockDoctorFileSystem({ configExists: true });
  const cleanup = await mockDoctorConfig({
    config: { resources: { collections: { docs: { validation: { frontmatterSchema: UNINSTALLED_SCHEMA } } } } },
  });
  vi.mocked(resolveAssetReference).mockImplementationOnce(() => {
    throw error;
  });
  try {
    return checkConfigValid(process.cwd());
  } finally {
    cleanup();
  }
}

describe('doctor command - unit tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // `vi.clearAllMocks()` does not undo an `Object.defineProperty`, so a stubbed
  // `process.version` would otherwise leak into every later test in this file.
  afterEach(() => {
    restoreProcessVersion();
  });

  describe('checkNodeVersion', () => {
    /*
     * The manifest is filesystem content, and `checkNodeVersion` derives the
     * required range from it — so these tests need the fs mock as well as the
     * environment one. Without it the check correctly reports a manifest that
     * declares no floor, which is a different failure from the one under test.
     */
    beforeEach(async () => {
      mockDoctorFileSystem();
    });

    it('passes on the declared floor itself', async () => {
      await mockDoctorEnvironment({ nodeVersion: 'v22.16.0' });

      const result = checkNodeVersion(readOwnManifest());

      assertCheckPassed(result, CHECK_NODE_VERSION, 'v22.16.0');
      assertCheckPassed(result, CHECK_NODE_VERSION, 'meets requirement');
    });

    it('passes above the floor', async () => {
      await mockDoctorEnvironment({ nodeVersion: 'v24.13.1' });

      const result = checkNodeVersion(readOwnManifest());

      assertCheckPassed(result, CHECK_NODE_VERSION, 'v24.13.1');
    });

    /*
     * ⭐ The first three rows are the point. The boundary is a MINOR —
     * `StatementSync.columns()` is absent from 22.15.1 and present in 22.16.0,
     * and `node:sqlite` itself is absent from 22.12.0 — so the old `major >= 20`
     * test could not see the difference between the only two versions that
     * matter, and reported BOTH `v22.0.0` and `v20.0.0` as healthy environments
     * in which `vat resources query|check` cannot run at all. A doctor that
     * green-lights an environment the toolkit cannot run in is worse than no
     * doctor: it ends the user's investigation at exactly the wrong moment.
     */
    it.each([
      ['v22.15.1', 'the last release below the floor, where StatementSync.columns() is absent'],
      ['v22.12.0', 'below the floor, where node:sqlite is still absent'],
      ['v22.0.0', 'the version the old major-only check called healthy'],
      ['v20.0.0', 'two majors below the floor'],
    ])('fails on %s — %s', async (nodeVersion) => {
      await mockDoctorEnvironment({ nodeVersion });

      const result = checkNodeVersion(readOwnManifest());

      assertCheckFailed(result, CHECK_NODE_VERSION, 'does not satisfy', 'https://nodejs.org');
    });

    /*
     * ⭐ WHICH Node is being checked, which no other test here can see.
     *
     * `checkNodeVersion` must read `process.version` — the interpreter running VAT — and
     * NOT a spawned `node --version`. Under any version manager or shim (Volta, asdf,
     * corepack, an IDE terminal, `npx --node-version`) those differ, and asking PATH gave
     * all three wrong answers: it failed a healthy environment, PASSED one that cannot run
     * `vat resources query|check`, and reported "Not detected" from inside a Node process.
     *
     * This test drives them APART on purpose: `process.version` is below the floor while
     * the spawned `node` reports a version above it. A check that consults PATH passes and
     * fails this test. The suite could not previously express this, because it supplied the
     * Node version through the very function the check should not be calling.
     */
    it('reads the running interpreter, not a spawned node from PATH', async () => {
      await mockDoctorEnvironment({ nodeVersion: 'v22.12.0' });
      const { getToolVersion } = await import('@vibe-agent-toolkit/utils/process');
      vi.mocked(getToolVersion).mockImplementation((toolName: string) =>
        toolName === 'node' ? 'v24.13.1' : null,
      );

      const result = checkNodeVersion(readOwnManifest());

      assertCheckFailed(result, CHECK_NODE_VERSION, 'does not satisfy', 'https://nodejs.org');
      // The floor-failing version is the one the RUNNING interpreter reports...
      expect(result.message).toContain('v22.12.0');
      // ...and never the one PATH would have supplied.
      expect(result.message).not.toContain('v24.13.1');
      expect(getToolVersion).not.toHaveBeenCalledWith('node');
    });

    it('reports an unreadable manifest as undetermined, not as one declaring no floor', async () => {
      // This module's own doctrine: a file that cannot be read means nothing was verified.
      // Collapsing it into `fail` told the user their manifest was incomplete and to
      // reinstall — the wrong diagnosis and the wrong remedy.
      mockDoctorFileSystem();
      await mockDoctorEnvironment({ nodeVersion: 'v24.13.1' });
      vi.mocked(readFileSync).mockImplementation(refusedRead);

      const result = checkNodeVersion(readOwnManifest());

      expect(result.outcome).toBe('undetermined');
      expect(result.message).toContain(CANNOT_READ_MANIFEST);
    });

    it('reports a manifest that is not JSON as undetermined, not as one declaring no floor', async () => {
      mockDoctorFileSystem();
      await mockDoctorEnvironment({ nodeVersion: 'v24.13.1' });
      vi.mocked(readFileSync).mockReturnValue('{ not json');

      const result = checkNodeVersion(readOwnManifest());

      expect(result.outcome).toBe('undetermined');
      expect(result.message).toContain(CANNOT_READ_MANIFEST);
    });

    it('does not file a defect in the read as an unreadable manifest', async () => {
      // "Unreadable" is the filesystem's answer. A throw with no errno is ours,
      // and dressing it as a permissions problem sends the user to chmod.
      mockDoctorFileSystem();
      await mockDoctorEnvironment({ nodeVersion: 'v24.13.1' });
      vi.mocked(readFileSync).mockImplementation(() => {
        throw new TypeError(DEFECT);
      });

      const result = checkNodeVersion(readOwnManifest());

      expect(result.outcome).toBe('fail');
      expect(result.message).toContain(DEFECT);
      expect(result.message).not.toContain(CANNOT_READ_MANIFEST);
    });

    it('reports a manifest that declares no floor, rather than guessing one', async () => {
      mockDoctorFileSystem({ nodeEngines: null });
      await mockDoctorEnvironment({ nodeVersion: 'v24.13.1' });

      const result = checkNodeVersion(readOwnManifest());

      assertCheckFailed(
        result,
        CHECK_NODE_VERSION,
        'declares no engines.node',
        'Reinstall',
      );
    });

    /*
     * There is deliberately no "Node not detected" test any more. That branch existed only
     * because the check spawned `node` from PATH, where absence is possible. `process.version`
     * is always present in a running Node process, so a test for its absence would assert a
     * state that cannot occur — and the branch itself was one of the three wrong answers.
     */
  });

  describe('checkGitInstalled', () => {
    it('passes when git is installed', async () => {
      await mockDoctorEnvironment({ gitVersion: 'git version 2.43.0' });

      const result = checkGitInstalled();

      assertCheckPassed(result, 'Git installed', '2.43.0');
    });

    it.each([
      ['is not installed', null],
      ['ends with 0 and prints no version', ''],
    ])('fails when git %s', async (_why, gitVersion) => {
      await mockDoctorEnvironment({ gitVersion });

      const result = checkGitInstalled();

      assertCheckFailed(
        result,
        'Git installed',
        'not installed',
        'https://git-scm.com',
      );
    });
  });

  describe('checkGitRepository', () => {
    it('passes when in git repository', async () => {
      await mockDoctorEnvironment();
      vi.mocked(existsSync).mockReturnValue(true); // .git exists

      const result = checkGitRepository(process.cwd());

      assertCheckPassed(result, 'Git repository', 'git repository');
    });

    it('fails when not in git repository', async () => {
      await mockDoctorEnvironment();
      vi.mocked(existsSync).mockReturnValue(false); // No .git

      const result = checkGitRepository(process.cwd());

      assertCheckFailed(
        result,
        'Git repository',
        'not a git repository',
        'git init',
      );
    });
  });

  describe('checkConfigFile', () => {
    it('passes when config exists', async () => {
      mockDoctorFileSystem({ configExists: true });

      const result = checkConfigFile(process.cwd());

      assertCheckPassed(result, 'Configuration file', 'Found');
    });

    it('fails when config not found', async () => {
      mockDoctorFileSystem({ configExists: false });

      const result = checkConfigFile(process.cwd());

      assertCheckFailed(
        result,
        'Configuration file',
        'not found',
        'vibe-agent-toolkit.config.yaml',
      );
    });
  });

  describe('checkConfigValid', () => {
    it('passes when config is valid', async () => {
      mockDoctorFileSystem({ configExists: true });
      const cleanup = await mockDoctorConfig({ valid: true });

      const result = checkConfigValid(process.cwd());

      assertCheckPassed(result, CHECK_CONFIG_VALID, 'valid');
      cleanup();
    });

    it('fails when config has errors', async () => {
      mockDoctorFileSystem({ configExists: true });
      const cleanup = await mockDoctorConfig({
        valid: false,
        errors: ['YAML syntax error'],
      });

      const result = checkConfigValid(process.cwd());

      assertCheckFailed(
        result,
        CHECK_CONFIG_VALID,
        'errors',
        'Fix YAML syntax',
      );
      cleanup();
    });

    it('fails when config not found', async () => {
      mockDoctorFileSystem({ configExists: false });

      const result = checkConfigValid(process.cwd());

      assertCheckFailed(
        result,
        CHECK_CONFIG_VALID,
        'not found',
        'Create vibe-agent-toolkit.config.yaml',
      );
    });

    it('reports a schema behind an uninstalled package as missing', async () => {
      mockDoctorFileSystem({ configExists: true });
      const cleanup = await mockDoctorConfig({
        config: { resources: { collections: { docs: { validation: { frontmatterSchema: UNINSTALLED_SCHEMA } } } } },
      });

      const result = checkConfigValid(process.cwd());

      assertCheckFailed(result, CHECK_CONFIG_VALID, `Missing: ${UNINSTALLED_SCHEMA}`, 'Create missing schema files');
      cleanup();
    });

    it('does not file a defect in schema resolution as a missing schema', async () => {
      // "Missing" is what resolution says when the package or subpath is not
      // there. Anything else the resolver throws is reported as what it is.
      const result = await checkWithSchemaResolutionThrowing(new TypeError(DEFECT));

      assertCheckFailed(result, CHECK_CONFIG_VALID, DEFECT, 'Fix YAML syntax');
      expect(result.message).not.toContain('Missing:');
    });

    it('reports a schema behind a package Node cannot read as unreadable, not missing', async () => {
      const result = await checkWithSchemaResolutionThrowing(
        new VatError(ASSET_REFERENCE_UNREADABLE_CODE, 'its package is installed but Node cannot read it'),
      );

      assertCheckFailed(result, CHECK_CONFIG_VALID, `Unreadable: ${UNINSTALLED_SCHEMA}`, 'reinstall');
      expect(result.message).not.toContain('Missing:');
    });
  });

  describe('checkVatVersion', () => {
    it('shows up to date when current equals latest', async () => {
      mockDoctorFileSystem({ packageVersion: '0.1.0' });
      const versionChecker = {
        fetchLatestVersion: vi.fn().mockResolvedValue('0.1.0'),
      };

      const result = await checkVatVersion(readOwnManifest(), versionChecker);

      assertCheckPassed(result, CHECK_VAT_VERSION, 'up to date');
      expect(versionChecker.fetchLatestVersion).toHaveBeenCalled();
    });

    it('shows advisory when update available', async () => {
      mockDoctorFileSystem({ packageVersion: '0.1.0' });
      const versionChecker = {
        fetchLatestVersion: vi.fn().mockResolvedValue('0.2.0'),
      };

      const result = await checkVatVersion(readOwnManifest(), versionChecker);

      assertCheck(result, CHECK_VAT_VERSION, {
        outcome: 'pass', // Advisory only
        messageContains: ['0.1.0', '0.2.0', 'available'],
        suggestionContains: 'npm install -g',
      });
    });

    it('shows ahead when current is newer', async () => {
      mockDoctorFileSystem({ packageVersion: '0.3.0' });
      const versionChecker = {
        fetchLatestVersion: vi.fn().mockResolvedValue('0.2.0'),
      };

      const result = await checkVatVersion(readOwnManifest(), versionChecker);

      assertCheck(result, CHECK_VAT_VERSION, {
        outcome: 'pass',
        messageContains: ['0.3.0', 'ahead'],
      });
    });

    it('reports UNDETERMINED (not pass) when npm is unreachable', async () => {
      mockDoctorFileSystem({ packageVersion: '0.1.0' });
      const versionChecker = {
        fetchLatestVersion: vi.fn().mockRejectedValue(new Error('Network error')),
      };

      const result = await checkVatVersion(readOwnManifest(), versionChecker);

      assertCheckUndetermined(result, CHECK_VAT_VERSION, 'Unable to check');
    });

    it('reports UNDETERMINED when the local version cannot be read', async () => {
      vi.mocked(readFileSync).mockImplementation((): string => {
        throw new Error(UNREADABLE);
      });
      const versionChecker = {
        fetchLatestVersion: vi.fn().mockResolvedValue('0.2.0'),
      };

      const result = await checkVatVersion(readOwnManifest(), versionChecker);

      assertCheckUndetermined(result, CHECK_VAT_VERSION, 'Unable to determine version');
    });
  });

  describe('checkCliBuildSync', () => {
    const FAKE_PROJECT_ROOT = '/fake/project/root';

    it('passes when CLI version matches source', async () => {
      mockDoctorFileSystem({
        isVatSourceTree: true,
        packageVersion: '0.1.0',
      });

      const result = checkCliBuildSync(readOwnManifest(), FAKE_PROJECT_ROOT);

      assertCheckPassed(result, CHECK_CLI_BUILD, 'up to date');
    });

    it('fails when CLI is stale', async () => {
      mockDoctorFileSystem({ isVatSourceTree: true, packageVersion: '0.2.0' });

      const result = checkCliBuildSync({ manifest: { name: CLI_PACKAGE_NAME, version: '0.1.0' } }, FAKE_PROJECT_ROOT);

      assertCheckFailed(
        result,
        CHECK_CLI_BUILD,
        'stale',
        'bun run build'
      );
    });

    it('skips when not in VAT source tree', async () => {
      mockDoctorFileSystem({ isVatSourceTree: false });

      const result = checkCliBuildSync(readOwnManifest(), FAKE_PROJECT_ROOT);

      assertCheckSkipped(result, CHECK_CLI_BUILD, 'not in VAT source tree');
    });

    it('skips outside the source tree even when its own manifest cannot be read', () => {
      mockDoctorFileSystem({ isVatSourceTree: false });

      assertCheckSkipped(checkCliBuildSync({ error: new Error(UNREADABLE) }, FAKE_PROJECT_ROOT), CHECK_CLI_BUILD, 'not in VAT source tree');
    });

    it('skips when projectRoot is null', () => {
      const result = checkCliBuildSync(readOwnManifest(), null);

      assertCheckSkipped(result, CHECK_CLI_BUILD, 'no project root');
    });

    it('reports UNDETERMINED (not pass) when the version files cannot be read', async () => {
      // In the VAT source tree, but the running CLI's own package.json could not be read: the build
      // may or may not be stale and we cannot tell. "Could not tell" must not
      // render as a passing check.
      mockDoctorFileSystem({ isVatSourceTree: true });

      const result = checkCliBuildSync({ error: new Error(UNREADABLE) }, FAKE_PROJECT_ROOT);

      assertCheckUndetermined(result, CHECK_CLI_BUILD, 'Could not determine build status');
    });

    it('reports UNDETERMINED when source-tree membership itself cannot be determined', async () => {
      // The `.../packages/cli/package.json` probe exists but is unreadable:
      // we cannot tell whether this is the VAT source tree, which is NOT the
      // same answer as "it is not the VAT source tree".
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockImplementation(refusedRead);

      const result = checkCliBuildSync(readOwnManifest(), FAKE_PROJECT_ROOT);

      assertCheckUndetermined(result, CHECK_CLI_BUILD, 'Could not determine');
      // The reason travels with the verdict: "unreadable" alone sends the user
      // looking, and the errno is the thing they would be looking for.
      expect(result.message).toContain(UNREADABLE);
    });

    it('skips (not-the-source-tree) when the probe vanished between the existence check and the read', async () => {
      // The only throw that means "no such file" is the file not being there.
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockImplementation(() => {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      });

      const result = checkCliBuildSync(readOwnManifest(), FAKE_PROJECT_ROOT);

      assertCheckSkipped(result, CHECK_CLI_BUILD, 'not in VAT source tree');
    });

    it('names the defect when the probe read throws something that is not the filesystem', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockImplementation(() => {
        throw new TypeError(DEFECT);
      });

      const result = checkCliBuildSync(readOwnManifest(), FAKE_PROJECT_ROOT);

      assertCheckUndetermined(result, CHECK_CLI_BUILD, DEFECT);
    });
  });

  describe('outcome accounting (the rendered list must match the count)', () => {
    const check = (
      name: string,
      outcome: DoctorCheckResult['outcome'],
      suggestion?: string,
    ): DoctorCheckResult => ({
      name,
      outcome,
      message: `${name} message`,
      ...(suggestion === undefined ? {} : { suggestion }),
    });

    const MIXED: DoctorCheckResult[] = [
      check('p1', 'pass'),
      check('p2', 'pass'),
      check(ADVISORY_CHECK, 'pass', 'upgrade something'),
      check('f1', 'fail', 'fix it'),
      check('u1', 'undetermined'),
      check('s1', 'skipped'),
    ];

    it('counts every outcome bucket', () => {
      expect(countByOutcome(MIXED)).toEqual({
        pass: 3,
        fail: 1,
        undetermined: 1,
        skipped: 1,
      });
    });

    it('counts sum to the number of checks', () => {
      const counts = countByOutcome(MIXED);
      const sum = counts.pass + counts.fail + counts.undetermined + counts.skipped;
      expect(sum).toBe(MIXED.length);
    });

    it('verbose display shows every check', () => {
      expect(selectDisplayChecks(MIXED, true).map(c => c.name)).toEqual([
        'p1',
        'p2',
        ADVISORY_CHECK,
        'f1',
        'u1',
        's1',
      ]);
    });

    it('concise display keeps failures, undetermined, and advisories', () => {
      expect(selectDisplayChecks(MIXED, false).map(c => c.name)).toEqual([
        ADVISORY_CHECK,
        'f1',
        'u1',
      ]);
    });

    it('summary states how many checks it hid, so the count cannot contradict the list', () => {
      const displayed = selectDisplayChecks(MIXED, false);
      const summary = formatDoctorSummary(countByOutcome(MIXED), displayed.length).join('\n');

      expect(summary).toContain('6 checks');
      expect(summary).toContain('3 passed');
      expect(summary).toContain('1 failed');
      expect(summary).toContain('1 undetermined');
      expect(summary).toContain('1 skipped');
      // 6 checks, 3 rendered → the reader is told about the other 3.
      expect(summary).toContain('3 not shown');
    });

    it('does not claim hidden checks when every check is rendered', () => {
      const displayed = selectDisplayChecks(MIXED, true);
      const summary = formatDoctorSummary(countByOutcome(MIXED), displayed.length).join('\n');

      expect(summary).not.toContain('not shown');
    });

    it('an all-passing concise run says every check is hidden rather than showing none silently', () => {
      const allPass = [check('a', 'pass'), check('b', 'pass')];
      const displayed = selectDisplayChecks(allPass, false);
      const summary = formatDoctorSummary(countByOutcome(allPass), displayed.length).join('\n');

      expect(displayed).toEqual([]);
      expect(summary).toContain('2 checks');
      expect(summary).toContain('2 not shown');
    });

    it('never reports an undetermined check as healthy', () => {
      const counts = countByOutcome([check('u', 'undetermined'), check('p', 'pass')]);
      const summary = formatDoctorSummary(counts, 2).join('\n');

      expect(summary).not.toContain('All checks passed');
      expect(summary).toContain('could not be determined');
    });

    it('says all checks passed only when they all actually passed', () => {
      const counts = countByOutcome([check('a', 'pass'), check('b', 'pass')]);
      const summary = formatDoctorSummary(counts, 2).join('\n');

      expect(summary).toContain('All checks passed');
    });
  });

  describe('the published report', () => {
    const CONTEXT = { currentDir: '/work/sub', projectRoot: '/work', configPath: '/work/vibe-agent-toolkit.config.yaml' };
    const CHECKS: DoctorCheckResult[] = [
      { name: 'ok', outcome: 'pass', message: 'fine' },
      { name: 'bad', outcome: 'fail', message: 'broken', suggestion: 'mend it' },
      { name: 'unsure', outcome: 'undetermined', message: 'no answer' },
      { name: 'n/a', outcome: 'skipped', message: 'does not apply' },
    ];

    it('is one row per check, a finding per failed or undetermined one, examined the checks run', () => {
      const report = doctorReport({ checks: CHECKS, projectContext: CONTEXT });

      expect(report.status).toBe('findings');
      expect(report.examined).toBe(CHECKS.length);
      expect(report.data).toEqual({ currentDir: '/work/sub', projectRoot: '/work', configPath: CONTEXT.configPath, checks: CHECKS });
      expect(report.findings).toEqual([
        { code: 'DOCTOR_CHECK_FAILED', severity: 'error', message: 'bad: broken', fix: 'mend it' },
        { code: 'DOCTOR_CHECK_WARNED', severity: 'warning', message: 'unsure: no answer' },
      ]);
      expect(report.gate).toEqual({ strict: false });
    });

    it('is ok with no finding when every check passed or did not apply', () => {
      const report = doctorReport({ checks: [CHECKS[0], CHECKS[3]].filter((c) => c !== undefined), projectContext: CONTEXT });

      expect(report.status).toBe('ok');
      expect(report.findings).toEqual([]);
    });

    it('renders the block with the project context when run below the root, verbose or concise', () => {
      const data = doctorReport({ checks: CHECKS, projectContext: CONTEXT }).data;

      const concise = renderDoctorBlock(data, false);
      expect(concise).toContain('📍 Project Context');
      expect(concise).toContain('Current directory: /work/sub');
      expect(concise).toContain('❌ bad');
      expect(concise).not.toContain('✅ ok');
      expect(concise).toContain('2 not shown');
      expect(renderDoctorBlock({ ...data, currentDir: '/work' }, true)).not.toContain('📍 Project Context');
    });

    it('renders --format text from the document alone, never from the process working directory', () => {
      // process.cwd() is not /work/sub: the context block comes from data.currentDir.
      const report = doctorReport({ checks: CHECKS, projectContext: CONTEXT });

      const text = renderDoctorText(report);
      expect(text).toContain('Current directory: /work/sub');
      expect(text).toContain('✅ ok');
    });

    it('renders a refusal as its one error line under --format text', () => {
      const text = renderDoctorText({
        status: 'error',
        error: { code: 'INTERNAL_ERROR', message: 'boom' },
        gate: { strict: false },
        summary: { errors: 0, warnings: 0, info: 0 },
        examined: 0,
        findings: [],
        data: null,
      });

      expect(text).toBe('error: boom [INTERNAL_ERROR]\n');
    });
  });
});
