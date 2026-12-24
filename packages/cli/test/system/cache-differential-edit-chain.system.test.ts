/**
 * A chain of random edits over one store: after each, the query lane answers every relation as a
 * store-off run of the same tree does, row by row and by content, and the next run of that tree is
 * a hit that answers the same. One store across the whole chain, so what each rebuild files, and
 * what it reuses of the trees before it, is what the next is judged on.
 *
 * The chain moves the working tree every way git can see: a file edited, added, deleted, renamed,
 * copied or made executable, a directory replaced by a file or a link, an ignore rule, the config,
 * a commit, and a return to an earlier tree. One step loses a stored row instead, which must cost
 * a rebuild and never an answer.
 */

import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { readWorkCounters, relativeEscapesRoot, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, PROJECTION_STORE_ENV, symlinkCapability, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest, createTempDir, removeTempDir, seededRandom } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { withQueriedProjection } from '../../src/utils/projection-query.js';
import { DUMPED_RELATIONS, dumpSqlOf, rowsByContent } from '../helpers/cache-differential.js';
import { storeFilesUnder } from '../helpers/projection-store-probe.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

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

/** Every relation, each row as its JSON text. */
const DUMP = dumpSqlOf(DUMPED_RELATIONS);

/** The relations the tree must fill, so an edit that leaves one short is seen. */
const CHAINED = ['blob_references', 'claude_rule_patterns', 'edges', 'resource_realizations', 'resource_tags', 'ts_imports', 'workspace_dependencies'];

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
 * The dump of `root`, through the store or without it, as sets of rows by content.
 *
 * @param root - The tree
 * @param store - The store selection
 * @returns Relation to its distinct rows, and where the population came from
 */
async function dump(root: string, store: 'sqlite' | 'off'): Promise<{ rows: Record<string, string[]>; population: string }> {
  vi.stubEnv(PROJECTION_STORE_ENV, store);
  const noop = (): void => undefined;
  let answer: { rows: { relation: string; row: string }[]; population: string } | undefined;
  await withQueriedProjection(
    { root, verb: 'resources query', logger: { info: noop, warn: noop, error: noop, debug: noop }, statements: [DUMP], base: 'HEAD' },
    (query, provenance) => {
      answer = { rows: query(DUMP) as { relation: string; row: string }[], population: provenance.population };
    },
  );
  if (answer === undefined) throw new Error('the query lane never ran its work');
  const flat = answer.rows.map(({ relation, row }) => ({ ...(JSON.parse(row) as Record<string, unknown>), 'relation ': relation }));
  const rows: Record<string, string[]> = {};
  const seen = new Set<string>();
  for (const row of rowsByContent(flat, root)) {
    const text = JSON.stringify(row);
    // A tracked file and an untracked copy of it are two keys store-on and one store-off.
    if (seen.has(text)) continue;
    seen.add(text);
    const relation = String(row['relation ']);
    const held = rows[relation] ?? [];
    held.push(text);
    rows[relation] = held;
  }
  return { rows, population: answer.population };
}

/** What a step may use: the tree, a draw, and git. */
interface Step {
  readonly root: string;
  readonly cache: string;
  readonly below: (limit: number) => number;
  readonly ordinal: number;
}

/** Every regular file of the tree, the git directory aside, sorted. */
function filesOf(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    // A link is no file to edit: a step plants one and another takes it away.
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile())
    .map((entry) => toForwardSlash(safePath.relative(root, safePath.join(entry.parentPath, entry.name))))
    .filter((path) => relativeEscapesRoot(safePath.relative('.git', path)) && path !== CONFIG && path !== '.gitignore')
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
    rmSync(safePath.join(root, REPLACED), { recursive: true, force: true });
    writeFileSync(safePath.join(root, REPLACED), `A file now ${String(ordinal)}\n`);
  },
  directoryToLink: ({ root }) => {
    const link = symlinkCapability();
    if (link === null) return;
    rmSync(safePath.join(root, REPLACED), { recursive: true, force: true });
    createSymlink(link, safePath.join(root, 'pkg'), safePath.join(root, REPLACED), 'dir');
  },
  directoryBack: ({ root, ordinal }) => {
    const at = safePath.join(root, REPLACED);
    if (existsSync(at) && !lstatSync(at).isDirectory()) rmSync(at);
    writeCorpus(root, { [`${REPLACED}/two.md`]: `# Two again ${String(ordinal)}\n\n[one](../one.md)\n` });
  },
  ignore: ({ root, below }) => writeFileSync(safePath.join(root, '.gitignore'), ['dist/\n', 'dist/\ncopies/\n', 'dist/\ndocs/sub\n', ''][below(4)] ?? ''),
  config: ({ root, below }) => writeFileSync(safePath.join(root, CONFIG), `resources:\n  collections:\n    docs:\n      include: ["${below(2) === 0 ? 'docs' : 'pkg'}/**/*.md"]\n`),
  commit: ({ root, ordinal }) => {
    runGitOrThrow(['add', '-A'], { cwd: root });
    runGitOrThrow(['commit', '-q', '--allow-empty', '-m', `step ${String(ordinal)}`], { cwd: root });
  },
  back: ({ root }) => {
    runGitOrThrow(['checkout', '-q', '-f', 'HEAD', '--', '.'], { cwd: root });
  },
  loseStoredRow,
};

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

