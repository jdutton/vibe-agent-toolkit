/**
 * The I/O boundary over the real tree. Integration tier because it reads and parses every shipping
 * source; the planted violations that prove each check red are unit tests (`test/io-boundary/`).
 *
 * Every check shares one file listing (`shippingCodeSources`) and one parse per file (`sourceOf`),
 * both memoised for the life of the test file. What it reads outside `packages/` must be an input
 * of `dev-tools#test:integration` in `turbo.json`, or an edit there replays a cached pass.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import { ESLint, type Linter } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { envNameFindings } from '../../src/io-boundary/env-names.js';
import { ioFilesFindings } from '../../src/io-boundary/io-files.js';
import { ioSetFindings } from '../../src/io-boundary/io-set-findings.js';
import { IO_FILES, IO_SET } from '../../src/io-boundary/io-set.cjs';
import { labelOf } from '../../src/io-boundary/only-in-io-files.cjs';
import { PURPOSE_CALLERS } from '../../src/io-boundary/purpose-callers.generated.js';
import { purposeFindings } from '../../src/io-boundary/purposes.js';
import { REDUCE_SUBJECTS } from '../../src/io-boundary/reduce-subjects.cjs';
import { readScanSources, type Scan, scanSources } from '../../src/io-boundary/scan.js';
import { REDUCE_ZONES, zoneFindings, type ZoneInputs } from '../../src/io-boundary/zones.js';
import { shippingCodeSources } from '../../src/package-sources.js';
import { readWorkspaceGraph, type WorkspacePackage } from '../../src/workspace-graph.js';
import { importRootEslintConfig, NO_TYPED_PROGRAM } from '../eslint-clean-files.js';

const STAND_INS = 'packages/resources/src/projection/ts-stand-ins.ts';
const RECORDED_CALLS = 'packages/utils/src/recorded-calls.ts';
/** The published packages that ship no code, only skills. A package that gains or loses its last source edits this. */
const PACKAGES_WITHOUT_CODE = ['vat-development-agents'];
/** Every bin written by hand, which no build output stands in for. A package that gains or loses one edits this. */
const HAND_WRITTEN_BINS = ['packages/resource-compiler/bin/vat-compile-resources', 'packages/vibe-agent-toolkit/bin/vat'];

const RULE = 'io/only-in-io-files';
/** A use no shipping file makes, on a line of its own whatever the file ends with. */
const PLANTED = '\n;globalThis.fetch;\n';
const PLANTED_USE = 'global fetch';

/** The repository's own ESLint config with only the I/O rule run, and an empty list where the config gives it `IO_FILES`. */
async function linterAllowingNothing(): Promise<ESLint> {
  const { default: blocks } = await importRootEslintConfig<{ default: readonly Linter.Config[] }>();
  const setting = blocks.filter((block) => block.rules?.[RULE] !== undefined);
  expect(setting.map((block) => block.rules?.[RULE])).toEqual([['error', { files: IO_FILES }]]);
  const emptied = blocks.map((block): Linter.Config => (setting.includes(block) ? { ...block, rules: { ...block.rules, [RULE]: ['error', { files: [] }] } } : block));
  return new ESLint({ cwd: PROJECT_ROOT, overrideConfigFile: true, overrideConfig: [...emptied, NO_TYPED_PROGRAM], ruleFilter: ({ ruleId }) => ruleId === RULE });
}

let packages: readonly WorkspacePackage[];
let debt: string;

beforeAll(() => {
  ({ packages } = readWorkspaceGraph(PROJECT_ROOT));
  debt = readFileSync(safePath.join(PROJECT_ROOT, 'docs/contributing/debt.md'), 'utf-8');
});

