/**
 * `closeOverlapSink` closes a given-up spawn's `stderr.log` read end even when closing its write end
 * throws, so a failed close never leaks the other descriptor. Integration tier: real descriptors.
 */
import nodeFs, { closeSync, fstatSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverlapSink, openOverlapSink } from '../../src/commands/resources/check-supervisor.js';
import { sinkDescriptorsOf } from '../helpers/overlap-sink-descriptors.js';
import { cleanupTestTempDir, createTestTempDir } from '../system/test-common.js';

describe('closeOverlapSink', () => {
  let dir: string;

  beforeEach(() => {
    dir = createTestTempDir('vat-close-sink-');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupTestTempDir(dir);
  });

  it('closes the read end when closing the write end throws, and rethrows that error', () => {
    const opened = vi.spyOn(nodeFs, 'openSync');
    const sink = openOverlapSink(safePath.join(dir, 'progress.log'));
    const { writeEnd, readEnd } = sinkDescriptorsOf(opened);
    // Closed already, so the sink's close of it throws EBADF.
    closeSync(writeEnd);

    expect(() => closeOverlapSink(sink)).toThrow(expect.objectContaining({ code: 'EBADF' }));
    expect(() => fstatSync(readEnd), 'the read end is closed').toThrow(expect.objectContaining({ code: 'EBADF' }));
  });
});
