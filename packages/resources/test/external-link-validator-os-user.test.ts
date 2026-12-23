/**
 * Whose results the authenticated cache holds when the account has no name: `USER`, else a shared
 * `default` with a warning. A failure that is not the documented one is a bug, and absorbing it
 * would silently re-scope the cache.
 */

import { existsSync, mkdtempSync } from 'node:fs';
import nodeOs from 'node:os';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalLinkValidator } from '../src/external-link-validator.js';

/** The shape Node throws from `os.userInfo()` for a user with no passwd entry. */
function noPasswdEntry(): Error {
  return Object.assign(new Error('A system error occurred: uv_os_get_passwd returned ENOENT'), {
    code: 'ERR_SYSTEM_ERROR',
    info: { code: 'ENOENT', syscall: 'uv_os_get_passwd' },
  });
}

let cacheDir: string;

function userInfoThrows(error: unknown): void {
  vi.spyOn(nodeOs, 'userInfo').mockImplementation(() => {
    throw error;
  });
}

/** Whether a validator given no user keeps its authenticated results under `name`. */
async function scopesTo(name: string): Promise<boolean> {
  // Clearing writes both cache files, which needs no request.
  await new ExternalLinkValidator(cacheDir).clearCache();
  return existsSync(safePath.join(cacheDir, `auth-${name}`));
}

describe('the user an authenticated cache belongs to', () => {
  beforeEach(() => {
    cacheDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-os-user-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeScratchDir(cacheDir);
  });

  it('is USER when the account has no passwd entry', async () => {
    userInfoThrows(noPasswdEntry());
    vi.stubEnv('USER', 'container-user');

    expect(await scopesTo('container-user')).toBe(true);
  });

  it('is "default" when nothing names one, and says so once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    userInfoThrows(noPasswdEntry());
    vi.stubEnv('USER', '');
    vi.stubEnv('USERNAME', '');

    expect(await scopesTo('default')).toBe(true);
    expect(await scopesTo('default')).toBe(true);

    expect(warn.mock.calls).toEqual([[expect.stringContaining("scoping auth cache to 'default'")]]);
  });

  it('is not guessed when os.userInfo() fails in a way it does not document', () => {
    const bug = new TypeError('simulated defect inside userInfo');
    userInfoThrows(bug);

    expect(() => new ExternalLinkValidator(cacheDir)).toThrow(bug);
  });
});
