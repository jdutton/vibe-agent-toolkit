/**
 * The three modes of `vat audit settings`, from what the settings readers answered to the document
 * published: what counts as examined, which findings each answer earns, and what is kept of the
 * settings in effect. The readers are doubles; their own suites read real files.
 */

import {
  auditSettings,
  type EffectiveSettings,
  type ProvenanceValue,
  resolveSettingsPaths,
  type SettingsPathEntry,
  type SettingsValidateResult,
  validateSettingsFile,
} from '@vibe-agent-toolkit/claude-marketplace';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { currentDirectory } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AuditSettingsOptions, runAuditSettings } from '../../src/commands/audit-settings.js';
import { errno } from '../helpers/refusal-doubles.js';
import { captureCommand, publishedDocument } from '../helpers/stdout-capture.js';

vi.mock('@vibe-agent-toolkit/claude-marketplace', async (importOriginal) =>
  (await import('../helpers/refusal-doubles.js')).spiedModule(importOriginal, ['auditSettings', 'resolveSettingsPaths', 'validateSettingsFile']));

const ROOT = toForwardSlash(currentDirectory());
const PROJECT_FILE = safePath.join(ROOT, '.claude/settings.json');
const PROJECT = { level: 'project', file: PROJECT_FILE } as const;
const USER = { level: 'user', file: safePath.join(ROOT, 'home/settings.json') } as const;
/** How each of those is spelled in the document. */
const PROJECT_SPELLED = '.claude/settings.json';
const USER_SPELLED = 'home/settings.json';

const by = <T>(value: T, provenance: ProvenanceValue<T>['provenance'] = PROJECT): ProvenanceValue<T> => ({ value, provenance });

interface Published {
  readonly status: string;
  readonly examined: number;
  readonly findings: { code: string; severity: string; location?: string; message: string }[];
  readonly data: Record<string, unknown>;
  readonly error?: { code: string; message: string };
}

async function run(options: AuditSettingsOptions): Promise<{ exited: number | undefined; document: Published }> {
  const { stdout, exited } = await captureCommand(() => runAuditSettings(options));
  return { exited, document: publishedDocument(stdout) as unknown as Published };
}

