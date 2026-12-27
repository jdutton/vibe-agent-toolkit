/**
 * A `resources.checks` entry of the repo's own `vibe-agent-toolkit.config.yaml`, run as the
 * `vat resources check` it ships as.
 *
 * Each case writes a small tree and a config whose checks block is READ FROM the repo's config at
 * run time, so a case exercises the shipped statement, never a copy of it that could drift.
 *
 * The command runs in this process (`--budget 0`): what a case claims is what the statement answers
 * over its tree. Each suite's first passing and first failing case go through the CLI, supervised as
 * an operator's run is, so its document and exit code are held there too.
 */

import { spawnSync } from 'node:child_process';

import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { expect, onTestFinished } from 'vitest';
import yaml from 'yaml';

import { checkCommand } from '../../src/commands/resources/check.js';
import {
  cleanupTestTempDir,
  createTestTempDir,
  fs,
  getBinPath,
  getMonorepoRoot,
  safePath,
  writeFileTree,
} from '../system/test-common.js';
import { executeCli } from '../system/test-helpers/index.js';

import { useScratchTmpdir } from './scratch-tmpdir.js';
import { captureCommand } from './stdout-capture.js';

const CONFIG_FILE = 'vibe-agent-toolkit.config.yaml';
const binPath = getBinPath(import.meta.url);

/** A file's content: an object as JSON, a string verbatim (so a case can write one that does not parse), `null` for absent. */
export type CaseFile = Record<string, unknown> | string | null;
export type CaseTree = Readonly<Record<string, CaseFile>>;
/** A `resources.extractors.data` block: its glob lists, and `allowEmpty: true`. */
export type DataBlock = Readonly<Record<string, readonly string[] | true>>;

export interface ShippedCheckCase {
  name: string;
  /** Files changed from the suite's base tree; `null` removes one. */
  files: CaseTree;
  /** A `resources.extractors.data` block for the case's config, replacing the suite's, when the case re-routes a file. */
  data?: DataBlock;
  /** The suite's findings as `[location, problem]`, in order; `broken` when the check must not run. */
  expected: ReadonlyArray<readonly [string, string]> | { broken: string };
  /**
   * The `examined` count each named check publishes. A 0 also expects that check's
   * `RESOURCE_CHECK_EXAMINED_NOTHING` finding, and no other check's.
   */
  examined?: Readonly<Record<string, number>>;
  /** The one finding outside the suite's checks that the case's tree must raise, failing the run whatever the checks find. */
  runFailsOn?: { readonly code: string; readonly location: string };
}

/** Text no data variant parses (JSON, JSONC, JSON Lines or YAML): a mapping never closed. */
export const UNPARSEABLE = '{ "broken": ';

/**
 * A case whose `path` does not parse: the run fails on that file's one DATA_FILE_NO_ROWS finding, and
 * the suite's checks report only `expected`, their findings over the other files. A file with no rows
 * is never a subject of a check, so a check that reports one has taken its subjects from every routed
 * path instead of from `data__routes WHERE state = 'facts'`.
 */
export function brokenSubjectCase(
  name: string,
  path: string,
  rest: { files?: CaseTree; expected?: ReadonlyArray<readonly [string, string]> } = {},
): ShippedCheckCase {
  return {
    name,
    files: { ...rest.files, [path]: UNPARSEABLE },
    expected: rest.expected ?? [],
    runFailsOn: { code: 'DATA_FILE_NO_ROWS', location: path },
  };
}

interface ShippedCheckSuite {
  /** The `resources.checks` entries under test, by name; all of them run in every case. */
  checks: readonly string[];
  /** The tree every case starts from. */
  base: CaseTree;
  /** The `resources.extractors.data` block every case's config carries unless the case sets its own. */
  data?: DataBlock;
  cases: readonly ShippedCheckCase[];
  /** Names the suite's scratch and temp directories, so a leaked one names its suite. */
  prefix: string;
}

interface RepoConfig {
  resources?: { checks?: Record<string, unknown>; extractors?: { data?: DataBlock } };
}

/** The repo's own config, read at run time. */
function repoConfig(): RepoConfig {
  const text = fs.readFileSync(safePath.join(getMonorepoRoot(import.meta.url), CONFIG_FILE), 'utf-8');
  return yaml.parse(text) as RepoConfig;
}

/** The repo's own `resources.extractors.data` block, so a suite can run on the routing it ships. */
export function shippedDataBlock(): DataBlock {
  const data = repoConfig().resources?.extractors?.data;
  if (data === undefined) throw new Error(`${CONFIG_FILE} declares no resources.extractors.data`);
  return data;
}

/** The shipped checks, as the repo's own config declares them. */
function shippedChecks(names: readonly string[]): Record<string, unknown> {
  const config = repoConfig();
  const checks: Record<string, unknown> = {};
  for (const name of names) {
    const check = config.resources?.checks?.[name];
    if (check === undefined) throw new Error(`${CONFIG_FILE} declares no resources.checks.${name}`);
    checks[name] = check;
  }
  return checks;
}

/** A case file's text: an object as pretty JSON, a string verbatim. */
export function fileText(content: Record<string, unknown> | string): string {
  return typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
}

