/**
 * The refusals for an input the CONFIG, an earlier step or the command line names:
 * an absence keeps the caller's sentence under the refusal the table owes the
 * input's ORIGIN (carrying the classified fault as its cause); anything else the OS
 * refused is the classified `source` fault itself — never read as absent, never
 * `INTERNAL_ERROR`.
 */

import nodeFs from 'node:fs';

import { everywhere, FS_FAULT_CODE, safePath } from '@vibe-agent-toolkit/utils';
import { CANNOT_DENY_READS, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { assertReadableDirectoryArgument, configNamedFileAbsent, readInputFile, requireInputPath } from '../../src/utils/project-root-policy.js';
import { TEXT_ENCODINGS } from '../helpers/encoded-json.js';
import { errno, refusingOnly, thrownBy } from '../helpers/refusal-doubles.js';

const scratch = tempDirTracker('vat-input-refusal-');

// A path that exists: the link walk answers an absent one itself, before the injected `stat` is reached.
const TARGET = safePath.resolve(import.meta.dirname);
const ABSENT = { origin: 'config', message: 'publish.readme names README.md, which does not exist.' } as const;

// `requireInputPath` stats through utils' link-following, which reaches the kernel through the
// DEFAULT `node:fs` object, shared by every module: the refusal is a spy on that object.
const realStat = nodeFs.statSync;
function refuseStat(code: string): void {
  vi.spyOn(nodeFs, 'statSync').mockImplementation(refusingOnly(TARGET, errno(code), realStat));
}

afterEach(() => {
  vi.restoreAllMocks();
  scratch.cleanupAll();
});

describe('requireInputPath', () => {
  it.each([
    ['config', 'CONFIG_INVALID'],
    ['argument', 'USAGE_INVALID'],
    ['content', 'INPUT_UNREADABLE'],
  ] as const)('refuses an absent path named by %s as the table\'s %s, in the caller\'s words', (origin, refusal) => {
    refuseStat('ENOENT');
    const error = thrownBy(() => requireInputPath(TARGET, TARGET, { origin, message: ABSENT.message }, everywhere('source')));
    expect(refusalCodeOf(error)).toBe(refusal);
    expect((error as Error).message).toBe(ABSENT.message);
    // The classified fault rides along, so a judge walking the cause chain sees the same table row.
    expect((error as { cause?: unknown }).cause).toMatchObject({ code: FS_FAULT_CODE, side: 'source', origin, faultClass: 'absent', path: TARGET });
  });

  it('classifies a path the OS will not stat as a source fault, INPUT_UNREADABLE, not as absent', () => {
    refuseStat('EACCES');
    const error = thrownBy(() => requireInputPath(TARGET, TARGET, ABSENT, everywhere('source')));
    expect(error).toMatchObject({ code: FS_FAULT_CODE, side: 'source', faultClass: 'refused', path: TARGET });
    expect(refusalCodeOf(error)).toBe('INPUT_UNREADABLE');
    expect((error as Error).message).toContain('EACCES');
  });

  it('classifies the machine running out while it stats as the run not finishing', () => {
    refuseStat('EMFILE');
    expect(refusalCodeOf(thrownBy(() => requireInputPath(TARGET, TARGET, ABSENT, everywhere('source'))))).toBe('RUN_INCOMPLETE');
  });
});

describe('readInputFile', () => {
  it.each(TEXT_ENCODINGS)('returns the text of a file written in %s, without its mark', (_name, encode) => {
    const file = safePath.join(scratch.create(), 'README.md');
    nodeFs.writeFileSync(file, encode('d\u00e9j\u00e0 vu'));
    expect(readInputFile(file, ABSENT)).toBe('d\u00e9j\u00e0 vu');
  });

  it('refuses an absent file under the refusal its origin owes, with the caller\'s message', () => {
    const error = thrownBy(() => readInputFile(safePath.join(scratch.create(), 'none'), ABSENT));
    expect(refusalCodeOf(error)).toBe('CONFIG_INVALID');
    expect((error as Error).message).toBe(ABSENT.message);
  });

  it('classifies a directory in its place as the input\'s: INPUT_UNREADABLE', () => {
    const error = thrownBy(() => readInputFile(TARGET, ABSENT));
    expect(error).toMatchObject({ code: FS_FAULT_CODE, side: 'source', faultClass: 'wrong-type' });
    expect(refusalCodeOf(error)).toBe('INPUT_UNREADABLE');
  });
});

// Modes bind neither on Windows nor for root.
describe.skipIf(CANNOT_DENY_READS)('assertReadableDirectoryArgument', () => {
  // `r--`: it lists its names, and nothing in it can be opened. `-wx`: the reverse.
  it.each([0o400, 0o300])('refuses a directory of mode %o, which cannot be both listed and entered', (mode) => {
    const dir = scratch.create();
    nodeFs.chmodSync(dir, mode);
    try {
      expect(refusalCodeOf(thrownBy(() => assertReadableDirectoryArgument(dir)))).toBe('INPUT_UNREADABLE');
    } finally {
      nodeFs.chmodSync(dir, 0o700);
    }
    expect(assertReadableDirectoryArgument(dir)).toBe(dir);
  });
});

describe('configNamedFileAbsent', () => {
  it('is the config\'s mistake, naming the key and the file', () => {
    expect(configNamedFileAbsent('publish.changelog', 'CHANGES.md')).toStrictEqual({
      origin: 'config',
      message: 'publish.changelog names CHANGES.md, which does not exist.',
    });
  });
});
