/**
 * `io/only-in-io-files` as `eslint.config.js` sets it, fired on planted code: which files it reaches,
 * what the listed ones may do, and which comments turn it off. What counts as a use is the scan's, and
 * `io-boundary/scan.test.ts` runs every one of its cases through the rule too. Last, that it judges every
 * shipping file.
 *
 * Integration tier: it loads the repo's whole ESLint config. The rule reads syntax alone, so a planted
 * file need not exist on disk. What it reads outside `packages/` must be an input of
 * `dev-tools#test:integration` in `turbo.json`.
 */

import { isDeepStrictEqual } from 'node:util';

import { safePath } from '@vibe-agent-toolkit/utils';
import { ESLint, type Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { IO_FILES } from '../../src/io-boundary/io-set.cjs';
import { ioFileFindings } from '../../src/io-boundary/only-in-io-files.cjs';
import { readScanSources, scanSources } from '../../src/io-boundary/scan.js';
import { readWorkspaceGraph } from '../../src/workspace-graph.js';
import { NO_TYPED_PROGRAM, syntaxRuleLinter } from '../eslint-clean-files.js';
import { HAND_WRITTEN_BINS, PLANTED, PLANTED_USE } from '../io-boundary/planted-use.js';

const RULE = 'io/only-in-io-files';
const NO_DISABLE = 'eslint-comments/no-restricted-disable';
const FILE = 'packages/cli/src/commands/planted.ts';
const FS_PRIMITIVES = 'packages/utils/src/io/fs/primitives.ts';
const IO_REMEDY = 'do it through @vibe-agent-toolkit/utils/io';
const READS = "import { readFileSync } from 'node:fs';\nexport const read = readFileSync;\n";
const REQUIRES = "module.exports = require('node:fs').readFileSync;\n";
const READ_USE = `${RULE}: \`builtin node:fs#readFileSync\` is direct I/O; ${IO_REMEDY}`;

/** A comment that can turn a rule off for a file whose config has it on. */
const ESLINT_COMMENT = /\/[/*]\s*eslint\b/;

const findingsOf = syntaxRuleLinter(PROJECT_ROOT, [RULE, NO_DISABLE]);

describe('the I/O rule', () => {
  it.each([
    ['packages/cli/src/planted.ts', READS],
    ['packages/cli/src/planted.cts', READS],
    ['packages/cli/src/planted.mts', READS],
    ['packages/cli/src/planted.js', READS],
    ['packages/cli/src/planted.mjs', READS],
    ['packages/cli/src/planted.cjs', REQUIRES],
    ['packages/utils/eslint/rules/planted.cjs', REQUIRES],
    ['packages/utils/src/planted.ts', READS],
    ['packages/resource-compiler/language-service.js', READS],
  ])('refuses a read of a file in %s', async (file, code) => {
    expect(await findingsOf(file, code)).toEqual([expect.stringMatching(/^io\/only-in-io-files: `builtin node:fs#(?:readFileSync|\*)` is direct I\/O/)]);
  });

  it('says what to use instead, and at which line', async () => {
    expect(await findingsOf(FILE, READS)).toEqual([READ_USE]);
  });

  it('refuses a new primitives file until it has a row, and points a neighbour at the primitives', async () => {
    const where = "call it from the area's primitives.ts";
    expect(await findingsOf('packages/utils/src/io/planted/primitives.ts', READS)).toEqual([expect.stringContaining(where)]);
    expect(await findingsOf('packages/utils/src/io/fs/planted.ts', READS)).toEqual([expect.stringContaining(where)]);
  });

  it('refuses in a listed file what its row does not name, and a name of its row that it does not use', async () => {
    const names = IO_FILES.find(({ file }) => file === FS_PRIMITIVES)?.uses ?? [];
    const unused = names.map((name) => expect.stringContaining(`\`${name}\` is in this file's row of IO_FILES`));
    expect(names).not.toEqual([]);
    expect(await findingsOf(FS_PRIMITIVES, "import tar from 'tar';\nexport const x = tar;\n")).toEqual([expect.stringContaining('`package tar` is direct I/O'), ...unused]);
  });

  it.each([
    'packages/cli/test/planted.test.ts',
    'packages/utils/src/testing/planted.ts',
    'packages/utils/src/testing.ts',
    'packages/utils/src/test-helpers.ts',
    'packages/dev-tools/src/planted.ts',
    'packages/lab/src/planted.ts',
  ])('says nothing in %s, which no user runs', async (file) => {
    expect(await findingsOf(file, READS)).toEqual([]);
  });

  it('refuses the test support those files hold to a shipping file', async () => {
    expect(await findingsOf(FILE, "import { plantFiles } from '@vibe-agent-toolkit/utils/testing';\nexport const x = plantFiles;\n")).toEqual([expect.stringContaining('is for tests only')]);
  });

  it.each([
    ['a read by an allowed name', 'export const x: unknown = (globalThis as { gc?: unknown }).gc;\n', []],
    ['an assignment by an allowed name', '(globalThis as { planted?: number }).planted = 1;\n', []],
    ['a read of fetch', 'export const x: unknown = globalThis.fetch;\n', ['global fetch']],
    ['an assignment of fetch', 'globalThis.fetch = undefined as never;\n', ['global fetch']],
    ['the object handed on', 'export const x: unknown = globalThis;\n', ['value globalThis']],
  ])('judges globalThis by the name used: %s', async (_what, code, uses) => {
    expect(await findingsOf(FILE, code)).toEqual(uses.map((use) => expect.stringContaining(`\`${use}\``)));
  });
});

const off = `/* eslint ${RULE}: off */\n`;
const disabled = `/* eslint-disable ${RULE} -- planted */\n`;

describe('a comment that turns the I/O rule off', () => {
  it.each([
    ['a disable that names it', disabled + READS],
    ['a disable of one line', READS.replace(';', `; // eslint-disable-line ${RULE} -- planted`)],
    ['a disable of the next line', `// eslint-disable-next-line ${RULE} -- planted\n${READS}`],
    ['a disable of every rule', `/* eslint-disable -- planted */\n${READS}`],
  ])('is refused: %s', async (_what, code) => {
    // A bare disable silences the refusal too, unless that is reported on the comment itself.
    expect(await findingsOf(FILE, code)).toEqual([expect.stringContaining(`${NO_DISABLE}: `)]);
  });

  it.each([
    ['it set to off', off + READS],
    ['it set to 0', off.replace('off', '0') + READS],
    ['the refusal set to off first', `/* eslint ${NO_DISABLE}: off */\n${disabled}${READS}`],
    ['the refusal disabled first', `/* eslint-disable ${NO_DISABLE} -- planted */\n${disabled}${READS}`],
    ['both disabled in one comment', `/* eslint-disable ${NO_DISABLE}, ${RULE} -- planted */\n${READS}`],
  ])('passes lint, and the boundary test sees the use all the same: %s', async (_what, code) => {
    expect(await findingsOf(FILE, code)).toEqual([]);
    const { uses } = scanSources(new Map([[FILE, code]]));
    expect(ioFileFindings(FILE, uses, IO_FILES).map(({ message }) => message)).toEqual([expect.stringContaining(IO_REMEDY)]);
  });
});

