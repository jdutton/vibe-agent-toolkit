/**
 * A chain of random edits over one store: after each, the query lane answers every relation a store
 * can reach as a store-off run of the same tree does, row by row and by content, and the next run of that tree is
 * a hit that answers the same. One store across the whole chain, so what each rebuild files, and
 * what it reuses of the trees before it, is what the next is judged on. Every fourth tree is
 * rebuilt by the lane `vat validate` admits its files through, whose registry is held to a
 * store-off run's the same way: the query lane then answers from what that lane filed.
 *
 * The chain moves the working tree every way git can see: a file edited, added, deleted, renamed,
 * copied or made executable, a directory replaced by a file or a link, an ignore rule, an
 * attributes file, the config, a directory renamed in case alone, and a return to an earlier tree. Two steps leave git's tree as
 * it is: a commit, and a stored row lost, which must cost a rebuild and never an answer. Git itself
 * says after each step whether the tree moved, and so whether the store must have answered.
 */

import { chmodSync, copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DERIVED_TABLES, isProjectionTable, storedRelationSpecs } from '@vibe-agent-toolkit/resources';
import { compareCodeUnits, readWorkCounters, relativeEscapesRoot, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, PROJECTION_STORE_ENV, symlinkCapability, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest, createTempDir, removeTempDir, seededRandom, tmpdirFoldsCase } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { resetGitTrackerCache } from '../../src/commands/audit/distributed-tree.js';
import { withQueriedProjection } from '../../src/utils/projection-query.js';
import { DUMPED_RELATIONS, dumpSqlOf, rowsByContent } from '../helpers/cache-differential.js';
import { loadResourcesInRun } from '../helpers/in-run.js';
import { storeFilesUnder } from '../helpers/projection-store-probe.js';
import { gitAddAll, initTestGitRepo, writeCorpus } from '../test-helpers.js';

const CONFIG = 'vibe-agent-toolkit.config.yaml';

/** A tree that fills the path, link, rule, import, package and data relations. */
const TREE: Readonly<Record<string, string>> = {
  [CONFIG]: 'resources:\n  collections:\n    docs:\n      include: ["docs/**/*.md"]\n',
  '.gitignore': 'dist/\n',
  'CLAUDE.md': '# Project\n\n@docs/guide.md\n',
  '.claude/rules/docs.md': '---\npaths: ["docs/**"]\n---\n# Docs rule\n',
  'docs/guide.md': '# Guide\n\nSee [one](./one.md#detail) and [two](sub/two.md).\n',
  'docs/one.md': '# One\n\n## Detail\n\nBack to [the guide](guide.md).\n',
  'docs/sub/two.md': '# Two\n\nSee [one](../one.md) and @../guide.md.\n',
  'package.json': '{ "name": "root", "private": true, "workspaces": ["pkg/*"] }\n',
  'pkg/a/package.json': '{ "name": "a", "dependencies": { "b": "workspace:*" } }\n',
  'pkg/a/index.ts': "import { b } from 'b';\nexport const a = b;\n",
  'pkg/b/package.json': '{ "name": "b", "main": "./index.ts" }\n',
  'pkg/b/index.ts': "export * from './lib.js';\nexport const b = 1;\n",
  'pkg/b/lib.ts': 'export const lib = 2;\n',
};

/** A file one ignore rule hides and no step touches. */
const HIDEABLE = 'docs/draft.tmp.md';

/**
 * Every relation a store can reach. `changed_files` is none: its lens is handed the root and the base
 * and asks git, never the store, so its rows here would hold two answers of git against each other, at
 * ten git processes a dump. The gate (`cache-differential-gate.system.test.ts`) holds its rows, store on and off.
 */
const CHAIN_RELATIONS = DUMPED_RELATIONS.filter(({ name }) => name !== DERIVED_TABLES.changedFiles.name);

/** Every one of them, each row as its JSON text. */
const DUMP = dumpSqlOf(CHAIN_RELATIONS);

