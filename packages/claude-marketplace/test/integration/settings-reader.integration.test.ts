/**
 * The settings reader's user layer must come from the one Claude-user-paths
 * resolver, so `CLAUDE_CONFIG_DIR` relocates it exactly as it relocates the
 * path `vat audit settings --show-paths` names.
 */

import * as fs from 'node:fs/promises';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { ioBesideProject, removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { getClaudeUserPaths } from '../../src/paths/claude-paths.js';
import { validateSettingsFile } from '../../src/settings/settings-auditor.js';
import { readSettingsLayers } from '../../src/settings/settings-reader.js';

// This machine's own managed settings are no part of these tests.
vi.mock('../../src/paths/managed-settings-path.js', async (actual) => (await import('../helpers/managed-settings.js')).managedBeneathConfigDir(await actual<object>()));

describe('readSettingsLayers user layer', () => {
  let configDir: string;

  beforeAll(async () => {
    configDir = await fs.mkdtemp(safePath.join(normalizedTmpdir(), 'vat-settings-reader-'));
    await fs.writeFile(safePath.join(configDir, 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-5' }));
  });

  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await removeScratchDir(configDir); });

  it('reads the user settings file CLAUDE_CONFIG_DIR names', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);

    const user = (await readSettingsLayers()).find((layer) => layer.level === 'user');

    expect(user?.file).toBe(safePath.join(configDir, 'settings.json'));
    expect(user?.settings).toMatchObject({ model: 'claude-sonnet-4-5' });
  });

  it('reads the same file the path enumeration names', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);

    const user = (await readSettingsLayers()).find((layer) => layer.level === 'user');

    expect(user?.file).toBe(getClaudeUserPaths().userSettingsPath);
  });

  it("reads outside the project on purpose: Claude's own files, a project's, and one the operator named", async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    const settingsFile = safePath.join(configDir, 'settings.json');

    const own = await ioBesideProject(configDir, () => readSettingsLayers());
    const projectDir = safePath.join(configDir, 'project');
    await fs.mkdir(safePath.join(projectDir, '.claude'), { recursive: true });
    await fs.writeFile(safePath.join(projectDir, '.claude', 'settings.json'), '{}');
    const named = await ioBesideProject(configDir, () => readSettingsLayers({ settingsFile, projectDir }));

    for (const moved of [own, named]) expect(moved['io.place.unintended']).toBeUndefined();
    // The project's file and the user's, each opened. The named one may be a pipe, so it is read without that.
    expect(named['io.fs.open']).toBe(3);
  });
});

describe('a settings file the operator names that never ends', () => {
  // The system's own endless file. Read as bytes it is gathered to 2 GiB and more; read as text, to the longest string.
  it.skipIf(process.platform === 'win32')('is given up at the longest string', async () => {
    await expect(validateSettingsFile('/dev/zero')).rejects.toThrow(/string/i);
  });
});