/** Every kind of edit once, in a seeded order, so a chain skips none. */
function chainOf(random: () => number): string[] {
  const names = Object.keys(EDITS);
  for (let at = names.length - 1; at > 0; at -= 1) {
    const other = Math.floor(random() * (at + 1));
    [names[at], names[other]] = [names[other] ?? '', names[at] ?? ''];
  }
  return names;
}

describe('a store kept across a chain of random edits', () => {
  // One order of the edits; another seed is another order, and each costs its own half minute of git.
  it.each([1])('answers every relation as a store-off run does, after each edit: chain %i', async (seed) => {
    const cache = scratch('vat-edit-chain-cache-');
    vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
    const root = writeCorpus(scratch('vat-edit-chain-tree-'), TREE);
    commitTestFixture(root);
    // An ignored tree no edit reaches, which every run enumerates.
    writeCorpus(root, { 'dist/out.md': '# Built\n' });
    const random = seededRandom(seed);
    const primed = await dump(root, 'sqlite');
    for (const relation of CHAINED) expect(primed.rows[relation], `the tree fills ${relation}`).toBeDefined();
    const done: string[] = [];
    for (const [ordinal, name] of chainOf(random).entries()) {
      EDITS[name]?.({ root, cache, below: (limit) => Math.floor(random() * limit), ordinal });
      done.push(name);
      const label = `chain ${String(seed)}, after ${done.join(', ')}`;
      const rebuilt = await dump(root, 'sqlite');
      __resetWorkCountersForTest();
      const next = await dump(root, 'sqlite');
      expect(readWorkCounters()['extent.derived'], `${label}: the next run derives nothing`).toBe(0);
      const reference = await dump(root, 'off');
      expect(reference.population).toBe('derived');
      expect(rebuilt.rows, `${label}: the rebuild`).toEqual(reference.rows);
      expect(next.rows, `${label}: the next run`).toEqual(reference.rows);
    }
  });

  // Known defect "An edit to a declared gitignored file is served stale": git's tree cannot see it.
  // Sharing rows must widen it neither way: not into the rebuild of another tree, and not past the
  // three trees a root keeps.
  it('an ignored file\'s edit is in the next rebuild, and an earlier tree is stale only while it is kept', async () => {
    vi.stubEnv(VAT_CACHE_DIR_ENV, scratch('vat-ignored-edit-cache-'));
    const root = writeCorpus(scratch('vat-ignored-edit-tree-'), TREE);
    commitTestFixture(root);
    writeCorpus(root, { 'dist/out.md': '# Built\n' });
    const first = await dump(root, 'sqlite');

    writeCorpus(root, { 'dist/out.md': '# Built again\n\n[one](../docs/one.md)\n' });
    edit(root, 'docs/one.md', 1);
    expect((await dump(root, 'sqlite')).rows, 'the rebuild of another tree').toEqual((await dump(root, 'off')).rows);

    EDITS['back']?.({ root, cache: '', below: () => 0, ordinal: 0 });
    const returned = await dump(root, 'sqlite');
    expect(returned.population).toBe('store');
    expect(returned.rows, 'the kept tree, as it was stored').toEqual(first.rows);

    for (const ordinal of [2, 3, 4]) {
      edit(root, 'docs/one.md', ordinal);
      await dump(root, 'sqlite');
    }
    EDITS['back']?.({ root, cache: '', below: () => 0, ordinal: 0 });
    const evicted = await dump(root, 'sqlite');
    expect(evicted.population, 'three newer trees put it out').toBe('derived');
    expect(evicted.rows).toEqual((await dump(root, 'off')).rows);
  });
});
