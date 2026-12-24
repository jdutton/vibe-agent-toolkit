/**
 * One file against its row of `IO_FILES`, planted. The scan's own cases go through the rule in
 * `scan.test.ts`, and the repo's config in `integration/only-in-io-files.integration.test.ts`.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { type IoFile, TEST_SUPPORT_LOAD } from '../../src/io-boundary/io-set.cjs';
import { ioFileFindings, networkNameIn, rule, spelled } from '../../src/io-boundary/only-in-io-files.cjs';
import type { Use } from '../../src/io-boundary/scan-file.cjs';

const FILE = 'packages/cli/src/a.ts';
const READ: Use = { file: FILE, kind: 'builtin', member: 'node:fs#readFileSync', line: 7 };
const READ_LABEL = 'builtin node:fs#readFileSync';
const ROW: IoFile = { file: FILE, uses: [READ_LABEL], reason: 'planted' };

/** What {@link ioFileFindings} says of `uses` in `file`, each as `<line>: <message>`. */
function findings(uses: readonly Use[], rows: readonly IoFile[], file = FILE): string[] {
  return ioFileFindings(file, uses, rows).map(({ line, message }) => `${String(line)}: ${message}`);
}

describe('ioFileFindings', () => {
  it('has nothing to say of a file that makes the uses its row names, or none and has no row', () => {
    expect(findings([READ], [ROW])).toEqual([]);
    expect(findings([], [])).toEqual([]);
  });

  it('red: a use in a file with no row', () => {
    expect(findings([READ], [{ ...ROW, file: 'packages/cli/src/b.ts' }])).toEqual([`7: \`${READ_LABEL}\` is direct I/O; do it through @vibe-agent-toolkit/utils/io`]);
  });

  it.each([
    ['another member', { ...READ, member: 'node:fs#rmSync' }],
    ['the same member of another kind', { ...READ, kind: 'package' as const }],
  ])('red: a row covers its own uses only: %s', (_what, use) => {
    expect(findings([READ, use], [ROW])).toEqual([expect.stringContaining(`\`${use.kind} ${use.member}\` is direct I/O`)]);
  });

  it('red: a name the file no longer uses', () => {
    expect(findings([], [ROW])).toEqual([`1: \`${READ_LABEL}\` is in this file's row of IO_FILES (io-set.cjs) and the file does not use it; delete the name`]);
  });

  it('red: test support, and what reaches the network, each with its own remedy', () => {
    expect(findings([{ ...READ, kind: 'load', member: TEST_SUPPORT_LOAD }], [])).toEqual([expect.stringContaining('is for tests only')]);
    expect(findings([{ ...READ, kind: 'global', member: 'fetch' }], [])).toEqual([expect.stringContaining('@vibe-agent-toolkit/utils/net')]);
  });

  it('red: a use beside the primitives of the io module is sent to them', () => {
    expect(findings([READ], [], 'packages/utils/src/io/fs/text-file.ts')).toEqual([expect.stringContaining("the area's primitives.ts")]);
  });
});

describe('networkNameIn', () => {
  it.each([
    ['builtin node:https#get', 'https'],
    ['builtin node:dns/promises#*', 'dns/promises'],
    ['package undici', 'undici'],
    ['global fetch', 'fetch'],
    ['process env:fetch', undefined],
    [READ_LABEL, undefined],
  ])('%s: %s', (label, name) => {
    expect(networkNameIn(label)).toBe(name);
  });
});

describe('spelled', () => {
  it.each([
    [String.raw`d:\a\b.ts`, '/D:/a/b.ts'],
    ['D:/a/b.ts', '/D:/a/b.ts'],
    [String.raw`D:\my repo\b.ts`, '/D:/my repo/b.ts'],
    [String.raw`D:\100%\%20.ts`, '/D:/100%/%20.ts'],
  ])('names the Windows file %s as %s', (path, name) => {
    expect(spelled(path, { windows: true })).toBe(name);
  });
});

/** What the rule says of `code` in `file` when ESLint runs in `cwd` and no file may use anything. */
function messagesIn(cwd: string, file: string, code: string): string[] {
  const config: Linter.Config = {
    plugins: { io: { rules: { 'only-in-io-files': rule } } },
    rules: { 'io/only-in-io-files': ['error', { files: [] }] },
  };
  return new Linter({ cwd }).verify(code, config, { filename: file }).map(({ message }) => message);
}

describe('the rule', () => {
  it('refuses a file it cannot place in the repository, which it would otherwise let through', () => {
    expect(messagesIn(PROJECT_ROOT, safePath.join(PROJECT_ROOT, 'elsewhere/a.js'), 'export {};')).toEqual([expect.stringMatching(/cannot place \S+\/elsewhere\/a\.js/)]);
  });

  // `import.meta` and `__dirname` are real paths, so a link's own path is under neither.
  it.each(['', 'packages/cli'])('judges a file of a checkout opened through a link, from its directory "%s"', (dir) => {
    const link = safePath.resolve('/linked checkout');
    const file = safePath.join(link, 'packages/cli/src/a.js');
    expect(messagesIn(safePath.join(link, dir), file, 'export {};')).toEqual([]);
    expect(messagesIn(safePath.join(link, dir), file, 'process.cwd();')).toEqual([expect.stringContaining('`process cwd` is direct I/O')]);
  });
});
