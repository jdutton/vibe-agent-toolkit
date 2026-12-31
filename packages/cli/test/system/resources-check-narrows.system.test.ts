/**
 * `vat resources check --check <name>` plans from the named check alone, and the check answers as its
 * part of a full run does: the same findings, severity, rows and examined count. What a narrowed run
 * leaves out is work, and findings about inputs the check does not read. It never adds a finding.
 * The contract, and the two messages that may be worded otherwise, are in `docs/architecture/cli.md`.
 *
 * In process, over committed trees, through the function both the supervised child and
 * `--budget 0` run. In the system tier for its time: one full run on an empty store, then one run per
 * check.
 */

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { allDerivedSpecs, BUILTIN_CHECK_NAMES } from '@vibe-agent-toolkit/resources';
import { compareCodeUnits, readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest, overOutputRowsMarkdown } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runOutcome } from '../../src/commands/resources/check.js';
import { onStore, queryLaneDirs } from '../helpers/query-lane-asks.js';
import { writeCorpus } from '../test-helpers.js';

const DATA_NO_ROWS = 'DATA_FILE_NO_ROWS config/broken.json';
const TS_NO_ROWS = 'TS_FILE_NO_ROWS scratch/broken.ts';
const INERT_GLOB = 'DATA_INCLUDE_GLOB_INERT ';

const GLOB_INERT = 'claude-rule-glob-inert';
const FRONTMATTER_INVALID = 'claude-rule-frontmatter-invalid';

const LINK = symlinkCapability();

/** A file for every built-in to find, one broken file per row-set instance, and an include glob that routes nothing. */
const TREE: Readonly<Record<string, string>> = {
  'vibe-agent-toolkit.config.yaml': 'resources:\n  include: ["**/*.md"]\n  extractors:\n    data:\n      include: ["none/*.json", "config/*.json"]\n',
  'CLAUDE.md': '# Project\n\n@docs/guide.md\n',
  '.claude/rules/inert.md': '---\npaths: ["nowhere/**"]\n---\n# Inert\n',
  '.claude/rules/unreadable.md': '---\npaths: [*.ts\n---\n# Unreadable\n',
  'docs/guide.md': '# Guide\n\nSee [one](./one.md) and [gone](./gone.md).\n',
  'docs/one.md': '# One\n\n## Detail\n',
  'config/broken.json': '{"a": \n',
  'config/good.json': '{"name": "good"}\n',
  'package.json': '{ "name": "root", "private": true, "workspaces": ["pkg/*"], "scripts": { "typecheck": "tsc -p tsconfig.json" } }\n',
  'pkg/a/package.json': '{ "name": "a", "dependencies": { "b": "workspace:*" } }\n',
  'pkg/b/package.json': '{ "name": "b", "main": "./index.ts" }\n',
  'pkg/b/index.ts': "import { c } from './c.js';\nexport const b = c;\n",
  'pkg/b/c.ts': 'export const c = 1;\n',
  'scratch/broken.ts': 'export const = ;\n',
  'tsconfig.json': '{ "compilerOptions": { "module": "nodenext" }, "include": ["pkg"] }\n',
};

/** A declared check, with what a narrowed run of it says beside its own findings: only what it reads. */
interface NarrowCase {
  readonly sql: string;
  readonly examined?: string;
  /** The findings that belong to no check, as `code path`. */
  readonly inputs: readonly string[];
}

const PATHS_SQL = "SELECT path FROM resource_realizations WHERE path LIKE 'docs/%'";

const CASES = {
  paths: { sql: PATHS_SQL, inputs: [] },
  severity: { sql: "SELECT DISTINCT path, 'warning' AS finding_severity FROM resource_realizations WHERE path = 'docs/one.md'", inputs: [] },
  sections: { sql: 'SELECT * FROM blob_sections', inputs: [] },
  links: { sql: 'SELECT * FROM edges', inputs: [] },
  loads: { sql: 'SELECT * FROM claude_context_loads', inputs: [] },
  changed: { sql: 'SELECT path, status FROM changed_files', inputs: [] },
  data: { sql: "SELECT path, value FROM data__values WHERE pointer = '/name'", inputs: [DATA_NO_ROWS, INERT_GLOB] },
  // Only its examined statement reads the data instance.
  'examined-data': { sql: PATHS_SQL, examined: 'SELECT COUNT(*) FROM data__files', inputs: [DATA_NO_ROWS, INERT_GLOB] },
  'examined-nothing': { sql: PATHS_SQL, examined: "SELECT COUNT(*) FROM resource_realizations WHERE path = 'absent'", inputs: [] },
  'examined-no-data': { sql: PATHS_SQL, examined: "SELECT COUNT(*) FROM data__routes WHERE path = 'absent'", inputs: [DATA_NO_ROWS, INERT_GLOB] },
  // The workspace step reads the package files, not `config/broken.json`.
  workspace: { sql: 'SELECT name FROM workspace_packages', inputs: [INERT_GLOB] },
  // The tsconfig step reads no more of the data instance than the package files and the configs.
  tsconfig: { sql: 'SELECT * FROM tsconfig_configs', inputs: [INERT_GLOB] },
  'git-content': { sql: 'SELECT * FROM git_content', inputs: [] },
  ts: { sql: 'SELECT path, specifier FROM ts_imports', inputs: [TS_NO_ROWS] },
  'ts-graph': { sql: 'SELECT * FROM ts_import_targets', inputs: [TS_NO_ROWS, INERT_GLOB] },
  'data-and-ts': { sql: 'SELECT path FROM data__routes UNION SELECT path FROM ts__routes', inputs: [DATA_NO_ROWS, TS_NO_ROWS, INERT_GLOB] },
  'broken-column': { sql: 'SELECT nope FROM blobs', inputs: [] },
  'broken-relation': { sql: 'SELECT path FROM no_such_relation', inputs: [] },
} as const satisfies Readonly<Record<string, NarrowCase>>;

