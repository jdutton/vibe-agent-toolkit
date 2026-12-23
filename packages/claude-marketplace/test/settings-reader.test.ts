/**
 * `readSettingsLayers` / `readEffectiveSettings` with its reads FAKED: each
 * case scripts what a read answers per path, so the layer order, the skip of
 * an absent file, and the refusal of an unreadable or malformed one are pinned
 * with no real settings file. The real-file wiring is in
 * `integration/settings-reader.integration.test.ts`.
 */

import { FS_FAULT_CODE } from '@vibe-agent-toolkit/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CLAUDE_USER_STATE_UNREADABLE_CODE } from '../src/install/plugin-registry.js';
import { readEffectiveSettings, readSettingsLayers } from '../src/settings/settings-reader.js';

const files = vi.hoisted(() => new Map<string, string | NodeJS.ErrnoException>());

vi.mock('../src/input-reads.js', () => {
  const read = (path: string): Promise<string> => {
    const answer = files.get(path);
    if (answer === undefined) return Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }));
    return typeof answer === 'string' ? Promise.resolve(answer) : Promise.reject(answer);
  };
  return { readNamedText: read, readTreeText: (_purpose: string, path: string) => read(path) };
});

vi.mock('../src/paths/managed-settings-path.js', () => ({ getManagedSettingsCandidatePaths: () => ['/sys/a.json', '/sys/b.json'] }));
vi.mock('../src/paths/claude-paths.js', () => ({
  getClaudeUserPaths: () => ({ userSettingsPath: '/home/settings.json' }),
  getClaudeProjectPaths: (dir: string) => ({
    projectSettingsPath: `${dir}/.claude/settings.json`,
    projectSettingsLocalPath: `${dir}/.claude/settings.local.json`,
  }),
}));

const USER = '/home/settings.json';
const SONNET = 'claude-sonnet-5';

