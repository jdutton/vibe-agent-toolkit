/**
 * What the `--compat` and `--settings` lanes of `vat audit` found, as FINDINGS — so the document's
 * status, its counts and its human channel are one answer. The lanes used to publish their
 * answers only as blocks under `data.files[]`: a plugin whose skill the org policy blocks was
 * `status: ok`, `findings: []`, beside a stderr line saying a conflict was found.
 */

import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { describe, expect, it } from 'vitest';

import { compatLaneIssues, type CompatLaneAnswer } from '../../src/commands/audit/compat-lane-findings.js';

const PLUGIN = 'plugins/my-plugin';

const CONFLICT = {
  type: 'tool-blocked',
  detail: 'Tool "Bash" in skills/deploy/SKILL.md blocked by org policy (permissions.deny)',
  blockedBy: 'permissions.deny',
  value: 'Bash',
  settingsFile: '/etc/claude-code/managed-settings.json',
  settingsLevel: 'managed',
} as const;

/** A second conflict on the same policy, for a different tool. */
const EDIT_CONFLICT = {
  ...CONFLICT,
  value: 'Edit',
  detail: 'Tool "Edit" in skills/deploy/SKILL.md blocked by org policy (permissions.deny)',
} as const;

/** A plugin the analyzer read whole, with nothing unchecked. */
const ANALYZED: CompatLaneAnswer['compatibility'] = { unchecked: [] };

const issuesOf = (answer: CompatLaneAnswer): ValidationIssue[] => compatLaneIssues(PLUGIN, answer);

describe('compatLaneIssues', () => {
  it('says nothing for a plugin both lanes answered cleanly — and for one the settings lane was never asked about', () => {
    expect(issuesOf({ compatibility: ANALYZED, settings: { compatible: true, conflicts: [] } })).toEqual([]);
    expect(issuesOf({ compatibility: ANALYZED })).toEqual([]);
  });

  it('files each settings conflict as one finding on the plugin, naming the policy that blocks it', () => {
    const [issue, ...rest] = issuesOf({ compatibility: ANALYZED, settings: { compatible: false, conflicts: [CONFLICT, EDIT_CONFLICT] } });

    expect(issue).toMatchObject({ code: 'SETTINGS_POLICY_CONFLICT', severity: 'warning', location: PLUGIN });
    expect(issue?.message).toContain(CONFLICT.detail);
    expect(issue?.message).toContain('/etc/claude-code/managed-settings.json');
    expect(issue?.message).toContain('managed');
    expect(rest.map((other) => other.code)).toEqual(['SETTINGS_POLICY_CONFLICT']);
  });

  it('files a plugin the analyzer could not run on as not checked, with the reason', () => {
    const issues = issuesOf({ compatibility: { analyzed: false, reason: 'EACCES: permission denied, scandir \'plugins/my-plugin\'' } });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'COMPAT_NOT_CHECKED', severity: 'warning', location: PLUGIN });
    expect(issues[0]?.message).toContain('EACCES: permission denied');
  });

  it('files a path either lane could not examine as not checked, once, at that path', () => {
    const unchecked = { path: 'plugins/my-plugin/hooks/hooks.json', reason: 'Unexpected token } in JSON' };
    const issues = issuesOf({
      compatibility: { unchecked: [unchecked] },
      settings: { compatible: false, conflicts: [], unchecked: [unchecked, { path: 'plugins/my-plugin/skills/odd', reason: 'not a mapping', fix: 'Rename it.' }] },
    });

    expect(issues.map((issue) => [issue.code, issue.severity, issue.location])).toEqual([
      ['COMPAT_NOT_CHECKED', 'warning', 'plugins/my-plugin/hooks/hooks.json'],
      ['COMPAT_NOT_CHECKED', 'warning', 'plugins/my-plugin/skills/odd'],
    ]);
    expect(issues[0]?.message).toContain('Unexpected token');
    expect(issues.map(({ fix }) => fix)).toEqual([expect.stringMatching(/^Make the path readable/), 'Rename it.']);
  });

  // Both lanes failing for the whole plugin is one refused path: one finding, with the analyzer's reason.
  it('files ONE finding on the plugin when both lanes could not run for it at all', () => {
    const issues = issuesOf({
      compatibility: { analyzed: false, reason: 'EACCES: permission denied, scandir' },
      settings: { compatible: false, conflicts: [], unchecked: [{ path: PLUGIN, reason: 'EACCES: permission denied, scandir' }] },
    });

    expect(issues.map((issue) => [issue.code, issue.location])).toEqual([['COMPAT_NOT_CHECKED', PLUGIN]]);
  });

  it('files each reason that was given for one path, on the plugin itself too', () => {
    const path = `${PLUGIN}/hooks/hooks.json`;
    const issues = issuesOf({
      compatibility: { unchecked: [{ path, reason: 'reason one' }] },
      settings: { compatible: false, conflicts: [], unchecked: [{ path, reason: 'reason two' }] },
    });
    const whole = issuesOf({
      compatibility: { analyzed: false, reason: 'reason one' },
      settings: { compatible: false, conflicts: [], unchecked: [{ path: PLUGIN, reason: 'reason two' }] },
    });
    for (const [first, second, ...rest] of [issues, whole]) {
      expect([first?.message, second?.message, rest]).toEqual([expect.stringContaining('reason one'), expect.stringContaining('reason two'), []]);
    }
  });
});