/** The relations a hit answers without its per-file rows. */
const PATH_RELATIONS = CHAIN_RELATIONS.filter(({ name }) => storedRelationSpecs().filter(isProjectionTable).some((spec) => spec.scope === 'extent' && spec.name === name));
const PATH_DUMP = dumpSqlOf(PATH_RELATIONS);

/** The relations the tree must fill, so an edit that leaves one short is seen. */
const CHAINED = ['blob_references', 'claude_rule_patterns', 'edges', 'resource_realizations', 'resource_tags', 'ts_imports', 'workspace_dependencies'];

const noop = (): void => undefined;
const SILENT = { info: noop, warn: noop, error: noop, debug: noop };

const made: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) removeTempDir(dir);
});

function scratch(prefix: string): string {
  const dir = createTempDir(prefix);
  made.push(dir);
  return dir;
}

/**
 * Start a run as a `vat` command starts one: with the store selection, and with no ignore oracle an
 * earlier run built, which lives as long as its process and says what git listed then.
 */
function asOwnProcess(store: 'sqlite' | 'off'): void {
  vi.stubEnv(PROJECTION_STORE_ENV, store);
  resetGitTrackerCache();
}

/**
 * The dump of `root`, through the store or without it, every row by content, in order.
 *
 * @param root - The tree
 * @param store - The store selection
 * @param statement - The dump, compiled first as `vat resources query` compiles its statement
 * @returns Relation to its rows, a doubled one twice, and where the population came from
 */
async function dump(root: string, store: 'sqlite' | 'off', statement = DUMP): Promise<{ rows: Record<string, string[]>; population: string }> {
  asOwnProcess(store);
  let answer: { rows: { relation: string; row: string }[]; population: string } | undefined;
  await withQueriedProjection(
    { root, verb: 'resources query', perFileRows: 'as-named', logger: SILENT, preflight: [{ sql: statement, parameters: [] }], statements: [statement], base: undefined, watched: undefined , onPopulated: undefined, modulesPrinted: undefined},
    (query, provenance) => {
      answer = { rows: query(statement) as { relation: string; row: string }[], population: provenance.population };
    },
  );
  if (answer === undefined) throw new Error('the query lane never ran its work');
  const flat = answer.rows.map(({ relation, row }) => ({ ...(JSON.parse(row) as Record<string, unknown>), 'relation ': relation }));
  const rows: Record<string, string[]> = {};
  for (const row of rowsByContent(flat, root)) {
    const relation = String(row['relation ']);
    const held = rows[relation] ?? [];
    held.push(JSON.stringify(row));
    rows[relation] = held;
  }
  return { rows, population: answer.population };
}

/**
 * What the lane `vat validate` admits its files through says of `root`: every resource, with its
 * links and headings, in one order. Not the content key: with a store it is git's name for the
 * bytes, without one a hash of them.
 *
 * @param root - The tree
 * @param store - The store selection
 * @returns The resources, as JSON text
 */
async function admitted(root: string, store: 'sqlite' | 'off'): Promise<string[]> {
  asOwnProcess(store);
  const { registry } = await loadResourcesInRun(undefined, root, 'none', SILENT);
  return registry.getAllResources().map((resource) => JSON.stringify({ ...resource, contentKey: undefined })).toSorted(compareCodeUnits);
}

/** What a step may use: the tree, a draw, and git. */
interface Step {
  readonly root: string;
  readonly cache: string;
  readonly below: (limit: number) => number;
  readonly ordinal: number;
}

/** Every regular file a step may touch: the ones git sees whatever the ignore rule, the config and the attributes aside, sorted. */
function filesOf(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    // A link is no file to edit: a step plants one and another takes it away.
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile())
    .map((entry) => toForwardSlash(safePath.relative(root, safePath.join(entry.parentPath, entry.name))))
    .filter((path) => ['.git', 'dist', CONFIG, '.gitignore', '.gitattributes', HIDEABLE].every((kept) => relativeEscapesRoot(safePath.relative(kept, path.toLowerCase()))))
    .toSorted((a, b) => (a < b ? -1 : 1));
}

