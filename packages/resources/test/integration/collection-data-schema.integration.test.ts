/**
 * A collection's `validation.dataSchema` validates every data file the collection claims, through
 * `ResourceRegistry.validate`, over a real crawl: findings carry the file, the line of the node and
 * the RFC 6901 field; a file with no value to validate is `DATA_SCHEMA_UNVALIDATED`, never a pass;
 * a declaring collection that claims nothing in a whole-project crawl is `DATA_SCHEMA_INERT`. A
 * collection's `frontmatterSchema` applies only to files with a document parser. A project declaring
 * no `dataSchema` claims, extracts and validates nothing.
 *
 * One tree, built once, and two small trees of their own (a file rewritten under the run, a root
 * below a directory a collection glob names); one crawl (and so one dispatcher) per registry.
 * Measured wall time: 1.5 s for the file, 0.5 s of it in the tests.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { readWorkCounters, safePath, toForwardSlash, WORK_COUNTER_NAMES } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest, CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resolveDataOutputCaps } from '../../src/parse-limits.js';
import { type CrawlDataClaims, ResourceRegistry } from '../../src/resource-registry.js';
import { compileSchema } from '../../src/schema-loader.js';
import type { CollectionConfig, ProjectConfig } from '../../src/schemas/project-config.js';
import type { ValidationResult } from '../../src/schemas/validation-result.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { git } from '../helpers/git-fixture.js';
import { crawlInRun, fromCrawlInRun, withTestPopulation } from '../helpers/population-run.js';
import { writeSchemaFiles } from '../test-helpers.js';

const FM_SCHEMA = 'schemas/fm.json';
const DATA_SCHEMA = 'schemas/data.json';

/** One issue as `ResourceRegistry.validate` reports it. */
type Issue = ValidationResult['issues'][number];

/** The collections of the data-schema config, in config order. */
const DATA_COLLECTIONS: Readonly<Record<string, CollectionConfig>> = {
  cfg: {
    include: ['config/**/*.{md,json,yaml,jsonl}'],
    validation: { frontmatterSchema: FM_SCHEMA, dataSchema: DATA_SCHEMA, mode: 'strict' },
  },
  // A glob without a glob character is a directory in VAT, so the one file is named through `**/`.
  strictname: { include: ['**/config/bad.json'], validation: { dataSchema: 'schemas/strict.json' } },
  idle: { include: ['notes/**/*.md'], validation: { dataSchema: DATA_SCHEMA } },
};

const DATA_CONFIG: ProjectConfig = { resources: { collections: DATA_COLLECTIONS } };

/** {@link DATA_CONFIG} with every `dataSchema` removed. */
const NO_DATA_CONFIG: ProjectConfig = {
  resources: {
    collections: {
      cfg: { include: ['config/**/*.{md,json,yaml,jsonl}'], validation: { frontmatterSchema: FM_SCHEMA, mode: 'strict' } },
      strictname: { include: ['**/config/bad.json'] },
      idle: { include: ['notes/**/*.md'] },
    },
  },
};

/** Markdown and JSON are resources by `resources.include`; one collection checks frontmatter only. */
const FM_ONLY_CONFIG: ProjectConfig = {
  resources: {
    include: ['**/*.md', '**/*.json'],
    collections: { fmonly: { include: ['config/**', 'fm/**'], validation: { frontmatterSchema: FM_SCHEMA } } },
  },
};

const WHOLE: CrawlDataClaims = 'project';

let root: string;

beforeAll(() => {
  root = mkdtempSync(safePath.join(normalizedTmpdir(), 'collection-data-schema-'));
  // One level past the nesting cap: a parse limit met in a file of about 2 KB.
  const depth = resolveDataOutputCaps(undefined).outputDepth + 1;
  writeSchemaFiles(root, {
    [FM_SCHEMA]: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } },
    [DATA_SCHEMA]: { type: 'object', required: ['spec'], properties: { spec: { type: 'object', properties: { name: { $ref: './name.json' } } } } },
    'schemas/name.json': { type: 'string' },
    'schemas/strict.json': { type: 'object', required: ['owner'] },
    'config/readme.md': '---\ntitle: Readme\n---\n\n# Readme\n',
    'config/good.json': '{\n  "spec": {\n    "name": "a"\n  }\n}\n',
    'config/bad.json': '{\n  "spec": {\n    "name": 3\n  }\n}',
    'config/stream.yaml': 'spec:\n  name: a\n---\nspec:\n  name: 3\n',
    'config/first.yaml': 'spec:\n  name: 3\n---\nspec:\n  name: a\n',
    'config/empty.yaml': '',
    'config/broken.json': '{',
    // JSON Lines: a record per non-blank line, each placed at its own line; one bad line leaves the file unvalidated.
    'config/notes.jsonl': '{"spec":{"name":"a"}}\n\n{"spec":{"name":3}}\n',
    'config/broken.jsonl': '{"spec":{"name":"a"}}\n{"spec":\n',
    'config/nested.json': `${'['.repeat(depth)}${']'.repeat(depth)}`,
    'config/deep/deep.json': '{\n  "spec": {\n    "name": 4\n  }\n}\n',
    'notes/n.md': '# Notes\n',
    'fm/untitled.md': '---\nkind: note\n---\n\n# Untitled\n',
  });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Crawl the tree under `config` with the given claims, and validate the crawled registry. */
