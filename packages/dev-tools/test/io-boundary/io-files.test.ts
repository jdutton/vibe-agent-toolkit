/**
 * `IO_FILES` against a planted tree. The real tree is held by the integration tier, and one file against
 * its row by `only-in-io-files.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import { ioFilesFindings, type IoFilesInputs } from '../../src/io-boundary/io-files.js';
import type { IoFile } from '../../src/io-boundary/io-set.cjs';
import type { Use } from '../../src/io-boundary/scan-file.cjs';

const WRAPPER = 'packages/utils/src/io/fs/primitives.ts';
const OTHER = 'packages/cli/src/a.ts';
const USE: Use = { file: WRAPPER, kind: 'builtin', member: 'node:fs#*', line: 3 };
const ROW: IoFile = { file: WRAPPER, uses: ['builtin node:fs#*'], reason: 'planted' };
const CLEAN: IoFilesInputs = { scanned: [WRAPPER, OTHER], uses: [USE], ioFiles: [ROW] };

describe('ioFilesFindings', () => {
  it('has nothing to say when every use has its row and every row its use', () => {
    expect(ioFilesFindings(CLEAN)).toEqual([]);
  });

  it.each<readonly [what: string, change: Partial<IoFilesInputs>, finding: string]>([
    ['a scan that found nothing', { uses: [], ioFiles: [] }, 'the scan found no use, so nothing was checked'],
    ['a use in a file with no row', { uses: [USE, { ...USE, file: OTHER }] }, `${OTHER}:3: \`builtin node:fs#*\` is direct I/O`],
    ['a name its file does not use', { ioFiles: [{ ...ROW, uses: [...ROW.uses, 'package tar'] }] }, `${WRAPPER}:1: \`package tar\` is in this file's row`],
    ['a row for a file that is gone', { ioFiles: [ROW, { ...ROW, file: 'packages/cli/src/gone.ts' }] }, "'packages/cli/src/gone.ts' is not a file the scan reads"],
    ['two rows for one file', { ioFiles: [ROW, ROW] }, `'${WRAPPER}' has more than one row`],
    ['a row that names no use', { ioFiles: [ROW, { ...ROW, file: OTHER, uses: [] }] }, `the row of '${OTHER}' names no use`],
    ['a row with no reason', { ioFiles: [{ ...ROW, reason: ' ' }] }, `the row of '${WRAPPER}' gives no reason`],
  ])('red: %s', (_what, change, finding) => {
    expect(ioFilesFindings({ ...CLEAN, ...change })).toEqual([expect.stringContaining(finding)]);
  });
});