beforeEach(() => {
  vi.stubEnv('GITHUB_TOKEN', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('--show-paths', () => {
  const entry = (path: string, given: Partial<SettingsPathEntry>): SettingsPathEntry =>
    ({ label: path, path: safePath.join(ROOT, path), level: 'user', status: 'ok', exists: true, readable: true, ...given }) as SettingsPathEntry;

  it('counts a path it could probe, absent or not, and never one it could not', async () => {
    vi.mocked(resolveSettingsPaths).mockResolvedValue({
      paths: [entry('there', {}), entry('absent', { exists: false, readable: false }), entry('unknown', { exists: 'undetermined', readable: 'undetermined', accessError: 'EACCES' })],
    });
    const { document } = await run({ showPaths: true });
    expect(document.examined).toBe(2);
    expect(document.findings).toMatchObject([{ code: 'SCAN_PATH_UNREADABLE', location: 'unknown', message: expect.stringContaining('EACCES') }]);
    expect(document.data).toMatchObject({ mode: 'paths', root: ROOT, paths: [{ path: 'there' }, { path: 'absent', exists: false }, { path: 'unknown', accessError: 'EACCES' }] });
  });

  it('finds a legacy path that is there, not one that is absent', async () => {
    const legacy = { status: 'error', message: 'Moved in a later release' } as const;
    vi.mocked(resolveSettingsPaths).mockResolvedValue({ paths: [entry('old', legacy), entry('gone', { ...legacy, exists: false, readable: false })] });
    const { exited, document } = await run({ showPaths: true });
    expect(exited).toBe(1);
    expect(document.findings).toMatchObject([{ code: 'SETTINGS_PATH_DEPRECATED', severity: 'error', location: 'old', message: 'Moved in a later release' }]);
  });
});

describe('--file', () => {
  const result = (given: Partial<SettingsValidateResult>): SettingsValidateResult =>
    ({ status: 'ok', summary: { errors: 0, warnings: 0, info: 0 }, findings: [], detectedType: 'project', typeConfidence: 'declared', fields: [], ...given }) as SettingsValidateResult;

  it('hands over the type declared, and publishes what the file was taken for', async () => {
    vi.mocked(validateSettingsFile).mockResolvedValue(result({}));
    const { exited, document } = await run({ file: PROJECT_FILE, type: 'project' });
    expect(exited).toBe(0);
    expect(validateSettingsFile).toHaveBeenCalledWith(PROJECT_FILE, 'project');
    expect(document).toMatchObject({ examined: 1, data: { mode: 'file', file: PROJECT_SPELLED, detectedType: 'project' } });
  });

  it('locates each finding at the file, and ends on 1 for an error', async () => {
    vi.mocked(validateSettingsFile).mockResolvedValue(
      result({ status: 'findings', summary: { errors: 1, warnings: 0, info: 0 }, findings: [{ code: 'SETTINGS_FILE_INVALID', severity: 'error', message: 'no JSON', fix: 'Fix it.' }] as unknown as SettingsValidateResult['findings'] }),
    );
    const { exited, document } = await run({ file: PROJECT_FILE });
    expect(exited).toBe(1);
    expect(document.findings).toMatchObject([{ location: PROJECT_SPELLED, message: 'no JSON' }]);
  });

  it('refuses a type it does not know without reading the file', async () => {
    const { exited, document } = await run({ file: PROJECT_FILE, type: 'team' });
    expect(exited).toBe(2);
    expect(document.error).toMatchObject({ code: 'USAGE_INVALID', message: expect.stringContaining('managed, user, project') });
    expect(validateSettingsFile).not.toHaveBeenCalled();
  });

  it('refuses a file that is not there as a wrong argument, not as a finding about it', async () => {
    vi.mocked(validateSettingsFile).mockRejectedValue(errno('ENOENT'));
    const { exited, document } = await run({ file: 'nope.json' });
    expect(exited).toBe(2);
    expect(document).toMatchObject({ examined: 0, findings: [], error: { code: 'USAGE_INVALID', message: 'Settings file does not exist: nope.json' } });
  });
});

describe('the settings in effect', () => {
  const NONE: EffectiveSettings = { permissions: { allow: [], ask: [], deny: [] } };
  /** Audit `effective`, as merged from the project's file. */
  const effective = async (settings: Partial<EffectiveSettings>): Promise<Published> => {
    vi.mocked(auditSettings).mockResolvedValue({ effective: { ...NONE, ...settings }, layers: [{ ...PROJECT, settings: {} }] });
    return (await run({})).document;
  };

  it('are a check that examined nothing where no file is', async () => {
    vi.mocked(auditSettings).mockResolvedValue({ effective: NONE, layers: [] });
    const { document } = await run({});
    expect(auditSettings).toHaveBeenCalledWith({ projectDir: ROOT });
    expect(document).toMatchObject({ examined: 0, findings: [{ code: 'RESOURCE_CHECK_BROKEN', severity: 'error' }], data: { mode: 'effective', layers: [], effectiveSettings: {}, conflicts: [] } });
  });

  it('name the file of each value and rule, and leave out what is not set', async () => {
    const rule = (text: string, provenance = PROJECT as ProvenanceValue<string>['provenance']): { rule: string; provenance: typeof provenance } => ({ rule: text, provenance });
    const { data, examined } = await effective({
      model: by('m'),
      permissions: { allow: [rule('Read')], ask: [rule('Edit', USER)], deny: [rule('Bash(rm *)')], defaultMode: by('plan') } as EffectiveSettings['permissions'],
    });
    expect(examined).toBe(1);
    expect(data['layers']).toEqual([{ level: 'project', file: PROJECT_SPELLED }]);
    expect(data['effectiveSettings']).toEqual({
      model: { value: 'm', source: PROJECT_SPELLED, level: 'project' },
      permissions: {
        allow: [{ rule: 'Read', source: PROJECT_SPELLED, level: 'project' }],
        ask: [{ rule: 'Edit', source: USER_SPELLED, level: 'user' }],
        deny: [{ rule: 'Bash(rm *)', source: PROJECT_SPELLED, level: 'project' }],
        defaultMode: { value: 'plan', source: PROJECT_SPELLED, level: 'project' },
      },
    });
  });

  it('report a rule that another shadows, once in the findings and once in full', async () => {
    const { findings, data } = await effective({
      permissions: { allow: [{ rule: 'Bash(curl *)', provenance: USER }], ask: [], deny: [{ rule: 'Bash(curl *)', provenance: PROJECT }] },
    });
    expect(findings).toMatchObject([{ code: 'SETTINGS_RULE_SHADOWED', severity: 'warning', location: USER_SPELLED }]);
    expect(data['conflicts']).toEqual([
      expect.objectContaining({ kind: 'shadowed-by-deny', ruleSource: USER_SPELLED, ruleList: 'ask/allow', shadowedBySource: PROJECT_SPELLED, shadowedByList: 'deny' }),
    ]);
  });

  const MARKETPLACES = by({
    hub: { source: { source: 'github', repo: 'o/r' }, autoUpdate: true },
    disk: { source: { source: 'directory', path: '/m' } },
  }) as unknown as NonNullable<EffectiveSettings['extraKnownMarketplaces']>;

  it('warn of a marketplace on GitHub only, and only without a token', async () => {
    const settings = {
      extraKnownMarketplaces: MARKETPLACES,
      enabledPlugins: by({ on: true, off: false }),
      strictKnownMarketplaces: by([{ source: 'github', repo: 'o/r' }]) as unknown as NonNullable<EffectiveSettings['strictKnownMarketplaces']>,
    };
    const { findings, data } = await effective(settings);
    expect(findings).toMatchObject([{ code: 'SETTINGS_MARKETPLACE_TOKEN_MISSING', location: PROJECT_SPELLED, message: expect.stringContaining("'hub'") }]);
    expect(data['effectiveSettings']).toEqual({
      marketplaces: {
        registered: [
          { name: 'hub', source: { source: 'github', repo: 'o/r' }, layer: 'project', autoUpdate: true },
          { name: 'disk', source: { source: 'directory', path: '/m' }, layer: 'project' },
        ],
        enabledPlugins: [{ plugin: 'on', layer: 'project' }],
        governance: { strictKnownMarketplaces: [{ source: 'github', repo: 'o/r' }], layer: 'project' },
      },
    });
    vi.stubEnv('GITHUB_TOKEN', 'a token');
    expect((await effective(settings)).findings).toEqual([]);
  });
});