async function crawlAndValidate(config: ProjectConfig, dataClaims: CrawlDataClaims): Promise<{ registry: ResourceRegistry; issues: Issue[] }> {
  const { registry } = await fromCrawlInRun(
    {
      baseDir: root, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims,
      ...(config.resources?.include !== undefined && { include: config.resources.include }),
    },
    { config },
  );
  const { issues } = await registry.validate({ skipGitIgnoreCheck: true });
  return { registry, issues };
}

/** The data-schema findings, in emission order. */
function dataFindings(issues: readonly Issue[]): Issue[] {
  return issues.filter((issue) => issue.code.startsWith('DATA_SCHEMA_'));
}

/**
 * The findings sorted by location, code, line, then emission order: file order is the registry's
 * resource order, which is not this test's subject.
 */
function sortedRows(issues: readonly Issue[]): Array<Pick<Issue, 'code' | 'location' | 'line' | 'column' | 'field' | 'message'>> {
  return issues
    .map((issue, index) => ({ issue, index }))
    .sort((a, b) =>
      (a.issue.location ?? '').localeCompare(b.issue.location ?? '')
      || a.issue.code.localeCompare(b.issue.code)
      || (a.issue.line ?? 0) - (b.issue.line ?? 0)
      || a.index - b.index)
    .map(({ issue: { code, location, line, column, field, message } }) => ({
      code,
      ...(location !== undefined && { location: toForwardSlash(location) }),
      ...(line !== undefined && { line }),
      ...(column !== undefined && { column }),
      ...(field !== undefined && { field }),
      message,
    }));
}

const ANY = expect.any(String) as unknown as string;

/** One schema error, at a line and (unless the root) a field. */
function schemaError(location: string, line: number, field?: string, message: string = ANY): object {
  return { code: 'DATA_SCHEMA_ERROR', location, line, ...(field !== undefined && { field }), message };
}

/** One file with no value to validate, its message naming why. */
function unvalidated(location: string, reason: string, at?: { line: number; column: number }): object {
  return { code: 'DATA_SCHEMA_UNVALIDATED', location, ...(at !== undefined && at), message: expect.stringContaining(reason) as unknown as string };
}

/** Every data finding of the tree, but the inert collection's. */
const CLAIMED_FINDINGS = [
  schemaError('config/bad.json', 1, undefined, expect.stringContaining('owner') as unknown as string),
  schemaError('config/bad.json', 3, '/spec/name'),
  unvalidated('config/broken.json', 'defective DATA_PARSE_ERROR at line 1, column 2', { line: 1, column: 2 }),
  unvalidated('config/broken.jsonl', 'defective DATA_PARSE_ERROR at line 2, column 9', { line: 2, column: 9 }),
  schemaError('config/deep/deep.json', 3, '/spec/name'),
  schemaError('config/empty.yaml', 1),
  schemaError('config/first.yaml', 2, '/spec/name', expect.stringMatching(/^Document 1 of 2: /) as unknown as string),
  unvalidated('config/nested.json', 'defective PARSE_LIMIT_EXCEEDED'),
  schemaError('config/notes.jsonl', 3, '/spec/name', expect.stringMatching(/^Document 2 of 2: /) as unknown as string),
  schemaError('config/stream.yaml', 5, '/spec/name', expect.stringMatching(/^Document 2 of 2: /) as unknown as string),
];

/** The project-relative paths of a registry's resources, sorted. */
function resourcePaths(registry: ResourceRegistry): string[] {
  return registry.getAllResources().map((resource) => toForwardSlash(safePath.relative(root, resource.filePath))).sort((a, b) => a.localeCompare(b));
}

/**
 * A tree of its own at `relativeRoot` under `parent`: the data schema and `files`.
 *
 * @param parent - The temp directory holding the trees
 * @param relativeRoot - Where the tree's root lies under `parent`
 * @param files - The tree's further files, by root-relative path
 * @returns The tree's root
 */
function treeUnder(parent: string, relativeRoot: string, files: Readonly<Record<string, string>>): string {
  const own = safePath.join(parent, relativeRoot);
  mkdirSyncReal(own, { recursive: true });
  writeSchemaFiles(own, { [DATA_SCHEMA]: { type: 'object', required: ['spec'] }, ...files });
  return own;
}