const DECLARED: Readonly<Record<string, ResourceCheck>> = Object.fromEntries(
  Object.entries<NarrowCase>(CASES).map(([name, { sql, examined }]) => [name, { description: name, sql, ...(examined === undefined ? {} : { examined }) }]),
);

const noop = (): void => undefined;

/** The built-ins that find something in {@link TREE} on this host: one needs a symbolic link. */
const FINDING_BUILTINS = BUILTIN_CHECK_NAMES.filter((name) => LINK !== null || name !== 'claude-rule-link-unchecked');

/** One run of the verb's work: every check, or the one named. */
async function run(root: string, only?: string, checks = DECLARED): Promise<{
  issues: readonly { code: string; check?: string | undefined; location?: string | undefined; fix?: string | undefined }[];
  checks: readonly Record<string, unknown>[];
  population: string;
  lenses: readonly string[];
}> {
  const { issues, costs, population, lensesEvaluated } = await runOutcome({
    root, checks, only: only === undefined ? undefined : [only], base: 'HEAD', logger: { info: noop, warn: noop, error: noop, debug: noop }, validation: undefined, onProgress: undefined, watched: undefined, observed: undefined,
  });
  return { issues, checks: costs.map((cost) => ({ ...cost, durationMs: 0 })), population, lenses: lensesEvaluated };
}

type Run = Awaited<ReturnType<typeof run>>;

/** The findings and cost record of one check. */
function partOf({ issues, checks }: Run, name: string): unknown {
  return { issues: issues.filter(({ check }) => check === name), checks: checks.filter((cost) => cost['name'] === name) };
}

/** The findings that belong to no check, as `code path`, sorted. */
function inputsOf({ issues }: Run): string[] {
  return issues.filter(({ check }) => check === undefined).map(({ code, location }) => `${code} ${location ?? ''}`).toSorted(compareCodeUnits);
}

const dirs = queryLaneDirs();
let root = '';
let cache = '';
let full: Run;
/** What the full run, on an empty store, counted. */
let fullWork: ReturnType<typeof readWorkCounters>;

/** One run on an empty store, with what it counted; the suite's store is the lane's again after it. */
async function counted(only: string): Promise<{ work: ReturnType<typeof readWorkCounters>; lenses: readonly string[] }> {
  dirs.freshCache();
  __resetWorkCountersForTest();
  try {
    const { lenses } = await run(root, only);
    return { work: readWorkCounters(), lenses };
  } finally {
    vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
  }
}

beforeAll(async () => {
  root = dirs.plantTree(TREE);
  writeCorpus(root, { 'untracked.md': '# Untracked\n' });
  if (LINK !== null) createSymlink(LINK, safePath.join(root, 'docs/one.md'), safePath.join(root, '.claude/rules/linked.md'), 'file');
  cache = dirs.freshCache();
  __resetWorkCountersForTest();
  full = await run(root);
  fullWork = readWorkCounters();
});

afterAll(() => {
  vi.unstubAllEnvs();
  dirs.removeAll();
});