function pick({ root, below }: Step): string {
  const files = filesOf(root);
  const file = files[below(files.length)];
  if (file === undefined) throw new Error('the chain emptied the tree');
  return file;
}

/** A line that is new in any file: a comment, or for JSON a key. */
function edit(root: string, path: string, ordinal: number): void {
  const absolute = safePath.join(root, path);
  const text = readFileSync(absolute, 'utf8');
  if (path.endsWith('.json')) writeFileSync(absolute, `${JSON.stringify({ ...(JSON.parse(text) as object), edited: ordinal })}\n`);
  else if (path.endsWith('.ts')) writeFileSync(absolute, `${text}export const edited${String(ordinal)} = ${String(ordinal)};\n`);
  else writeFileSync(absolute, `${text}\n## Edited ${String(ordinal)}\n\nTo [one](/docs/one.md).\n`);
}

/** The directory a step replaces, and another puts back. */
const REPLACED = 'docs/sub';

/** Take {@link REPLACED} away, whatever stands there: a link goes itself, never what it points to. */
function removeReplaced(root: string): void {
  const at = safePath.join(root, REPLACED);
  if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true) unlinkSync(at);
  else rmSync(at, { recursive: true, force: true });
}

/** The ignore rules a chain moves between, each hiding or showing a file the one before did not. */
const IGNORE_RULES = ['dist/\n', 'dist/\n*.tmp.md\n', ''];

/** The configs a chain moves between. */
const CONFIGS = ['docs', 'pkg'].map((directory) => `resources:\n  collections:\n    docs:\n      include: ["${directory}/**/*.md"]\n`);

/** Write one of `texts` to `path`, never the one it holds. */
function redraw({ root, below }: Step, path: string, texts: readonly string[]): void {
  const absolute = safePath.join(root, path);
  const others = texts.filter((text) => text !== readFileSync(absolute, 'utf8'));
  writeFileSync(absolute, others[below(others.length)] ?? '');
}

const LINK = symlinkCapability();

/** The steps that move git's tree. */
const EDITS: Readonly<Record<string, (step: Step) => void>> = {
  edit: (step) => edit(step.root, pick(step), step.ordinal),
  add: ({ root, ordinal }) => {
    writeCorpus(root, { [`docs/added-${String(ordinal)}.md`]: `# Added ${String(ordinal)}\n\n[guide](guide.md)\n` });
  },
  remove: (step) => rmSync(safePath.join(step.root, pick(step))),
  rename: (step) => {
    const from = pick(step);
    renameSync(safePath.join(step.root, from), safePath.join(step.root, dirname(from), `moved-${String(step.ordinal)}${from.slice(from.lastIndexOf('.'))}`));
  },
  copy: (step) => {
    const from = pick(step);
    writeCorpus(step.root, { [`copies/${String(step.ordinal)}${from.slice(from.lastIndexOf('.'))}`]: readFileSync(safePath.join(step.root, from)) });
  },
  executable: (step) => chmodSync(safePath.join(step.root, pick(step)), 0o755),
  directoryToFile: ({ root, ordinal }) => {
    removeReplaced(root);
    writeFileSync(safePath.join(root, REPLACED), `A file now ${String(ordinal)}\n`);
  },
  directoryToLink: ({ root }) => {
    if (LINK === null) throw new Error('this platform makes no links');
    removeReplaced(root);
    createSymlink(LINK, safePath.join(root, 'pkg'), safePath.join(root, REPLACED), 'dir');
  },
  directoryBack: ({ root, ordinal }) => {
    const at = safePath.join(root, REPLACED);
    if (existsSync(at) && !lstatSync(at).isDirectory()) removeReplaced(root);
    writeCorpus(root, { [`${REPLACED}/two.md`]: `# Two again ${String(ordinal)}\n\n[one](../one.md)\n` });
  },
  ignore: (step) => redraw(step, '.gitignore', IGNORE_RULES),
  // No other file's bytes move, so a key that left the attributes out would serve the tree before.
  attributes: ({ root, ordinal }) => {
    writeCorpus(root, { '.gitattributes': `*.md diff=step${String(ordinal)}\n` });
  },
  config: (step) => redraw(step, CONFIG, CONFIGS),
  back,
  // On a volume that folds case git keeps the spelling it has, and the disk shows the new one. A file
  // git does not hold yet is spelled each way by one of the two runs (`known-defects.md`), so git holds them all.
  renameCase: ({ root, ordinal }) => {
    runGitOrThrow(['add', '-A'], { cwd: root });
    renameSync(safePath.join(root, 'docs'), safePath.join(root, 'Docs'));
    writeCorpus(root, { [`renamed-${String(ordinal)}.md`]: '# Renamed\n' });
  },
};

