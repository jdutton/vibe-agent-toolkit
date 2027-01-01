/**
 * The checks phase with a FAULTY child, and with a child rooted somewhere other than where it runs.
 *
 * Each fault is injected into the child alone by a test-only preload (see
 * `test-helpers/checks-phase.ts`): it exits before publishing, writes more than its report to its
 * stdout, exits against its own report, or refuses a config only it reads. The nested-project cases
 * pin the root operand the supervisor hands the child.
 *
 * The stray lines and the contradicting child under `vat validate` are the checks overlap's
 * same-build differential: `validate-checks-overlap-faults.system.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { cleanupTestTempDir, fs, safePath } from './test-common.js';
import {
  checkNames,
  checksPhase,
  expectStrayOnStderr,
  MD_ROWS,
  preload,
  type Run,
  RUN_INTEGRITY,
  STRAY_PRELOAD,
  TXT_ROWS,
  vat,
  writeConfig,
} from './test-helpers/checks-phase.js';
import { createMarkdownGitFixture } from './test-helpers/index.js';
import { killStillRunning, startVat } from './test-helpers/live-vat.js';

// ⛔ Disposal paths: every `vat` process (and its checks child) inherits the scratch TMPDIR.
const scratch = useScratchTmpdir('vat-scratch-validate-checks-faults-');

let projectDir: string;

/** The `NODE_OPTIONS` of a child that writes stray lines to its stdout and carries `fault` too. */
const strayAnd = (...faults: readonly string[]): NodeJS.ProcessEnv =>
  ({ NODE_OPTIONS: [STRAY_PRELOAD, ...faults].map(preload).join(' ') });

describe('vat validate — the checks phase, a faulty child', () => {
  beforeAll(() => {
    projectDir = createMarkdownGitFixture('vat-validate-checks-faults-');
  });

  afterAll(() => {
    cleanupTestTempDir(projectDir);
  });

  it('a child that writes only something else before population published nothing: a phase error, the text on stderr (exit 2)', () => {
    writeConfig(projectDir, [['quick', TXT_ROWS]]);

    const run = vat(projectDir, ['validate'], strayAnd('child-only-exit-at-start.mjs'));

    expect(run.status).toBe(2);
    expect(run.error?.code).toBe('RUN_INCOMPLETE');
    const phase = checksPhase(run);
    expect(phase.status).toBe('error');
    expectStrayOnStderr(run);
    // ITS ending, not any other way to reach RUN_INCOMPLETE: a child that exited 0 having published
    // nothing, before it had even reported starting.
    expect(phase.error?.message).toContain('the child process exited 0 and published no report at all');
    expect(phase.error?.message).toContain('before the child process had finished starting');
  });

  it('standalone, such text with nobody left to read stderr: the report is published, on its own exit code', async () => {
    writeConfig(projectDir, [['quick', TXT_ROWS]]);

    const running = startVat(projectDir, ['resources', 'check'], { nodeOptions: [preload(STRAY_PRELOAD)], env: {} });
    running.process.stderr?.destroy();
    const ending = await running.ended.finally(() => { killStillRunning(running, undefined); });

    expect(checkNames(ending.document['data'] as Record<string, unknown>)).toContain('quick');
    expect(ending.code).toBe(0);
  });

  it('standalone, such text beside a report its exit contradicts: the contradiction, never a pass (exit 1)', () => {
    writeConfig(projectDir, [['quick', TXT_ROWS]]);

    const run = vat(projectDir, ['resources', 'check'], strayAnd('child-only-exit-disagrees.mjs'));

    expect(run.status, run.stderr).toBe(1);
    expect(run.findings.some((f) => f.code === RUN_INTEGRITY && f.message.includes('verdict is exit 0, and then exited 3'))).toBe(true);
    expectStrayOnStderr(run);
  });

  /**
   * The exit table's "the child published a refusal before populating" row: the phase is an error
   * carrying the CHILD's code, and the run is RUN_INCOMPLETE (2). Never a pass and never a finding —
   * a child that refused its config checked nothing.
   *
   * 🔑 It is also where `vat validate --debug` is observed reaching the CHILD: under `--debug` a
   * refusal prints the stack of its throw site, and the frame naming `runChecksHere` exists only in
   * the child — the parent never runs the checks. Without `--debug` the child prints no stack.
   */
  it.each([false, true])('a child that refuses its own config is a phase error carrying its code (exit 2; --debug=%s)', (debug) => {
    writeConfig(projectDir, [['quick', TXT_ROWS]]);
    const broken = safePath.join(scratch(), 'child.config.yaml');
    fs.writeFileSync(broken, 'resources: [unterminated\n', 'utf-8');

    const run = vat(projectDir, debug ? ['validate', '--debug'] : ['validate'], {
      NODE_OPTIONS: preload('child-only-config.mjs'),
      TEST_CHILD_ONLY_CONFIG: broken,
    });

    expect(run.stderr.includes(' at runChecksHere ('), run.stderr).toBe(debug);

    expect(run.status, run.stderr).toBe(2);
    expect(run.error?.code).toBe('RUN_INCOMPLETE');
    expect(checksPhase(run).status).toBe('error');
    expect(checksPhase(run).error?.code).toBe('CONFIG_INVALID');
    // The resources phase, which the parent ran over the project's own config, still finished.
    expect(run.phases.find((phase) => phase.name === 'resources')?.status).toBe('ok');
  });
});

