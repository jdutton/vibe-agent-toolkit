/**
 * Unit tests for runPreStageBuild — the optional shell command that runs once
 * before staging to generate build artifacts (e.g. bundled scripts not in source).
 *
 * Tests cover: command invoked with correct cwd; non-zero exit aborts and does NOT
 * call any continuation; no command configured → no exec attempted.
 */

import { spawnSync } from '@vibe-agent-toolkit/utils/process';
import { describe, expect, it, vi } from 'vitest';

import {
  BuildHookError,
  runPreStageBuild,
  type BuildHookOptions,
} from '../../src/skill-test/build-hook.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

vi.mock('@vibe-agent-toolkit/utils/process', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  spawnSync: vi.fn(() => ({ status: 0 })),
}));

const TEST_CONFIG_ROOT = '/repo/root';
const TEST_BUILD_CMD = 'pnpm bundle:report';

function makeOptions(overrides: Partial<BuildHookOptions> = {}): BuildHookOptions {
  return {
    buildCommand: undefined,
    configRoot: TEST_CONFIG_ROOT,
    spawnFn: vi.fn(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('runPreStageBuild', () => {
  it('does nothing when buildCommand is not configured', () => {
    const spawnFn = vi.fn();
    runPreStageBuild(makeOptions({ buildCommand: undefined, spawnFn }));
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('invokes spawnFn with the configured command and configRoot as cwd', () => {
    const spawnFn = vi.fn().mockReturnValue({ status: 0 });
    runPreStageBuild(makeOptions({
      buildCommand: TEST_BUILD_CMD,
      configRoot: TEST_CONFIG_ROOT,
      spawnFn,
    }));
    expect(spawnFn).toHaveBeenCalledOnce();
    const [cmd, opts] = spawnFn.mock.calls[0] as [string, { shell: boolean; cwd: string; stdio: unknown }];
    expect(cmd).toBe(TEST_BUILD_CMD);
    expect(opts.cwd).toBe('/repo/root');
    expect(opts.shell).toBe(true);
    // The hook's stdout goes to THIS process's stderr (fd 2): stdout carries the YAML report alone.
    expect(opts.stdio).toEqual(['inherit', 2, 'inherit']);
  });

  // No `env`, `timeout` or `signal`: the child inherits this process's own environment and runs to its end.
  it('starts the command as one shell line, with nothing but its directory and streams set', () => {
    runPreStageBuild({ buildCommand: TEST_BUILD_CMD, configRoot: TEST_CONFIG_ROOT });
    expect(vi.mocked(spawnSync).mock.calls).toEqual([
      [TEST_BUILD_CMD, [], { shell: true, cwd: TEST_CONFIG_ROOT, stdio: ['inherit', 2, 'inherit'] }],
    ]);
  });

  it('fails the run when a signal ended the command', () => {
    expect(() => runPreStageBuild(makeOptions({ buildCommand: TEST_BUILD_CMD, spawnFn: () => ({ status: null }) }))).toThrow(BuildHookError);
  });

  it('throws BuildHookError with command name and exit code on non-zero exit', () => {
    const spawnFn = vi.fn().mockReturnValue({ status: 1 });
    expect(() =>
      runPreStageBuild(makeOptions({
        buildCommand: TEST_BUILD_CMD,
        spawnFn,
      })),
    ).toThrow(BuildHookError);
  });

  it('BuildHookError message contains the command and exit code', () => {
    const spawnFn = vi.fn().mockReturnValue({ status: 2 });
    let caught: unknown;
    try {
      runPreStageBuild(makeOptions({ buildCommand: 'node scripts/build.mjs', spawnFn }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BuildHookError);
    const err = caught as BuildHookError;
    expect(err.message).toContain('node scripts/build.mjs');
    expect(err.message).toContain('2');
  });

  it('declares the preflight reason, which skillTestFailureReason reads', async () => {
    const { skillTestFailureReason } = await import('../../src/skill-test/failure-reason.js');
    const err = new BuildHookError('cmd failed with exit code 1: build', 1);
    expect(skillTestFailureReason(err)).toBe('preflight');
  });
});