describe('the I/O of the code VAT ships', () => {
  let sources: ReadonlyMap<string, string>;
  let scan: Scan;

  beforeAll(() => {
    sources = readScanSources(packages);
    scan = scanSources(sources);
  });

  it('is read from every published package and every hand-written bin', () => {
    const scanned = new Set([...sources.keys()].map((file) => /^packages\/([^/]+)\//.exec(file)?.[1]));
    const published = packages.filter((each) => !each.isPrivate).map((each) => each.dir);
    expect(published.filter((dir) => !scanned.has(dir))).toEqual(PACKAGES_WITHOUT_CODE);
    expect([...sources.keys()].filter((file) => /^packages\/[^/]+\/bin\//.test(file)).toSorted(compareCodeUnits)).toEqual(HAND_WRITTEN_BINS);
  });

  it('loads no module and declares no dependency the I/O set has not classified', () => {
    expect(ioSetFindings({ ioSet: IO_SET, packages, specifiers: scan.specifiers })).toEqual([]);
  });

  it('is made only in the files IO_FILES lists, each use named there and each name used', () => {
    expect(ioFilesFindings({ scanned: sources.keys(), uses: scan.uses, ioFiles: IO_FILES })).toEqual([]);
  });

  // ESLint matches files by extension, so it is never asked about a bin.
  it.each(HAND_WRITTEN_BINS)('red: a use planted in the bin %s is named', (bin) => {
    const { uses } = scanSources(new Map([[bin, `${sources.get(bin) ?? ''}${PLANTED}`]]));
    const findings = ioFilesFindings({ scanned: sources.keys(), uses: [...scan.uses, ...uses], ioFiles: IO_FILES });
    expect(findings).toEqual([expect.stringContaining(`\`${PLANTED_USE}\``)]);
    expect(findings[0]?.startsWith(`${bin}:`)).toBe(true);
  });

  // One scanner cannot disagree with itself on what a use is. This fails when a config block, an ignore, a
  // file type or a comment keeps the rule off a file, so every file is given a use to find. What is expected
  // is written in IO_FILES by hand: a name lost from the I/O set is lost to both sides and still fails here.
  it('is what the lint rule reports with no file allowed, in every shipping file but the bins', async () => {
    const files = [...sources.keys()].filter((file) => !HAND_WRITTEN_BINS.includes(file));
    const eslint = await linterAllowingNothing();
    const reported = await Promise.all(files.map(async (file) => {
      const [result] = await eslint.lintText(`${sources.get(file) ?? ''}${PLANTED}`, { filePath: safePath.join(PROJECT_ROOT, file) });
      return (result?.messages ?? []).map(({ message }) => `${file} ${/^`([^`]+)`/.exec(message)?.[1] ?? message}`);
    }));
    const listed = [...IO_FILES.flatMap(({ file, uses }) => uses.map((use) => `${file} ${use}`)), ...files.map((file) => `${file} ${PLANTED_USE}`)];

    expect(files.length).toBeGreaterThan(IO_FILES.length);
    expect(reported.flat().toSorted(compareCodeUnits)).toEqual(listed.toSorted(compareCodeUnits));
    expect(scan.uses.map((use) => `${use.file} ${labelOf(use)}`)).toEqual(IO_FILES.flatMap(({ file, uses }) => uses.map((use) => `${file} ${use}`)).toSorted(compareCodeUnits));
  });

  it('leaves the root on purpose only where the record says', () => {
    expect(purposeFindings(sources, PURPOSE_CALLERS)).toEqual([]);
  });

  it('names every environment variable in the registry, and the registry names no other', () => {
    expect(envNameFindings({ sources, uses: scan.uses })).toEqual([]);
  });
});

describe('the reduce zones of the real tree', () => {
  let inputs: ZoneInputs;

  beforeAll(() => {
    inputs = {
      sources: shippingCodeSources(),
      manifests: new Map(packages.map(({ dir, manifest }) => [dir, manifest])),
      subjects: REDUCE_SUBJECTS,
      zones: REDUCE_ZONES,
      debt,
    };
  });

  const withLine = (file: string, line: string): ZoneInputs['sources'] => new Map([...inputs.sources, [file, `${inputs.sources.get(file) ?? ''}\n${line}\n`]]);

  it('a stored reduce reaches nothing outside its recording handle', () => {
    expect(zoneFindings(inputs)).toEqual([]);
  });

  it('red: a clock read planted in a real helper is named', () => {
    const sources = withLine(STAND_INS, 'export const now = (): number => Date.now();');
    expect(zoneFindings({ ...inputs, sources })).toEqual([`${STAND_INS}: uses the global 'Date', which is not on the pure list; ask the recording handle instead`]);
  });

  it('the recorder a step writes its calls with is pure too: joining a zone, its only finding is that it is unlisted', () => {
    const sources = withLine('packages/resources/src/projection/tsconfig-subject.ts', "export { callsDigest } from '@vibe-agent-toolkit/utils/recorded-calls';");
    expect(zoneFindings({ ...inputs, sources })).toEqual([`${RECORDED_CALLS}: joined the zone of packages/resources/src/projection/tsconfig-subject.ts unlisted; review it, then add it to REDUCE_ZONES`]);
  });
});
