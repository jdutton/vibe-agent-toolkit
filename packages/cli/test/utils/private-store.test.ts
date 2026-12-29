/**
 * How a private store ends: closed before its directory is deleted, and a directory the system will
 * not delete is said, never thrown over the work's own answer.
 */

import type { FactStore } from '@vibe-agent-toolkit/resources';
import type * as IoModule from '@vibe-agent-toolkit/utils/io';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { expect, it, vi } from 'vitest';

import { withPrivateStore } from '../../src/utils/private-store.js';
import { captureStderr } from '../projection-store-test-doubles.js';

const calls: string[] = [];

vi.mock('@vibe-agent-toolkit/utils/io', async (original) => {
  const actual = await original<typeof IoModule>();
  return {
    ...actual,
    disposeTempDirSync: () => {
      calls.push('delete');
      return new Error('EBUSY: resource busy');
    },
  };
});

it('is closed, then deleted, and a directory that will not go is said beside the answer', async () => {
  const store = { close: () => { calls.push('close'); return Promise.resolve(); } } as FactStore;
  const stderr = captureStderr();
  try {
    const answer = await withPrivateStore({
      parent: normalizedTmpdir(),
      open: (_parent, made) => {
        made('/tmp/vat-private-store-test');
        return Promise.resolve(store);
      },
    }, () => Promise.resolve('answered'));

    expect(answer).toBe('answered');
    expect(calls).toEqual(['close', 'delete']);
    expect(stderr.written.join('')).toContain('EBUSY: resource busy');
  } finally {
    stderr.restore();
  }
});
