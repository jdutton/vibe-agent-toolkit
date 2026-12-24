/**
 * The refusal map is a utility every command loads: loading it must load neither a
 * command module nor a package only some commands use.
 *
 * Each module below is replaced by a factory that throws, so the import of
 * `command-refusal.ts` fails if any route reaches one. The codes those modules
 * throw must still map to their refusals.
 */

import * as schema from '@vibe-agent-toolkit/schema';
import { VatError } from '@vibe-agent-toolkit/utils';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/commands/claude/plugin/tree-copy.js', () => {
  throw new Error('command-refusal.ts loaded commands/claude/plugin/tree-copy.ts');
});
vi.mock('@vibe-agent-toolkit/agent-skills', () => {
  throw new Error('command-refusal.ts loaded agent-skills');
});
vi.mock('@vibe-agent-toolkit/claude-marketplace', () => {
  throw new Error('command-refusal.ts loaded claude-marketplace');
});

describe('command-refusal.ts module boundary', () => {
  it('loads without any module that throws what it maps, and still maps their codes', async () => {
    const { refusalCodeOf } = await import('../../src/utils/command-refusal.js');
    const { PLUGIN_SYMLINK_REFUSED_CODE } = await import('../../src/utils/command-error-codes.js');

    expect(refusalCodeOf(new VatError(PLUGIN_SYMLINK_REFUSED_CODE, 'x'))).toBe('INPUT_UNREADABLE');
    expect(refusalCodeOf(new VatError(schema.GIT_SUBPATH_INVALID_CODE, 'x'))).toBe('USAGE_INVALID');
    expect(refusalCodeOf(new VatError(schema.GIT_CLONE_FAILED_CODE, 'x'))).toBe('INPUT_UNREADABLE');
    expect(refusalCodeOf(new VatError(schema.API_REQUEST_CODE, 'x'))).toBe('EXTERNAL_API_FAILED');
  });

  // The schema package holds a code only because this map reads it, so one without a row is a mistake.
  it('maps every error code the schema package exports', async () => {
    const { refusalCodeOf } = await import('../../src/utils/command-refusal.js');
    const codes = Object.entries(schema).flatMap(([name, code]) => (name.endsWith('_CODE') && typeof code === 'string' ? [code] : []));

    expect(codes.length).toBeGreaterThan(0);
    expect(codes.filter((code) => refusalCodeOf(new VatError(code, 'x')) === 'INTERNAL_ERROR')).toEqual([]);
  });
});
