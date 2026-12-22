/**
 * No relative import in utils' source closes a cycle.
 *
 * A cycle makes a module's evaluation order depend on which member is imported first: a binding
 * read at load is `undefined` from one entry and set from another. Counting in every io primitive
 * would pull every io file into any cycle through the counters, so the counting core
 * (`work-counters.ts`) imports nothing that counts, and its exit dump lives outside io
 * (`work-counter-dump.ts`).
 */

import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { safePath } from '../src/path.js';

import { relativeImportGraph, sourceFilesUnder } from './helpers/reached-modules.js';

// Located without loading any io module, so a cycle that breaks their evaluation cannot hide itself.
const srcDir = safePath.resolve(fileURLToPath(new URL('../src', import.meta.url)));

/**
 * The cyclic strongly connected components of a graph (Tarjan): every component of two or more
 * nodes, and every node that imports itself.
 *
 * @param graph - Each node's successors
 * @returns Each cyclic component's nodes, sorted; components sorted by their first node
 */
function cyclicComponents(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let next = 0;

  const visit = (node: string): void => {
    index.set(node, next);
    low.set(node, next);
    next += 1;
    stack.push(node);
    onStack.add(node);
    for (const successor of graph.get(node) ?? []) {
      if (!index.has(successor)) {
        visit(successor);
        low.set(node, Math.min(low.get(node) ?? 0, low.get(successor) ?? 0));
      } else if (onStack.has(successor)) {
        low.set(node, Math.min(low.get(node) ?? 0, index.get(successor) ?? 0));
      }
    }
    if (low.get(node) !== index.get(node)) return;
    const component: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop();
      if (member === undefined) break;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1 || (graph.get(node) ?? []).includes(node)) {
      components.push(component.toSorted((a, b) => a.localeCompare(b)));
    }
  };

  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  return components.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
}

describe('utils source import graph', () => {
  it('has no import cycle', () => {
    const files = sourceFilesUnder(srcDir);
    const graph = relativeImportGraph(files);
    const cycles = cyclicComponents(graph).map((component) => component.map((file) => safePath.relative(srcDir, file)));
    expect(cycles).toEqual([]);
  });

  // The walk is only as good as its graph: a graph that lost its edges finds no cycle.
  it('sees the edges it walks (negative control)', () => {
    const files = sourceFilesUnder(srcDir);
    expect(files.length).toBeGreaterThan(100);
    const graph = relativeImportGraph(files);
    expect(graph.get(safePath.join(srcDir, 'errors', 'fs-fault.ts'))).toContain(safePath.join(srcDir, 'errors', 'vat-error.ts'));
  });

  it('finds a planted cycle and a self-import', () => {
    const graph = new Map<string, string[]>([
      ['a', ['b']],
      ['b', ['c']],
      ['c', ['a', 'd']],
      ['d', []],
      ['e', ['e']],
    ]);
    expect(cyclicComponents(graph)).toEqual([['a', 'b', 'c'], ['e']]);
  });
});
