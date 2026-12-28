/**
 * Claude Code's settings files hold values Anthropic's readers accept, so VAT refuses none of them
 * for being an unusual number or identifier: `settings-reader.ts` throws on a refusal.
 */

import { describe, expect, it } from 'vitest';

import { ClaudeAuthConfigSchema } from '../../src/schemas/auth-config.js';
import { ManagedSettingsSchema } from '../../src/schemas/settings.js';

/** Hexadecimal in the 8-4-4-4-12 shape, with no RFC 9562 version or variant. */
const ANY_VERSION_ID = '12345678-1234-0234-0234-123456789abc';
const PAST_SAFE_INTEGERS = 2 ** 53;

describe('ManagedSettingsSchema', () => {
  it.each([
    [{ forceLoginOrgUUID: ANY_VERSION_ID }, true],
    [{ forceLoginOrgUUID: 'not-an-id' }, false],
    [{ cleanupPeriodDays: PAST_SAFE_INTEGERS }, true],
    [{ cleanupPeriodDays: 0 }, false],
    [{ cleanupPeriodDays: 1.5 }, false],
    [{ sandbox: { network: { httpProxyPort: PAST_SAFE_INTEGERS } } }, true],
    [{ sandbox: { network: { httpProxyPort: '8080' } } }, false],
  ])('%j: accepted is %s', (settings, accepted) => {
    expect(ManagedSettingsSchema.safeParse(settings).success).toBe(accepted);
  });

  it('refuses a marketplace source by the field its kind lacks', () => {
    const { error } = ManagedSettingsSchema.safeParse({ extraKnownMarketplaces: { team: { source: { source: 'github' } } } });

    expect(error?.issues.map(({ path }) => path)).toEqual([['extraKnownMarketplaces', 'team', 'source', 'repo']]);
  });
});

describe('ClaudeAuthConfigSchema', () => {
  it('accepts an organization id of any UUID version', () => {
    expect(ClaudeAuthConfigSchema.shape.forceLoginOrgUUID.safeParse(ANY_VERSION_ID).success).toBe(true);
  });
});