/** The steps that leave git's tree as it was. */
const SAME_TREE: Readonly<Record<string, (step: Step) => void>> = {
  commit: ({ root, ordinal }) => {
    runGitOrThrow(['add', '-A'], { cwd: root });
    runGitOrThrow(['commit', '-q', '-m', `step ${String(ordinal)}`], { cwd: root });
  },
  loseStoredRow,
};

const STEPS = { ...EDITS, ...SAME_TREE };

/** The steps only some platforms can take, and whether this one can. Windows has no mode bit for git to see. */
const PLATFORM_STEPS: Readonly<Record<string, boolean>> = {
  executable: process.platform !== 'win32',
  directoryToLink: LINK !== null,
  renameCase: tmpdirFoldsCase(),
};

/** Return to the last commit's tree. */
function back({ root }: Pick<Step, 'root'>): void {
  runGitOrThrow(['reset', '-q', '--hard'], { cwd: root });
  runGitOrThrow(['clean', '-fdq', '-e', HIDEABLE], { cwd: root });
}

/** Lose one stored realization of the tree last used, leaving what recorded it. */
function loseStoredRow({ cache }: Step): void {
  const [file, ...others] = storeFilesUnder(cache);
  if (file === undefined || others.length > 0) throw new Error(`expected one store under ${cache}`);
  const database = new DatabaseSync(file);
  try {
    const { changes } = database.prepare(
      'DELETE FROM "resource_realizations" WHERE ("groupId", "groupOrdinal") IN (SELECT r."groupId", r."groupOrdinal" FROM'
      + ' (SELECT "storeRootId", "storeTreeHash" FROM "extents" ORDER BY "usedAt" DESC, "rowid" DESC LIMIT 1)'
      + ' JOIN "extent_tree_groups" AS l USING ("storeRootId", "storeTreeHash") JOIN "resource_realizations" AS r USING ("groupId") LIMIT 1)',
    ).run();
    expect(Number(changes), 'the tree last used held a realization to lose').toBe(1);
  } finally {
    database.close();
  }
}

/**
 * Every step once, in a seeded order: a commit straight after an edit, so it commits something, and
 * the return to it one or two edits later, while the store still keeps its tree. The rename in case
 * comes last: git does not see it, so a kept tree is served as it was spelled (`known-defects.md`).
 * The attributes come just before it, outside the draw: an order that commits a new directory meets
 * the `mtime` a stored tree keeps (`known-defects.md`).
 * The order is of every step, so a platform that skips one keeps the others where they are.
 */
function chainOf(random: () => number): string[] {
  const names = Object.keys(STEPS).filter((name) => !['commit', 'back', 'attributes', 'renameCase'].includes(name));
  for (let at = names.length - 1; at > 0; at -= 1) {
    const other = Math.floor(random() * (at + 1));
    [names[at], names[other]] = [names[other] ?? '', names[at] ?? ''];
  }
  const editAt = (nth: number): number => names.reduce((found, name, at) => (found.count === nth || !(name in EDITS) ? found : { count: found.count + 1, at }), { count: 0, at: 0 }).at;
  // Past the third edit the store has begun to evict.
  const committed = 4 + Math.floor(random() * 3);
  const returned = editAt(committed + 1 + Math.floor(random() * 2));
  names.splice(returned + 1, 0, 'back');
  names.splice(editAt(committed) + 1, 0, 'commit');
  return [...names, 'attributes', 'renameCase'];
}

