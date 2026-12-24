/**
 * The refusal map is a utility every command loads: loading it must load neither a
 * command module nor a package whose errors it maps.
 *
 * Each module below is replaced by a factory that throws, so the import of
 * `command-refusal.ts` fails if any route reaches one. The codes those modules
 * throw must still map to their refusals.
 */

import {
  API_REQUEST_CODE,
  CONFIG_LOAD_CODE,
  GIT_CLONE_FAILED_CODE,
  GIT_SUBPATH_INVALID_CODE,
  PROJECTION_STATEMENT_REFUSED_CODE,
} from '@vibe-agent-toolkit/schema';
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
vi.mock('@vibe-agent-toolkit/resources', () => {
  throw new Error('command-refusal.ts loaded resources');
});

describe('command-refusal.ts module boundary', () => {
  it('loads without any module that throws what it maps, and still maps their codes', async () => {
    const { refusalCodeOf } = await import('../../src/utils/command-refusal.js');
    const { PLUGIN_SYMLINK_REFUSED_CODE } = await import('../../src/utils/command-error-codes.js');

    expect(refusalCodeOf(new VatError(PLUGIN_SYMLINK_REFUSED_CODE, 'x'))).toBe('INPUT_UNREADABLE');
    expect(refusalCodeOf(new VatError(GIT_SUBPATH_INVALID_CODE, 'x'))).toBe('USAGE_INVALID');
    expect(refusalCodeOf(new VatError(GIT_CLONE_FAILED_CODE, 'x'))).toBe('INPUT_UNREADABLE');
    expect(refusalCodeOf(new VatError(API_REQUEST_CODE, 'x'))).toBe('EXTERNAL_API_FAILED');
    expect(refusalCodeOf(new VatError(CONFIG_LOAD_CODE, 'x'))).toBe('CONFIG_INVALID');
    expect(refusalCodeOf(new VatError(PROJECTION_STATEMENT_REFUSED_CODE, 'x'))).toBe('USAGE_INVALID');
  });
});