describe('vat validate and vat resources check — a nested project', () => {
  let outer: string;
  let inner: string;
  let ranFromOuter: Run | undefined;
  /** One run of \`vat resources check inner\` from the outer root, its child writing stray lines: two cases read it. */
  const fromOuter = (): Run => (ranFromOuter ??= vat(outer, ['resources', 'check', 'inner'], strayAnd()));

  beforeAll(() => {
    outer = createMarkdownGitFixture('vat-validate-checks-nested-');
    writeConfig(outer, [['outer-check', MD_ROWS, 'warning']]);
    inner = safePath.join(outer, 'inner');
    fs.mkdirSync(safePath.join(inner, 'docs'), { recursive: true });
    fs.writeFileSync(safePath.join(inner, 'docs', 'c.md'), '# Charlie\n', 'utf-8');
    writeConfig(inner, [['inner-check', MD_ROWS, 'warning']]);
  });

  afterAll(() => {
    cleanupTestTempDir(outer);
  });

  /**
   * ⚠️ This does NOT pin the child's root operand: run from inside the inner project, the child
   * inherits that working directory and would resolve the same root without being told. The case
   * below, which names the inner project from the outer root, is the one that can tell.
   */
  it('vat validate run inside the inner project checks it, and only it', () => {
    const run = vat(inner, ['validate']);

    expect(run.status, run.stderr).toBe(0);
    const ran = checkNames(checksPhase(run).data);
    expect(ran).toContain('inner-check');
    expect(ran).not.toContain('outer-check');
    expect(run.findings.filter((f) => f.code === 'CUSTOM:inner-check').length).toBeGreaterThan(0);
  });

  /**
   * 🔑 The case that can tell the operand apart: the supervising process resolves `inner` from
   * the operand while the child inherits the OUTER working directory. A child spawned without the
   * resolved root would check the outer project and report it as the inner one.
   */
  it('vat resources check <inner>, run from the outer root, checks the inner project', () => {
    const run = fromOuter();

    expect(run.status, run.stderr).toBe(0);
    const ran = checkNames(run.data);
    expect(ran).toContain('inner-check');
    expect(ran).not.toContain('outer-check');
  });

  it('and publishes its report beside something else on the child\'s stdout, the rest on stderr', () => {
    const run = fromOuter();

    expect(run.status, run.stderr).toBe(0);
    expect(checkNames(run.data)).toContain('inner-check');
    expectStrayOnStderr(run);
  });

  it('vat resources check <inner>, its root gone once the child starts: the child\'s own refusal (exit 2)', () => {
    const gone = safePath.join(outer, 'gone');
    fs.cpSync(inner, gone, { recursive: true });

    const run = vat(outer, ['resources', 'check', 'gone'], { NODE_OPTIONS: preload('child-only-root-removed.mjs'), TEST_CHILD_ROOT: gone });

    expect(fs.existsSync(gone), 'the child ran, and removed it').toBe(false);
    expect(run.status, run.stderr).toBe(2);
    expect(run.error?.code).toBe('USAGE_INVALID');
    expect(run.error?.message).toContain('gone');
  });
});