function refused(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: refused`), { code });
}

beforeEach(() => {
  files.clear();
});

describe('readSettingsLayers', () => {
  it('reads nothing when no settings file exists', async () => {
    expect(await readSettingsLayers()).toEqual([]);
  });

  it('orders managed, project-local, project, user — and takes the FIRST managed candidate that exists', async () => {
    files.set('/sys/b.json', JSON.stringify({ model: 'managed-b' }));
    files.set('/p/.claude/settings.local.json', JSON.stringify({ model: 'local' }));
    files.set('/p/.claude/settings.json', JSON.stringify({ model: 'project' }));
    files.set(USER, JSON.stringify({ model: 'user' }));

    const layers = await readSettingsLayers({ projectDir: '/p' });

    expect(layers.map((layer) => [layer.level, layer.file])).toEqual([
      ['managed', '/sys/b.json'],
      ['project-local', '/p/.claude/settings.local.json'],
      ['project', '/p/.claude/settings.json'],
      ['user', USER],
    ]);
  });

  it('reads an explicit settings file in place of every managed candidate', async () => {
    files.set('/sys/a.json', JSON.stringify({ model: 'system' }));
    files.set('/given.json', JSON.stringify({ model: SONNET }));

    const layers = await readSettingsLayers({ settingsFile: '/given.json' });

    expect(layers).toEqual([{ level: 'managed', file: '/given.json', settings: { model: SONNET } }]);
  });

  it.each(['EACCES', 'EPERM'])('refuses a file the OS will not let it read (%s), naming the file and the errno — never skipped as absent', async (code) => {
    files.set('/p/.claude/settings.json', refused(code));
    const failure = readSettingsLayers({ projectDir: '/p' });
    await expect(failure).rejects.toMatchObject({ code: FS_FAULT_CODE, side: 'source', origin: 'config', faultClass: 'refused', errno: code, path: '/p/.claude/settings.json' });
  });

  it('refuses an unreadable managed candidate rather than falling through to the next one', async () => {
    files.set('/sys/a.json', refused('EACCES'));
    files.set('/sys/b.json', JSON.stringify({ model: 'managed-b' }));
    await expect(readSettingsLayers()).rejects.toMatchObject({ code: FS_FAULT_CODE, errno: 'EACCES', path: '/sys/a.json' });
  });

  it('refuses a file that exists and does not parse, naming it', async () => {
    files.set(USER, '{ not json');
    await expect(readSettingsLayers()).rejects.toMatchObject({ code: CLAUDE_USER_STATE_UNREADABLE_CODE, message: expect.stringContaining(`Failed to parse settings file ${USER}`) });
  });

  it('classifies any other read failure as a fault on the settings file, never a parse failure', async () => {
    files.set(USER, refused('EISDIR'));
    await expect(readSettingsLayers()).rejects.toMatchObject({ code: FS_FAULT_CODE, side: 'source', faultClass: 'wrong-type', errno: 'EISDIR', path: USER });
  });

  it('refuses a file that parses and fails its level\'s schema, naming it', async () => {
    files.set(USER, JSON.stringify({ model: 42 }));
    await expect(readSettingsLayers()).rejects.toMatchObject({ code: CLAUDE_USER_STATE_UNREADABLE_CODE, message: expect.stringContaining(`Invalid settings file ${USER}`) });
  });
});

/** Every kind the vendor's table lists, with its fields: https://code.claude.com/docs/en/plugins/marketplace-reference#marketplace-sources */
const SOURCES = [
  { source: 'url', url: 'https://example.com/m.json' },
  { source: 'github', repo: 'owner/repo' },
  { source: 'git', url: 'https://git.example.com/m.git' },
  { source: 'npm', package: '@scope/m' },
  { source: 'file', path: '/opt/m/marketplace.json' },
  { source: 'directory', path: '/opt/m' },
  { source: 'settings', name: 'm', plugins: [] },
  { source: 'skills-dir' },
  { source: 'hostPattern', hostPattern: '^git[.]example[.]com$' },
  { source: 'pathPattern', pathPattern: '^/opt/' },
];

describe('a marketplace source', () => {
  it.each(SOURCES)('of the kind $source is accepted with its fields, wherever a settings file names one', async (source) => {
    const settings = { extraKnownMarketplaces: { m: { source } }, strictKnownMarketplaces: [source], blockedMarketplaces: [source] };
    files.set('/sys/a.json', JSON.stringify(settings));
    const [layer] = await readSettingsLayers();
    expect(layer?.settings).toEqual(settings);
  });

  it.each([
    [{ source: 'github' }, 'repo'],
    [{ source: 'github', repo: 7 }, 'repo'],
    [{ source: 'github', repo: 'o/r', ref: 7 }, 'ref'],
    [{ source: 'url' }, 'url'],
    [{ source: 'npm' }, 'package'],
    [{ source: 'hostPattern' }, 'hostPattern'],
    [{ source: '' }, 'source'],
  ])('%j is refused, naming the file and the field', async (source, field) => {
    files.set('/sys/a.json', JSON.stringify({ extraKnownMarketplaces: { m: { source } } }));
    const refused = await readSettingsLayers().then(() => 'read', String);
    expect(refused).toContain('/sys/a.json');
    expect(refused.replaceAll(/[\s\\"]/g, '')).toContain(`path:[extraKnownMarketplaces,m,source,${field}]`);
  });

  it('without a kind is refused, naming the file', async () => {
    files.set('/sys/a.json', JSON.stringify({ blockedMarketplaces: [{ repo: 'owner/repo' }] }));
    await expect(readSettingsLayers()).rejects.toThrow('/sys/a.json');
  });
});

describe('readEffectiveSettings', () => {
  it('merges the layers it reads, the higher one winning', async () => {
    files.set('/sys/a.json', JSON.stringify({ model: SONNET }));
    files.set(USER, JSON.stringify({ model: 'claude-haiku-4-5' }));

    const effective = await readEffectiveSettings();

    expect(effective.model?.value).toBe(SONNET);
  });
});