/** The tree git would commit of what is on the disk, asked through a copy of its index. */
function treeOf(root: string): string {
  const env = { GIT_INDEX_FILE: safePath.join(root, '.git', 'chain-index') };
  copyFileSync(safePath.join(root, '.git', 'index'), env.GIT_INDEX_FILE);
  runGitOrThrow(['add', '-A'], { cwd: root, env });
  return runGitOrThrow(['write-tree'], { cwd: root, env });
}

/** {@link TREE} committed in a repository that keeps its bytes as written, and an ignored tree no step reaches. */
function plantRepository(prefix: string): string {
  const root = writeCorpus(scratch(prefix), { ...TREE, [HIDEABLE]: '# Draft\n' });
  initTestGitRepo(root);
  // A checkout must write the bytes that were committed, on Windows too.
  runGitOrThrow(['config', 'core.autocrlf', 'false'], { cwd: root });
  gitAddAll(root);
  // Left untracked, so an ignore rule can hide it.
  runGitOrThrow(['rm', '-q', '--cached', HIDEABLE], { cwd: root });
  runGitOrThrow(['commit', '-q', '-m', 'fixture'], { cwd: root });
  writeCorpus(root, { 'dist/out.md': '# Built\n' });
  return root;
}

/** The bytes the harness reaches, in one dump. */
function reachedIn(rows: Readonly<Record<string, string[]>>): Set<unknown> {
  return new Set((rows['harness_blob_facts'] ?? []).map((row) => (JSON.parse(row) as { blob: unknown }).blob));
}

/** Whether bytes the harness reached before are reached no more, though a file still holds them. */
function leftReach(before: Readonly<Record<string, string[]>>, after: Readonly<Record<string, string[]>>): boolean {
  const reached = reachedIn(after);
  const held = new Set((after['resource_realizations'] ?? []).map((row) => (JSON.parse(row) as { contentKey: unknown }).contentKey));
  return [...reachedIn(before)].some((blob) => held.has(blob) && !reached.has(blob));
}

/** Which order the chain takes. */
const SEED = 9;

/** How many trees of a root the store keeps. */
const KEPT_TREES = 3;