describe('collection dataSchema through ResourceRegistry.validate (integration)', () => {
  it('validates every claimed file against each claiming collection, and reports the collection that claims nothing', async () => {
    __resetWorkCountersForTest();
    const { registry, issues } = await crawlAndValidate(DATA_CONFIG, WHOLE);
    const counters = readWorkCounters();
    const findings = dataFindings(issues);

    expect(sortedRows(findings)).toEqual([
      { code: 'DATA_SCHEMA_INERT', field: 'resources.collections.idle.validation.dataSchema', message: expect.stringContaining("'idle'") as unknown as string },
      ...CLAIMED_FINDINGS,
    ]);
    // Within one file, findings follow collection order: `cfg` before `strictname`.
    const onBad = findings.filter((issue) => issue.location === 'config/bad.json').map((issue) => issue.line);
    expect(onBad).toEqual([3, 1]);
    expect(issues.filter((issue) => issue.code.startsWith('FRONTMATTER_'))).toEqual([]);
    expect(resourcePaths(registry).filter((relative) => relative.startsWith('schemas/'))).toEqual([]);
    expect([counters['dataSchema.claimed'], counters['dataSchema.extracted'], counters['dataSchema.validated']]).toEqual([10, 10, 11]);
  });

  it('reports only the subtree\'s findings from a crawl claiming within a subtree, and no inert collection', async () => {
    const { issues } = await crawlAndValidate(DATA_CONFIG, { subtree: 'config/deep' });

    expect(sortedRows(dataFindings(issues))).toEqual([schemaError('config/deep/deep.json', 3, '/spec/name')]);
  });

  it('applies a frontmatterSchema validate() is given only to files with a document parser', async () => {
    const { registry } = await fromCrawlInRun(
      { baseDir: root, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims: WHOLE, include: ['**/*.md', '**/*.json'] },
      { config: FM_ONLY_CONFIG },
    );
    const frontmatterSchema = compileSchema({ type: 'object', required: ['title'] }, { mode: 'permissive', strictSchema: false });
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true, frontmatterSchema });

    expect(resourcePaths(registry)).toContain('config/good.json');
    // `fm/untitled.md` fails its collection's schema too: the claim here is which files are asked at all.
    const asked = new Set(issues.filter((issue) => issue.code.startsWith('FRONTMATTER_')).map(({ location }) => toForwardSlash(location ?? '')));
    expect([...asked].sort((a, b) => a.localeCompare(b))).toEqual(['fm/untitled.md', 'notes/n.md']);
  });

  it('applies a collection frontmatterSchema only to files with a document parser', async () => {
    const { issues } = await crawlAndValidate(FM_ONLY_CONFIG, WHOLE);

    const frontmatter = issues.filter((issue) => issue.code.startsWith('FRONTMATTER_'));
    expect(frontmatter.map(({ code, location }) => ({ code, location: toForwardSlash(location ?? '') }))).toEqual([
      { code: 'FRONTMATTER_SCHEMA_ERROR', location: 'fm/untitled.md' },
    ]);
  });

  it('claims, extracts and validates nothing for a project declaring no dataSchema', async () => {
    __resetWorkCountersForTest();
    const { registry, issues } = await crawlAndValidate(NO_DATA_CONFIG, WHOLE);
    const counters = readWorkCounters();

    expect(resourcePaths(registry)).toEqual(['config/readme.md', 'fm/untitled.md', 'notes/n.md']);
    expect(dataFindings(issues)).toEqual([]);
    expect([counters['dataSchema.claimed'], counters['dataSchema.extracted'], counters['dataSchema.validated']]).toEqual([0, 0, 0]);
    // No data row set is extracted, and a parse is asked for the three markdown files alone: dispatched,
    // or served by the parse cache an earlier test in this file warmed.
    const parsed = counters['parse.dispatched'] + counters['parse.cache.hit'];
    expect({ rowSets: counters['rowSet.extracted'], parsed }).toEqual({ rowSets: 0, parsed: 3 });
  });
});

/** Crawl `registry` (homed at the project root) at `crawlBase` (root-relative) with `dataClaims`. */
async function crawledFrom(registry: ResourceRegistry, crawlBase: string, dataClaims: CrawlDataClaims): Promise<void> {
  await crawlInRun(registry, { baseDir: safePath.join(root, crawlBase), outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims });
}