/** One finding, as the check document carries it. */
interface Finding {
  code: string;
  check?: string;
  location?: string;
  evidence?: { problem?: unknown };
  reason?: unknown;
}

/** One rule's entry in the check document's `data.checks`. */
interface CheckEntry {
  name: string;
  examined?: number;
}

const EXAMINED_NOTHING = 'RESOURCE_CHECK_EXAMINED_NOTHING';

/** How one run of the command ended, and the document it published. */
interface CheckRun {
  readonly status: number | null | undefined;
  readonly stdout: string;
}

/** `vat resources check` over a tree, in a process of its own. */
function checkThroughCli(dir: string): Promise<CheckRun> {
  return Promise.resolve(executeCli(binPath, ['resources', 'check'], { cwd: dir }));
}

/** The same command over a tree in this process, its unsupervised form. */
async function checkInProcess(dir: string): Promise<CheckRun> {
  const { exited, stdout } = await captureCommand(() => checkCommand(dir, { budget: '0' }));
  return { status: exited, stdout };
}

/** The cases a suite runs through the CLI: its first that passes, and its first that reports a finding. */
function casesThroughCli({ cases }: ShippedCheckSuite): ReadonlySet<ShippedCheckCase | undefined> {
  const reports = ({ expected }: ShippedCheckCase): boolean => Array.isArray(expected) && expected.length > 0;
  return new Set([cases[0], cases.find((checkCase) => reports(checkCase))]);
}

/** Write the case's tree under a fresh git repository and run `vat resources check` over it. */
async function runCase(
  dir: string,
  suite: ShippedCheckSuite,
  { files, data = suite.data }: ShippedCheckCase,
  check: (dir: string) => Promise<CheckRun>,
): Promise<CheckRun & { findings: Finding[]; checks: CheckEntry[] }> {
  const resources = { checks: shippedChecks(suite.checks), ...(data === undefined ? {} : { extractors: { data } }) };
  const tree: Record<string, string> = { [CONFIG_FILE]: yaml.stringify({ resources }) };
  for (const [path, content] of Object.entries({ ...suite.base, ...files })) {
    if (content !== null) tree[path] = fileText(content);
  }
  writeFileTree(dir, tree);
  spawnSync(gitExecutable(), ['init', '--quiet'], { cwd: dir });
  const result = await check(dir);
  // The first document is the command's: in process, the stubbed exit throws into its `catch`, which writes another.
  const doc = (yaml.parseAllDocuments(result.stdout)[0]?.toJS() ?? {}) as { findings?: Finding[]; data?: { checks?: CheckEntry[] } };
  return { status: result.status, findings: doc.findings ?? [], checks: doc.data?.checks ?? [], stdout: result.stdout };
}

/**
 * The body of one case's test, for `it.each(suite.cases)('$name', shippedCheckTest(suite))` inside
 * the suite's `describe`: it pins the checks' findings, or their refusal. Call it in the `describe`
 * callback, so the scratch temp directory it registers covers exactly the suite's tests.
 */
export function shippedCheckTest(suite: ShippedCheckSuite): (checkCase: ShippedCheckCase) => Promise<void> {
  useScratchTmpdir(`vat-scratch-${suite.prefix}-`);
  const codes = new Set(suite.checks.map((name) => `CUSTOM:${name}`));
  const throughCli = casesThroughCli(suite);

  return async (checkCase) => {
    const { expected, examined } = checkCase;
    const dir = createTestTempDir(`vat-${suite.prefix}-`);
    onTestFinished(() => cleanupTestTempDir(dir));
    const { status, findings, checks, stdout } = await runCase(dir, suite, checkCase, throughCli.has(checkCase) ? checkThroughCli : checkInProcess);
    const ours = findings.filter((f) => codes.has(f.code));

    if (Array.isArray(expected)) {
      expect(ours.map((f) => [f.location, f.evidence?.problem]), stdout).toStrictEqual(expected);
      const { runFailsOn } = checkCase;
      if (runFailsOn !== undefined) {
        const raised = findings.filter((f) => f.code === runFailsOn.code).map((f) => f.location);
        expect(raised, stdout).toStrictEqual([runFailsOn.location]);
      }
      const empty = examined === undefined ? [] : Object.keys(examined).filter((name) => examined[name] === 0);
      if (examined !== undefined) {
        const counted = Object.fromEntries(Object.keys(examined).map((name) => [name, checks.find((c) => c.name === name)?.examined]));
        expect(counted, stdout).toStrictEqual(examined);
        expect(findings.filter((f) => f.code === EXAMINED_NOTHING).map((f) => f.check), stdout).toStrictEqual(empty);
      }
      expect(status, stdout).toBe(expected.length === 0 && empty.length === 0 && runFailsOn === undefined ? 0 : 1);
      return;
    }
    const { broken } = expected as { broken: string };
    expect(status, stdout).toBe(1);
    expect(ours, stdout).toStrictEqual([]);
    const brokenFinding = findings.find((f) => f.code === 'RESOURCE_CHECK_BROKEN');
    expect(JSON.stringify(brokenFinding?.reason), stdout).toContain(broken);
  };
}
