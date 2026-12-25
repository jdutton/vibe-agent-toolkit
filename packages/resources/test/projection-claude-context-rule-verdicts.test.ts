/**
 * Many directories of one tree are asked which path-scoped rules may fire there, and nested ones share
 * files. Each file is tested against a pattern once for all of them, and the answer is the one a tree
 * asked for that directory alone gives.
 */

import type * as IgnoreModule from 'ignore';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const tested = vi.hoisted(() => [] as string[]);
vi.mock('ignore', async (importOriginal) => {
  const { default: real } = await importOriginal<typeof IgnoreModule>();
  const counted = (): IgnoreModule.Ignore => {
    const matcher = real();
    const ignores = matcher.ignores.bind(matcher);
    matcher.ignores = (path) => {
      tested.push(path);
      return ignores(path);
    };
    return matcher;
  };
  return { default: Object.assign(counted, { isPathValid: real.isPathValid }) };
});

const { whatLoadsAt } = await import('../src/projection/claude-context-query.js');
const { claudeContextFixture } = await import('./helpers/claude-context-fixture.js');

const DIRECTORIES = ['', 'a', 'a/b', 'a/b/c', 'a.b', 'z'];
const FILES = ['a/one.ts', 'a/b/two.ts', 'a/b/gen.ts', 'a/b/c/three.ts', 'a.b/four.ts', 'z/five.md'];
/** The rules: one that fires nowhere, one bounded by a directory, one that excludes a file. */
const TREE: Record<string, string> = {
  '.claude/rules/nowhere.md': "---\npaths: ['*.rs']\n---\nN\n",
  '.claude/rules/bounded.md': "---\npaths: ['a/b/c/*.ts']\n---\nB\n",
  '.claude/rules/excluding.md': "---\npaths: ['*.ts', '!two.ts', '!three.ts']\n---\nE\n",
  ...Object.fromEntries(FILES.map((file) => [file, 'x\n'])),
};

/** What each path-scoped rule is admitted to `directory` by. */
function rulesAt(projection: Awaited<ReturnType<typeof claudeContextFixture>>, directory: string): unknown {
  const answer = whatLoadsAt(projection, directory);
  if (answer.kind !== 'answer') throw new Error(`${directory} is not in the tree`);
  return answer.rows.map((row) => [row.path, row.admissions]);
}

beforeEach(() => {
  tested.length = 0;
});

describe('the rules that may fire in each directory of one tree', () => {
  it('are found with no file tested against a rule that fires nowhere more than once', async () => {
    const { '.claude/rules/nowhere.md': rule = '' } = TREE;
    const projection = await claudeContextFixture({ ...Object.fromEntries(FILES.map((file) => [file, 'x\n'])), '.claude/rules/nowhere.md': rule });
    tested.length = 0;

    for (const directory of DIRECTORIES) rulesAt(projection, directory);

    const counts = FILES.map((file) => [file, tested.filter((path) => path === file).length]);
    expect(counts).toEqual(FILES.map((file) => [file, 1]));
  });

  it.each([
    ['root first', DIRECTORIES],
    ['root last', DIRECTORIES.toReversed()],
  ])('are what a tree asked for that directory alone answers, %s', async (_order, directories) => {
    const shared = await claudeContextFixture(TREE);

    const together = directories.map((directory) => rulesAt(shared, directory));

    const alone: unknown[] = [];
    for (const directory of directories) alone.push(rulesAt(await claudeContextFixture(TREE), directory));
    expect(together).toEqual(alone);
  });

  it('fire on a file of that directory, never of a sibling whose name begins the same', async () => {
    const projection = await claudeContextFixture(TREE);

    const witnesses = Object.fromEntries(DIRECTORIES.map((directory) => [directory, JSON.stringify(rulesAt(projection, directory))
      .match(/"examplePath":"[^"]*"/g)?.map((text) => text.slice(15, -1)) ?? []]));

    expect(witnesses).toEqual({
      '': ['a/b/c/three.ts', 'a.b/four.ts'],
      a: ['a/b/c/three.ts', 'a/b/gen.ts'],
      'a/b': ['a/b/c/three.ts', 'a/b/gen.ts'],
      'a/b/c': ['a/b/c/three.ts'],
      'a.b': ['a.b/four.ts'],
      z: [],
    });
  });
});