describe('collection dataSchema: claims asked against the project root, scope per population (integration)', () => {
  it('claims by the root-relative path when the crawl enumerates a directory below the root, and reports no inert collection', async () => {
    const registry = new ResourceRegistry({ baseDir: root, config: DATA_CONFIG });
    await crawledFrom(registry, 'config/deep', WHOLE);
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(sortedRows(dataFindings(issues))).toEqual([schemaError('config/deep/deep.json', 3, '/spec/name')]);
  });

  it.each([
    ['a trailing slash', { subtree: 'config/deep/' }, [schemaError('config/deep/deep.json', 3, '/spec/name')]],
    ['\'.\', the whole project', { subtree: '.' }, [
      { code: 'DATA_SCHEMA_INERT', field: 'resources.collections.idle.validation.dataSchema', message: expect.stringContaining("'idle'") as unknown as string },
      ...CLAIMED_FINDINGS,
    ]],
  ] as const)('claims within a subtree named with %s as within the subtree it names', async (_, dataClaims, expected) => {
    const registry = new ResourceRegistry({ baseDir: root, config: DATA_CONFIG });
    await crawledFrom(registry, '', dataClaims);
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(sortedRows(dataFindings(issues))).toEqual(expected);
  });

  it('forgets the claim scope on clear(), so an emptied registry reports no inert collection', async () => {
    const registry = new ResourceRegistry({ baseDir: root, config: DATA_CONFIG });
    await crawledFrom(registry, '', { subtree: 'config/deep' });
    await crawledFrom(registry, '', WHOLE);
    registry.clear();
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(dataFindings(issues)).toEqual([]);
  });

  it('keeps a whole-project scope across a later subtree crawl into the same population', async () => {
    const registry = new ResourceRegistry({ baseDir: root, config: DATA_CONFIG });
    await crawledFrom(registry, '', WHOLE);
    await crawledFrom(registry, '', { subtree: 'config/deep' });
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(dataFindings(issues).filter(({ code }) => code === 'DATA_SCHEMA_INERT').map(({ field }) => field)).toEqual(['resources.collections.idle.validation.dataSchema']);
  });
});

/** A tree of its own crawled whole under `config`, admitting Markdown by `include` and data files by claim. */
async function crawledOwn(own: string, config: ProjectConfig): Promise<ResourceRegistry> {
  const { registry } = await fromCrawlInRun(
    { baseDir: own, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims: WHOLE, include: ['**/*.md'] },
    { config },
  );
  return registry;
}

