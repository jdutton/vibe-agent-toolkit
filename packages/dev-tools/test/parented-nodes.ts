/** The nodes of a source text, for the structure tests that ask of a node what it is in. */

import ts from 'typescript';

import { nodesOf } from '../src/typescript-ast.cjs';

const walked = new Map<string, readonly ts.Node[]>();

/**
 * Every node of a source text, depth first, each knowing its parent. Kept per text: the detectors of one test file each
 * look at many of the same sources, and the parse and the walk are most of what a look costs.
 */
export function parentedNodesOf(body: string): readonly ts.Node[] {
  let nodes = walked.get(body);
  if (nodes === undefined) {
    // No detector asks a JSDoc comment anything, and reading those is a third of the parse.
    nodes = nodesOf(ts.createSourceFile('module.ts', body, { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone }, true));
    walked.set(body, nodes);
  }
  return nodes;
}