describe('a store kept across a chain of random edits', () => {
  // One order: a second would take the file past half its time budget. This one evicts trees that
  // share rows, and is held below to an edit that takes bytes still in the tree out of the harness's reach.
  // One test a step, in order over one store, so a slow machine spends its time limit on a step and
  // not on the chain. A step means nothing without the ones before it: run the file, never one step.
  const order = chainOf(seededRandom(SEED));
  const kept: string[] = [];
  const done: string[] = [];
  let cache = '';
  let root = '';
  // The trees run so far, the last used first.
  let used: string[] = [];
  let last: Record<string, string[]> = {};
  let left = false;
  let rebuiltByRegistry = false;

  beforeAll(async () => {
    cache = scratch('vat-edit-chain-cache-');
    root = plantRepository('vat-edit-chain-tree-');
    // The chain's own, so the end of a step does not take them.
    kept.push(...made.splice(0));
    vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
    const primed = await dump(root, 'sqlite');
    vi.unstubAllEnvs();
    for (const relation of CHAINED) expect(primed.rows[relation], `the tree fills ${relation}`).toBeDefined();
    used = [treeOf(root)];
    last = primed.rows;
  });

  afterAll(() => {
    for (const dir of kept) removeTempDir(dir);
  });

  for (const [ordinal, name] of order.entries()) {
    // A step this platform cannot take shows as skipped.
    it.skipIf(PLATFORM_STEPS[name] === false)(`step ${String(ordinal + 1)}, ${name}: answers every relation a store can reach as a store-off run does`, async () => {
      vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
      // Each step draws for itself, so a skipped one moves no other's draw.
      const random = seededRandom(SEED * 1000 + ordinal);
      STEPS[name]?.({ root, cache, below: (limit) => Math.floor(random() * limit), ordinal });
      done.push(name);
      const label = `chain ${String(SEED)}, after ${done.join(', ')}`;
      const tree = treeOf(root);
      expect(tree !== used[0], `${label}: the step moved git's tree`).toBe(name in EDITS);
      const stillKept = name !== 'loseStoredRow' && used.slice(0, KEPT_TREES).includes(tree);
      used = [tree, ...used.filter((other) => other !== tree)];
      const admittedFirst = ordinal % 4 === 1;
      if (admittedFirst) {
        __resetWorkCountersForTest();
        const resources = await admitted(root, 'sqlite');
        expect(readWorkCounters()['extent.derived'], `${label}: the registry's run derives a tree not kept`).toBe(stillKept ? 0 : 1);
        rebuiltByRegistry ||= !stillKept;
        expect(resources, `${label}: the registry`).toEqual(await admitted(root, 'off'));
      }
      const rebuilt = await dump(root, 'sqlite');
      expect(rebuilt.population, `${label}: a kept tree is served and any other derived`).toBe(stillKept || admittedFirst ? 'store' : 'derived');
      __resetWorkCountersForTest();
      const next = await dump(root, 'sqlite');
      expect(readWorkCounters()['extent.derived'], `${label}: the next run derives nothing`).toBe(0);
      const paths = await dump(root, 'sqlite', PATH_DUMP);
      const reference = await dump(root, 'off');
      expect(paths.population, `${label}: paths alone are served`).toBe('store');
      expect(paths.rows, `${label}: paths alone`)
        .toEqual(Object.fromEntries(Object.entries(reference.rows).filter(([relation]) => PATH_RELATIONS.some((spec) => spec.name === relation))));
      expect(reference.population).toBe('derived');
      expect(rebuilt.rows, `${label}: the rebuild`).toEqual(reference.rows);
      expect(next.rows, `${label}: the next run`).toEqual(reference.rows);
      left ||= leftReach(last, reference.rows);
      last = reference.rows;
    });
  }

  it('took every kind of step the store has an answer for', () => {
    expect(rebuiltByRegistry, 'the registry\'s run rebuilt a tree').toBe(true);
    expect(left, 'an edit took bytes the tree still holds out of the harness\'s reach').toBe(true);
  });

  it('names only steps the chain has as a platform\'s', () => {
    expect(order).toEqual(expect.arrayContaining(Object.keys(PLATFORM_STEPS)));
  });

  // Known defect "An edit to a declared gitignored file is served stale": git's tree cannot see it.
  // Sharing rows must widen it neither way: not into the rebuild of another tree, and not past the
  // three trees a root keeps.
  it('an ignored file\'s edit is in the next rebuild, and an earlier tree is stale only while it is kept', async () => {
    vi.stubEnv(VAT_CACHE_DIR_ENV, scratch('vat-ignored-edit-cache-'));
    const root = plantRepository('vat-ignored-edit-tree-');
    const first = await dump(root, 'sqlite');

    writeCorpus(root, { 'dist/out.md': '# Built again\n\n[one](../docs/one.md)\n' });
    edit(root, 'docs/one.md', 1);
    expect((await dump(root, 'sqlite')).rows, 'the rebuild of another tree').toEqual((await dump(root, 'off')).rows);

    back({ root });
    const returned = await dump(root, 'sqlite');
    expect(returned.population).toBe('store');
    expect(returned.rows, 'the kept tree, as it was stored').toEqual(first.rows);

    for (const ordinal of [2, 3, 4]) {
      edit(root, 'docs/one.md', ordinal);
      await dump(root, 'sqlite');
    }
    back({ root });
    const evicted = await dump(root, 'sqlite');
    expect(evicted.population, 'three newer trees put it out').toBe('derived');
    expect(evicted.rows).toEqual((await dump(root, 'off')).rows);
  });
});
