/**
 * System test: vat audit --user honors CLAUDE_CONFIG_DIR end-to-end.
 *
 * Creates a synthetic Claude config directory with a marker skill,
 * invokes `vat audit --user` with CLAUDE_CONFIG_DIR overridden to the
 * synthetic dir, and asserts the marker skill appears in the YAML output.
 */

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getBinPath } from './test-common.js';

const binPath = getBinPath(import.meta.url);

/** A fresh Claude config directory holding one marker skill directly under `parent` (`skills` or `plugins`). */
function configDirWithSkillIn(parent: string): string {
  const configDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-claude-cfg-'));
  const skillDir = safePath.join(configDir, parent, 'marker-skill');
  mkdirSyncReal(skillDir, { recursive: true });
  writeFileSync(
    safePath.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: marker-skill',
      'description: Marker skill used by the CLAUDE_CONFIG_DIR system test to prove --user scanned the override directory, not the callers real home.',
      '---',
      '',
      'Body.',
      '',
    ].join('\n'),
  );
  return configDir;
}

function auditUser(configDir: string, args: readonly string[] = []): SpawnSyncReturns<string> {
  return spawnSync(NODE_EXECUTABLE, [binPath, 'audit', '--user', '--verbose', ...args], {
    encoding: 'utf-8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
  });
}

describe('vat audit --user honors CLAUDE_CONFIG_DIR', () => {
  let overrideDir: string;
  let misplacedDir: string;

  beforeAll(() => {
    overrideDir = configDirWithSkillIn('skills');
    misplacedDir = configDirWithSkillIn('plugins');
  });

  afterAll(() => {
    rmSync(overrideDir, { recursive: true, force: true });
    rmSync(misplacedDir, { recursive: true, force: true });
  });

  it('reports a standalone skill misplaced in the override plugins directory', () => {
    const result = auditUser(misplacedDir);

    expect(result.stdout).toContain('SKILL_MISCONFIGURED_LOCATION');
    expect(result.status).toBe(1);
  });

  it('scans the override directory and finds the marker skill', () => {
    const result = auditUser(overrideDir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('marker-skill');
    // Ensure we scanned the override tmpdir, not the runner's real ~/.claude
    expect(result.stdout).toContain(overrideDir);
  });

  it.skipIf(CANNOT_DENY_READS)('says on its error line how many paths it could not read', () => {
    const locked = safePath.join(misplacedDir, 'skills', 'locked');
    mkdirSyncReal(locked, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const { status, stderr } = auditUser(misplacedDir);
      expect(status).toBe(1);
      expect(stderr).toContain('Audit found 1 skill(s) with errors, and 1 path(s) it could not read (');
    } finally {
      chmodSync(locked, 0o755);
      rmSync(safePath.join(misplacedDir, 'skills'), { recursive: true });
    }
  });

  it.skipIf(CANNOT_DENY_READS)('says nothing of an unreadable directory that --exclude leaves out', () => {
    const locked = safePath.join(overrideDir, 'skills', 'locked');
    mkdirSyncReal(locked);
    // A second directory to scan, from which `locked` lies outside.
    mkdirSyncReal(safePath.join(overrideDir, 'plugins'));
    chmodSync(locked, 0o000);
    try {
      const refused = auditUser(overrideDir);
      expect(refused.stdout).toContain('SCAN_PATH_UNREADABLE');
      expect(refused.stderr).toContain('Audit passed with warnings: 0 skill(s), and 1 path(s) it could not read');
      // A pattern is relative to each directory scanned, for the finding as for the walk.
      expect(auditUser(overrideDir, ['--exclude', 'skills/locked']).stdout).toContain('SCAN_PATH_UNREADABLE');
      const excluded = auditUser(overrideDir, ['--exclude', 'locked']);
      expect(excluded.status).toBe(0);
      expect(excluded.stdout).toContain('marker-skill');
      expect(excluded.stdout).not.toContain('SCAN_PATH_UNREADABLE');
    } finally {
      chmodSync(locked, 0o755);
      rmSync(locked, { recursive: true });
    }
  });
});