describe('collection dataSchema: one read and one membership per claimed file (integration)', () => {
  const ONE_CLAIMING: ProjectConfig = {
    resources: {
      include: ['**/*.md', '**/*.json'],
      collections: { cfg: { include: ['config/**/*.json'], validation: { dataSchema: DATA_SCHEMA } } },
    },
  };
  let trees: string;

  beforeAll(() => {
    trees = mkdtempSync(safePath.join(normalizedTmpdir(), 'collection-data-schema-own-'));
  });

  afterAll(() => {
    rmSync(trees, { recursive: true, force: true });
  });

  it('refuses a claimed file whose bytes changed after its admission read them, never validating the new bytes', async () => {
    const own = treeUnder(trees, 'changed', { 'config/a.json': '{"spec": {}}\n' });
    const registry = await crawledOwn(own, ONE_CLAIMING);
    // The new bytes fail the schema: validating them would report a DATA_SCHEMA_ERROR.
    writeFileSync(safePath.join(own, 'config/a.json'), '{"other": 1}\n', 'utf8');
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(sortedRows(dataFindings(issues))).toEqual([unvalidated('config/a.json', 'refused BLOB_CONTENT_CHANGED')]);
  });

  it.skipIf(symlinkCapability() === null)('reports a claimed symbolic link as unvalidated, never following it', async () => {
    const capability = symlinkCapability();
    if (capability === null) throw new Error('gated by skipIf');
    const own = treeUnder(trees, 'linked', { 'elsewhere/real.json': '{"other": 1}\n' });
    mkdirSyncReal(safePath.join(own, 'config'), { recursive: true });
    createSymlink(capability, '../elsewhere/real.json', safePath.join(own, 'config/app.json'), 'file');
    const registry = await crawledOwn(own, ONE_CLAIMING);
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(sortedRows(dataFindings(issues))).toEqual([unvalidated('config/app.json', 'it is a symbolic link, which VAT does not follow')]);
  });

  it('decides a data file\'s membership in a declaring collection by its claim, under a root below a directory the glob names', async () => {
    // The root sits below a directory named `config`: matched against the absolute path, the
    // collection's `config/**/*.json` would take in every JSON file of the project.
    const own = treeUnder(trees, 'config/project', { 'config/a.json': '{"spec": {}}\n', 'other/b.json': '{"spec": {}}\n' });
    const { registry } = await fromCrawlInRun(
      { baseDir: own, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims: WHOLE, include: ['**/*.md', '**/*.json'] },
      { config: ONE_CLAIMING },
    );
    const membership = Object.fromEntries(registry.getAllResources().map((resource) => [
      toForwardSlash(safePath.relative(own, resource.filePath)),
      resource.collections ?? [],
    ]));

    expect(membership['config/a.json']).toEqual(['cfg']);
    expect(membership['other/b.json']).toEqual([]);
    expect(registry.getCollectionStats()?.collections['cfg']?.resourceCount).toBe(1);
  });

  it.skipIf(symlinkCapability() === null)('forgets the claimed links on clear(), so an emptied registry reports nothing', async () => {
    const capability = symlinkCapability();
    if (capability === null) throw new Error('gated by skipIf');
    const own = treeUnder(trees, 'linked-cleared', { 'elsewhere/real.json': '{"other": 1}\n' });
    mkdirSyncReal(safePath.join(own, 'config'), { recursive: true });
    createSymlink(capability, '../elsewhere/real.json', safePath.join(own, 'config/app.json'), 'file');
    const registry = new ResourceRegistry({ baseDir: own, config: ONE_CLAIMING });
    await crawlInRun(registry, { baseDir: own, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims: WHOLE, include: ['**/*.md'] });
    registry.clear();
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(dataFindings(issues)).toEqual([]);
  });

  it('claims nothing from a crawl whose base lies outside the project root, compiling no claim filter', async () => {
    // `*.json` matches a base name at any depth: nothing outside the root may be asked about at all.
    const anywhere: ProjectConfig = { resources: { collections: { cfg: { include: ['*.json'], validation: { dataSchema: DATA_SCHEMA } } } } };
    const outside = treeUnder(trees, 'escape', { 'a.json': '{"other": 1}\n', 'project/b.md': '# B\n' });
    /** Crawl from above the root under `dataClaims`: what it admitted, its data findings, and the matchers it compiled. */
    const crawlAbove = async (dataClaims: CrawlDataClaims): Promise<{ admitted: string[]; findings: Issue[]; compiled: number }> => {
      const registry = new ResourceRegistry({ baseDir: safePath.join(outside, 'project'), config: anywhere });
      __resetWorkCountersForTest();
      await crawlInRun(registry, { baseDir: outside, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims, include: ['**/*.md'] });
      const compiled = readWorkCounters()['collection.matchers.compiled'];
      const { issues } = await registry.validate({ skipGitIgnoreCheck: true });
      return { admitted: registry.getAllResources().map(({ filePath }) => toForwardSlash(safePath.relative(outside, filePath))), findings: dataFindings(issues), compiled };
    };

    const claiming = await crawlAbove(WHOLE);
    expect(claiming.admitted).toEqual(['project/b.md']);
    expect(claiming.findings).toEqual([]);
    expect(claiming.compiled).toBe((await crawlAbove('none')).compiled);
  });

  it('never claims a gitignored file in a git working tree, even under a claiming glob', async () => {
    const own = treeUnder(trees, 'ignored', {
      '.gitignore': 'config/secret.json\n',
      'config/a.json': '{"spec": {}}\n',
      'config/secret.json': '{"other": 1}\n',
    });
    git(own, 'init', '-q');
    const registry = await crawledOwn(own, ONE_CLAIMING);
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });
    const admitted = registry.getAllResources().map(({ filePath }) => toForwardSlash(safePath.relative(own, filePath)));

    expect(admitted).toContain('config/a.json');
    expect(admitted).not.toContain('config/secret.json');
    expect(dataFindings(issues)).toEqual([]);
  });

  it('reports a claimed file the registry could not admit as unvalidated, never a pass', async () => {
    const own = treeUnder(trees, 'missing', {});
    const registry = new ResourceRegistry({ baseDir: own, config: ONE_CLAIMING });
    await registry.addResources([safePath.join(own, 'config/gone.json')]);
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

    expect(sortedRows(dataFindings(issues))).toEqual([unvalidated('config/gone.json', 'the run could not admit it (RESOURCE_UNREADABLE)')]);
  });

  it.skipIf(CANNOT_DENY_READS)('counts a claimed file the crawl could not read as claiming, so its collection is not inert', async () => {
    const own = treeUnder(trees, 'locked', { 'config/a.json': '{"spec": {}}\n' });
    const locked = safePath.join(own, 'config/a.json');
    chmodSync(locked, 0o000);
    try {
      const registry = await crawledOwn(own, ONE_CLAIMING);
      const { issues } = await registry.validate({ skipGitIgnoreCheck: true });

      expect(sortedRows(dataFindings(issues))).toEqual([unvalidated('config/a.json', 'the run could not admit it (RESOURCE_UNREADABLE)')]);
    } finally {
      chmodSync(locked, 0o644);
    }
  });
});