describe('the I/O rule over the real tree', () => {
  // The rule and this scan share one scanner, so what is left to differ is whether the rule runs. The
  // config says so for every file; one file of each distinct config, and each file with an ESLint comment,
  // is linted with a use planted in it.
  it('judges every shipping file but the bins', async () => {
    const sources = readScanSources(readWorkspaceGraph(PROJECT_ROOT).packages);
    const eslint = new ESLint({ cwd: PROJECT_ROOT, ruleFilter: ({ ruleId }) => ruleId === RULE, overrideConfig: [NO_TYPED_PROGRAM] });
    const pathOf = (file: string): string => safePath.join(PROJECT_ROOT, file);
    const files = [...sources.keys()].filter((file) => !HAND_WRITTEN_BINS.includes(file));
    const configs = new Map(await Promise.all(files.map(async (file) => [file, (await eslint.calculateConfigForFile(pathOf(file))) as Linter.Config | undefined] as const)));
    expect(files.length).toBeGreaterThan(IO_FILES.length);
    expect(files.filter((file) => !isDeepStrictEqual(configs.get(file)?.rules?.[RULE], [2, { files: IO_FILES }]))).toEqual([]);

    const onePerConfig = new Map(files.map((file) => [`${file.slice(file.lastIndexOf('.'))} ${JSON.stringify(configs.get(file))}`, file]));
    const linted = new Set([...onePerConfig.values(), ...files.filter((file) => ESLINT_COMMENT.test(sources.get(file) ?? ''))]);
    const reported = await Promise.all([...linted].map(async (file) => {
      const [result] = await eslint.lintText(`${sources.get(file) ?? ''}${PLANTED}`, { filePath: pathOf(file) });
      return { file, uses: result?.messages.map(({ message }) => /^`([^`]+)`/.exec(message)?.[1] ?? message) };
    }));
    expect(reported.filter(({ uses }) => !isDeepStrictEqual(uses, [PLANTED_USE]))).toEqual([]);
  });
});