describe('a check run alone', () => {
  it('has a full run to be held to, in which every check has something to say', () => {
    expect(inputsOf(full)).toEqual([DATA_NO_ROWS, INERT_GLOB, TS_NO_ROWS].toSorted(compareCodeUnits));
    for (const name of [...FINDING_BUILTINS, ...Object.keys(CASES)]) {
      expect(full.issues.filter(({ check }) => check === name), name).not.toEqual([]);
    }
    const codesOf = (name: string): string[] => full.issues.filter(({ check }) => check === name).map(({ code }) => code);
    for (const name of ['examined-nothing', 'examined-no-data']) expect(codesOf(name)).toContain('RESOURCE_CHECK_EXAMINED_NOTHING');
    expect(Object.keys(CASES).filter((name) => codesOf(name).includes('RESOURCE_CHECK_BROKEN'))).toEqual(['broken-column', 'broken-relation']);
  });

  it('has a case for every producer of a derived relation in the registry', () => {
    const named = Object.values<NarrowCase>(CASES).map(({ sql, examined }) => `${sql} ${examined ?? ''}`);
    const covered = new Set(allDerivedSpecs().filter(({ name }) => named.some((text) => text.split(/\W+/u).includes(name))).map(({ producer }) => producer));
    expect(allDerivedSpecs().filter(({ producer }) => !covered.has(producer)).map(({ producer, name }) => `${producer}: ${name}`)).toEqual([]);
  });

  it.each([
    ...BUILTIN_CHECK_NAMES.map((name) => [name, []] as const),
    ...Object.entries<NarrowCase>(CASES).map(([name, { inputs }]) => [name, inputs] as const),
  ])('%s answers as in the full run, beside the findings about what it reads', async (name, inputs) => {
    const alone = await run(root, name);

    expect(partOf(alone, name)).toEqual(partOf(full, name));
    expect(alone.checks).toHaveLength(1);
    expect(inputsOf(alone)).toEqual([...inputs].toSorted(compareCodeUnits));
    // Word for word one of the full run's: a narrowed run adds nothing.
    for (const issue of alone.issues) expect(full.issues).toContainEqual(issue);
  });
});

describe('the work of a check run alone', () => {
  it('extracts no row set, resolves no graph and evaluates no lens for a check over paths, nor for a built-in', async () => {
    expect(full.lenses).toHaveLength(3);
    expect(fullWork['rowSet.extracted'], 'the premise').toBeGreaterThan(0);
    expect(fullWork['reduce.tsResolve.subjectsRecomputed'], 'the premise').toBeGreaterThan(0);

    for (const name of ['paths', GLOB_INERT]) {
      // One run at a time: the counters are the process's.
      const { work, lenses } = await counted(name);
      expect(lenses, name).toEqual([]);
      expect([work['rowSet.extracted'], work['reduce.tsResolve.subjectsRecomputed'], work['reduce.tsconfig.subjectsRecomputed']], name).toEqual([0, 0, 0]);
    }
  });

  it('extracts the TypeScript files alone for a check over their imports', async () => {
    const { work, lenses } = await counted('ts');

    expect(lenses).toEqual([]);
    // The two `pkg/b` files; `scratch/broken.ts` has no rows.
    expect(work['rowSet.extracted']).toBe(2);
    expect(work['reduce.tsResolve.subjectsRecomputed']).toBe(0);
  });
});

describe('a stored row lost since it was filed', () => {
  it.each([
    ['a check over paths', 'paths', 'resource_realizations', '"groupId", "groupOrdinal"'],
    ['a check over sections', 'sections', 'blob_sections', '"blobId", "ordinal"'],
    ['the inert-glob built-in', GLOB_INERT, 'claude_rule_patterns', '"groupId", "groupOrdinal"'],
    ['the frontmatter built-in', FRONTMATTER_INVALID, 'blobs', '"blobId"'],
  ])('%s, run alone, notices one of its own, and answers whole', async (_check, name, relation, key) => {
    expect((await run(root, name)).population, 'the premise: the store serves the tree').toBe('store');
    onStore(cache, (database) => {
      expect(Number(database.prepare(`DELETE FROM "${relation}" WHERE (${key}) IN (SELECT ${key} FROM "${relation}" LIMIT 1)`).run().changes)).toBe(1);
    });

    const alone = await run(root, name);
    expect(alone.population).toBe('derived');
    expect(partOf(alone, name)).toEqual(partOf(full, name));
  });
});

describe('a file the population did not admit', () => {
  it('is reported by a run of one check, since every check ranges over the population', async () => {
    const refusing = dirs.plantTree({ 'refused.md': overOutputRowsMarkdown(null) });
    const checks = { paths: { description: 'paths', sql: PATHS_SQL } };
    const whole = await run(refusing, undefined, checks);

    expect(inputsOf(whole)).toHaveLength(1);
    expect(inputsOf(await run(refusing, 'paths', checks))).toEqual(inputsOf(whole));
  });
});

describe('a malformed root input of the workspace and tsconfig steps', () => {
  it.each(['package.json', 'tsconfig.json'])('%s: a check over data alone is told the full run\'s fix, never to route it away', async (path) => {
    const broken = dirs.plantTree({
      'package.json': '{ "scripts": { "typecheck": "tsc -p tsconfig.json" } }\n',
      'tsconfig.json': '{ "files": [] }\n',
      [path]: '{\n',
    });
    const checks = { data: { description: 'data', sql: CASES.data.sql }, tsconfig: { description: 'tsconfig', sql: CASES.tsconfig.sql } };
    const fixes = async (only?: string): Promise<unknown> =>
      (await run(broken, only, checks)).issues.filter(({ code }) => code === 'DATA_FILE_NO_ROWS').map(({ location, fix }) => [location, fix]);

    const whole = await fixes();
    expect(whole).toEqual([[path, 'fix the file']]);
    expect(await fixes('data')).toEqual(whole);
    expect(await fixes('tsconfig')).toEqual(whole);
  });
});