describe('collection dataSchema scoped to one collection (integration)', () => {
  let registry: ResourceRegistry;

  beforeAll(async () => {
    ({ registry } = await fromCrawlInRun(
      { baseDir: root, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', dataClaims: WHOLE },
      { config: DATA_CONFIG },
    ));
  });

  it.each([
    ['strictname', [schemaError('config/bad.json', 1, undefined, expect.stringContaining('owner') as unknown as string)]],
    ['idle', [{ code: 'DATA_SCHEMA_INERT', field: 'resources.collections.idle.validation.dataSchema', message: expect.stringContaining("'idle'") as unknown as string }]],
  ] as const)('validates only %s\'s claims, and reports only its inertness', async (collection, expected) => {
    const { issues } = await registry.validate({ skipGitIgnoreCheck: true, dataSchemaCollection: collection });

    expect(sortedRows(dataFindings(issues))).toEqual(expected);
  });
});

describe('collection dataSchema verdicts served from a run\'s store (integration)', () => {
  const VERDICT_CONFIG: ProjectConfig = {
    resources: { collections: { cfg: { include: ['config/**/*.json'], validation: { dataSchema: DATA_SCHEMA } } } },
  };
  const NO_SCHEMA_CONFIG: ProjectConfig = { resources: { collections: { cfg: { include: ['config/**/*.json'] } } } };
  const FILES = ['config/a.json', 'config/b.json'];
  let trees: string;
  let own: string;

  beforeAll(() => {
    trees = mkdtempSync(safePath.join(normalizedTmpdir(), 'collection-data-schema-store-'));
    own = treeUnder(trees, 'stored', { 'config/a.json': '{"spec": {}}\n', 'config/b.json': '{"other": 1}\n' });
  });

  afterAll(() => {
    rmSync(trees, { recursive: true, force: true });
  });

  /** Validate the claimed `files` of the tree at `at` in a run of their own over `store` (none: the run holds no store), and the run's counters. */
  const validateInRun = (store: FakeFactStore | undefined, config: ProjectConfig, at = own, files = FILES) => withTestPopulation(
    at,
    async (population) => {
      const registry = ResourceRegistry.forRun(population, { baseDir: at, config });
      await registry.addResources(files.map((path) => safePath.join(at, path)));
      __resetWorkCountersForTest();
      const { issues } = await registry.validate({ skipGitIgnoreCheck: true });
      return { findings: dataFindings(issues), counters: readWorkCounters() };
    },
    { collections: config.resources?.collections, store },
  );

  it('computes every verdict on every validate of a registry of its own, storing none', async () => {
    const registry = new ResourceRegistry({ baseDir: own, config: VERDICT_CONFIG });
    await registry.addResources(FILES.map((path) => safePath.join(own, path)));
    for (let validate = 0; validate < 2; validate += 1) {
      __resetWorkCountersForTest();
      const { issues } = await registry.validate({ skipGitIgnoreCheck: true });
      const counters = readWorkCounters();
      expect(sortedRows(dataFindings(issues))).toEqual([schemaError('config/b.json', 1)]);
      expect([counters['dataSchema.verdicts.computed'], counters['dataSchema.verdicts.served'], counters['dataSchema.verdicts.written']]).toEqual([2, 0, 0]);
    }
  });

  it('serves every verdict a run filed in the next run over the store, extracting no file', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const cold = await validateInRun(store, VERDICT_CONFIG);
    expect([cold.counters['dataSchema.verdicts.computed'], cold.counters['dataSchema.verdicts.written']]).toEqual([2, 2]);
    const warm = await validateInRun(store, VERDICT_CONFIG);
    expect(warm.findings).toEqual(cold.findings);
    expect(sortedRows(warm.findings)).toEqual([schemaError('config/b.json', 1)]);
    expect([warm.counters['dataSchema.verdicts.served'], warm.counters['dataSchema.verdicts.computed'], warm.counters['dataSchema.extracted']]).toEqual([2, 0, 0]);
    expect([store.readReducesCalls, store.writeReducesCalls]).toEqual([2, 2]);
  });

  describe('an edit recomputes only the verdicts it can move', () => {
    // Two collections share one schema (one `$ref`s a sibling), a third has its own: four
    // (row set, schema set) pairs among six claims. One store, four runs in order: cold, warm, the
    // `$ref`'d sibling edited, then one data file edited.
    const SHARED = 'schemas/settings.json';
    const EDIT_CONFIG: ProjectConfig = {
      resources: {
        collections: {
          settings: { include: ['config/**/*.json'], validation: { dataSchema: SHARED } },
          twin: { include: ['config/**/*.json'], validation: { dataSchema: SHARED } },
          records: { include: ['data/**/*.yaml'], validation: { dataSchema: 'schemas/record.json' } },
        },
      },
    };
    const EDIT_FILES = ['config/pass.json', 'config/errors.json', 'data/pass.yaml', 'data/other.yaml'];
    type Run = Awaited<ReturnType<typeof validateInRun>>;
    const runs: Record<'cold' | 'warm' | 'schemaEdited' | 'dataEdited', Run> = {} as never;
    const counts = (run: Run) => ({
      served: run.counters['dataSchema.verdicts.served'],
      computed: run.counters['dataSchema.verdicts.computed'],
      extracted: run.counters['dataSchema.extracted'],
    });
    const located = (run: Run): string[] => run.findings.map(({ location }) => toForwardSlash(location ?? ''));

    beforeAll(async () => {
      const edits = treeUnder(trees, 'edits', {
        [SHARED]: '{"type": "object", "properties": {"spec": {"$ref": "./spec.json"}}, "required": ["spec"]}\n',
        'schemas/spec.json': '{"type": "object", "properties": {"size": {"type": "integer"}}}\n',
        'schemas/record.json': '{"type": "object", "required": ["name"]}\n',
        'config/pass.json': '{"spec": {"size": 1}}\n',
        'config/errors.json': '{"spec": {"size": "large"}}\n',
        'data/pass.yaml': 'name: one\n',
        'data/other.yaml': 'name: two\n',
      });
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const run = () => validateInRun(store, EDIT_CONFIG, edits, EDIT_FILES);
      runs.cold = await run();
      runs.warm = await run();
      writeFileSync(safePath.join(edits, 'schemas/spec.json'), '{"type": "object", "properties": {"size": {"type": "string"}}}\n');
      runs.schemaEdited = await run();
      writeFileSync(safePath.join(edits, 'data/pass.yaml'), 'title: none\n');
      runs.dataEdited = await run();
    });

    it('computes each pair once cold, and serves each once warm, the pair two collections share included', () => {
      expect(counts(runs.cold)).toEqual({ served: 0, computed: 4, extracted: 4 });
      expect(runs.cold.counters['dataSchema.verdicts.written']).toBe(4);
      expect(counts(runs.warm)).toEqual({ served: 4, computed: 0, extracted: 0 });
      expect(runs.warm.findings).toEqual(runs.cold.findings);
      expect(located(runs.cold)).toEqual(['config/errors.json', 'config/errors.json']);
    });

    it('recomputes every claim under a schema whose $ref\'d file was edited, and serves the other collection', () => {
      expect(counts(runs.schemaEdited)).toEqual({ served: 2, computed: 2, extracted: 2 });
      expect(located(runs.schemaEdited)).toEqual(['config/pass.json', 'config/pass.json']);
    });

    it('recomputes only the verdict of an edited data file', () => {
      expect(counts(runs.dataEdited)).toEqual({ served: 3, computed: 1, extracted: 1 });
      expect(located(runs.dataEdited)).toEqual(['config/pass.json', 'config/pass.json', 'data/pass.yaml']);
    });
  });

  describe('a $ref that reaches another file misses the stored verdict', () => {
    // Two trees over one store: a verdict's key holds no path, so the second tree is asked under the
    // first's key unless the schema set's digest moved. Its `$ref`s reach the same two files, swapped.
    const REF_CONFIG: ProjectConfig = { resources: { collections: { cfg: { include: ['config/**/*.json'], validation: { dataSchema: 'schemas/root.json' } } } } };
    const DATA = ['config/d.json'];
    const reachedBy = (refA: string, refB: string): Record<string, string> => ({
      'schemas/root.json': JSON.stringify({ type: 'object', properties: { a: { $ref: refA }, b: { $ref: refB } } }),
      // Valid when `a` reaches the integer schema and `b` the string one; two errors when swapped.
      'config/d.json': '{"a": 1, "b": "x"}\n',
    });
    const INTEGER = '{"type": "integer"}\n';
    const STRING = '{"type": "string"}\n';

    /** A tree whose `a` and `b` links reach `one` and `two`, or the reverse. */
    const linkedTree = (name: string, swapped: boolean): string => {
      const capability = symlinkCapability();
      if (capability === null) throw new Error('gated by skipIf');
      const tree = treeUnder(trees, name, { ...reachedBy('./a.json', './b.json'), 'schemas/one.json': INTEGER, 'schemas/two.json': STRING });
      createSymlink(capability, swapped ? 'two.json' : 'one.json', safePath.join(tree, 'schemas/a.json'), 'file');
      createSymlink(capability, swapped ? 'one.json' : 'two.json', safePath.join(tree, 'schemas/b.json'), 'file');
      return tree;
    };

    /** A tree whose package exports `a` and `b` as `one` and `two`, or the reverse. */
    const exportingTree = (name: string, swapped: boolean): string => treeUnder(trees, name, {
      ...reachedBy('pkg/a', 'pkg/b'),
      'node_modules/pkg/one.json': INTEGER,
      'node_modules/pkg/two.json': STRING,
      'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', exports: { './a': swapped ? './two.json' : './one.json', './b': swapped ? './one.json' : './two.json' } }),
    });

    /**
     * Validate the tree `treeOf` builds unswapped, a copy of it, then a swapped one, over one store:
     * the copy is served (so only the swap can make the last compute), the swapped one computes and
     * finds both errors.
     */
    const expectRecomputedOnceSwapped = async (name: string, treeOf: (name: string, swapped: boolean) => string): Promise<void> => {
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const before = await validateInRun(store, REF_CONFIG, treeOf(`${name}-before`, false), DATA);
      expect(before.findings).toEqual([]);
      const copy = await validateInRun(store, REF_CONFIG, treeOf(`${name}-copy`, false), DATA);
      expect([copy.counters['dataSchema.verdicts.served'], copy.counters['dataSchema.verdicts.computed']]).toEqual([1, 0]);
      const after = await validateInRun(store, REF_CONFIG, treeOf(`${name}-after`, true), DATA);
      expect([after.counters['dataSchema.verdicts.served'], after.counters['dataSchema.verdicts.computed']]).toEqual([0, 1]);
      expect(sortedRows(after.findings)).toEqual([schemaError('config/d.json', 1, '/a'), schemaError('config/d.json', 1, '/b')]);
    };

    it.skipIf(symlinkCapability() === null)('recomputes after two links swap their targets', () => expectRecomputedOnceSwapped('linked', linkedTree));

    it('recomputes after a package remaps its exports', () => expectRecomputedOnceSwapped('exporting', exportingTree));
  });

  // Red seen: both roots' closures are the same two files and edges, so one verdict answered both
  // collections' claims of the same bytes, store off within a run and served across runs.
  it('gives each of two schemas that $ref each other its own verdicts, store off, cold and warm', async () => {
    const mutual = treeUnder(trees, 'mutual', {
      'schemas/order.json': JSON.stringify({ type: 'object', required: ['orderId'], properties: { customer: { $ref: './customer.json' } }, definitions: { id: { type: 'string' } } }),
      'schemas/customer.json': JSON.stringify({ type: 'object', required: ['customerName'], properties: { lastOrder: { $ref: './order.json#/definitions/id' } } }),
      'o/x.json': '{"orderId": "o1"}\n',
      'c/x.json': '{"orderId": "o1"}\n',
    });
    const config: ProjectConfig = {
      resources: {
        collections: {
          orders: { include: ['o/**/*.json'], validation: { dataSchema: 'schemas/order.json' } },
          customers: { include: ['c/**/*.json'], validation: { dataSchema: 'schemas/customer.json' } },
        },
      },
    };
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const runs = [await validateInRun(undefined, config, mutual, ['o/x.json', 'c/x.json'])];
    for (let run = 0; run < 2; run += 1) runs.push(await validateInRun(store, config, mutual, ['o/x.json', 'c/x.json']));
    const expected = [schemaError('c/x.json', 1, undefined, expect.stringContaining('customerName') as unknown as string)];
    expect(runs.map((run) => sortedRows(run.findings))).toEqual([expected, expected, expected]);
    expect(runs.map((run) => [run.counters['dataSchema.verdicts.served'], run.counters['dataSchema.verdicts.computed']])).toEqual([[0, 2], [0, 2], [2, 0]]);
  });

  it('files the verdicts through the run\'s one reads of its store, holding every reduce key the run held before', async () => {
    // The production wiring: a key another stored reduce served through the run's reads (as the
    // tsconfig step does) must be held by the verdict write, so it cannot evict it.
    const held: string[][] = [];
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const writeReduces = store.writeReduces.bind(store);
    store.writeReduces = (writes, keys) => {
      held.push([...keys]);
      return writeReduces(writes, keys);
    };
    await withTestPopulation(own, async (population) => {
      await population.stored.of(store).writeReduceSubjects([], ['served-by-another-reduce']);
      const registry = ResourceRegistry.forRun(population, { baseDir: own, config: VERDICT_CONFIG });
      await registry.addResources(FILES.map((path) => safePath.join(own, path)));
      await registry.validate({ skipGitIgnoreCheck: true });
    }, { collections: VERDICT_CONFIG.resources?.collections, store });
    expect(held).toHaveLength(2);
    expect(held.at(-1)).toContain('served-by-another-reduce');
  });

  it('opens no verdict read and counts no data-schema work for a project declaring no dataSchema', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const { findings, counters } = await validateInRun(store, NO_SCHEMA_CONFIG);
    expect(findings).toEqual([]);
    expect(store.readReducesCalls).toBe(0);
    const dataSchemaCounters = WORK_COUNTER_NAMES.filter((name) => name.startsWith('dataSchema.') || name.startsWith('schema.'));
    expect(dataSchemaCounters.filter((name) => counters[name] !== 0)).toEqual([]);
  });
});
