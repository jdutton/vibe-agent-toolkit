/**
 * Each data document's value, rebuilt from the `data` instance's node rows: what a schema validates
 * a data file against, read from the facts rather than by parsing the bytes again.
 *
 * Only unshadowed nodes count (the last occurrence of a key wins, the fact layer's one meaning of a
 * duplicate key), so `{"a": {"x": 1}, "a": {"y": 2}}` rebuilds as `{a: {y: 2}}`. A node whose
 * parent is shadowed or absent has no place to go and is dropped with it. A number's `value`
 * stores `-0` as `0`; its `lexeme` keeps the sign, so a zero whose lexeme starts `-` is `-0`.
 *
 * The rows are walked once in ordinal order (pre-order, so a parent always precedes its children),
 * never by a recursion: a document nested as deep as the extractor admits rebuilds without
 * growing the stack.
 */

import type { DataDocumentRow, DataNodeRow } from '../schemas/projection-data.js';

/** The node columns a reassembly reads. */
export type ReassemblyNode = Pick<
  DataNodeRow,
  'doc' | 'ordinal' | 'parent' | 'pointer' | 'key' | 'idx' | 'type' | 'value' | 'lexeme' | 'shadowed' | 'line'
>;

/** One document's rebuilt value, and the line of each unshadowed node by its JSON Pointer. */
export interface DataDocumentValue {
  readonly doc: number;
  readonly value: unknown;
  readonly lines: ReadonlyMap<string, number>;
}

/** The rows a reassembly reads: the documents, and their nodes. */
interface ReassemblyRows {
  readonly documents: readonly Pick<DataDocumentRow, 'doc'>[];
  readonly nodes: readonly ReassemblyNode[];
}

/**
 * Rebuild every document's value from its unshadowed nodes.
 *
 * @param rows - The documents and their nodes, in any order
 * @returns One value per document in `doc` order; a stream of no documents is document 0 holding null
 */
export function reassembleDocuments(rows: ReassemblyRows): DataDocumentValue[] {
  if (rows.documents.length === 0) return [{ doc: 0, value: null, lines: new Map() }];
  const nodesByDoc = new Map<number, ReassemblyNode[]>();
  for (const node of rows.nodes) {
    const held = nodesByDoc.get(node.doc);
    if (held === undefined) nodesByDoc.set(node.doc, [node]);
    else held.push(node);
  }
  return rows.documents
    .map(({ doc }) => doc)
    .sort((left, right) => left - right)
    .map((doc) => ({ doc, ...reassembleOne(nodesByDoc.get(doc) ?? []) }));
}

/**
 * @param nodes - One document's nodes
 * @returns Its value (null when it has no root) and each placed node's line by pointer
 */
function reassembleOne(nodes: readonly ReassemblyNode[]): { value: unknown; lines: Map<string, number> } {
  const containers = new Map<number, unknown[] | Record<string, unknown>>();
  const lines = new Map<string, number>();
  let root: unknown = null;
  for (const node of nodes.toSorted((left, right) => left.ordinal - right.ordinal)) {
    if (node.shadowed) continue;
    const value = nodeValue(node);
    if (node.parent === null) {
      root = value;
    } else {
      const parent = containers.get(node.parent);
      if (parent === undefined) continue;
      place(parent, node, value);
    }
    if (typeof value === 'object' && value !== null) containers.set(node.ordinal, value as unknown[] | Record<string, unknown>);
    lines.set(node.pointer, node.line);
  }
  return { value: root, lines };
}

/**
 * @param node - A node row
 * @returns A fresh empty container for an object or array; a scalar's value (`-0` restored from its lexeme)
 */
function nodeValue(node: ReassemblyNode): unknown {
  if (node.type === 'object') return {};
  if (node.type === 'array') return [];
  if (node.type === 'number' && node.value === 0 && node.lexeme?.startsWith('-') === true) return -0;
  return node.value;
}

/**
 * Put a child into its container: an array element after the ones before it, a member at its key. A member is
 * defined as an own property, so a key such as `__proto__` is data, as `JSON.parse` reads it.
 *
 * @param parent - The container
 * @param node - The child's row
 * @param value - The child's value
 */
function place(parent: unknown[] | Record<string, unknown>, node: ReassemblyNode, value: unknown): void {
  if (Array.isArray(parent)) {
    // Ordinal order is index order, and no element is shadowed: its index is the array's length.
    parent.push(value);
    return;
  }
  Object.defineProperty(parent, node.key ?? '', { value, enumerable: true, writable: true, configurable: true });
}
