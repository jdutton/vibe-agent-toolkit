/**
 * The `data` instance's extractor for variant `yaml`: one YAML stream's decoded
 * text in, its row set out, in the same `data__*` shape the JSON variants fill.
 *
 * It runs in the parse worker only (ADR I8): `data-extractor.ts` and
 * `data-yaml-tree.ts`, which writes a map's tree from the same documents, are its
 * importers, held by `packages/dev-tools/test/parser-import-boundary.test.ts`.
 * The rules every variant shares (positions, last occurrence wins, lossy
 * numbers, the caps) are `data-row-rules.ts`; this module decides only what
 * YAML adds.
 *
 * ## The parse
 *
 * `yaml` (the repository's one YAML library) under YAML 1.2 and its core
 * schema, with duplicate keys admitted (`uniqueKeys: false`, so the shared
 * last-occurrence rule decides them), `<<` merges off (`merge: false`: a
 * `<<` key is stored literally, with its value, never merged) and the YAML 1.1
 * tags off (`resolveKnownTags: false`): `!!binary`, `!!timestamp`, `!!omap`,
 * `!!pairs` and `!!set` are recorded as the node's tag and read as the 1.2 core
 * node they are written as (a string, a sequence, a map), never decoded. The
 * stream is composed by the library's own `Parser` and `Composer`, the two
 * halves of `parseAllDocuments`, one token at a time, so each directive and
 * each document is seen before the next is composed: a `%YAML` directive
 * naming any version but 1.2 is `DATA_YAML_VERSION` (the library itself reads
 * 1.1 under the 1.1 schema, and an unsupported version as 1.2 with only a
 * warning). Any document or stream error is `DATA_PARSE_ERROR`, the earliest
 * one, placed; a warning (an unresolved tag) is not a defect.
 *
 * The composer recurses on nesting, and the library turns its own stack
 * overflow into an error (`RESOURCE_EXHAUSTION`), so how deep a document can
 * nest before composing fails is the thread's stack, not the bytes. Each
 * document's token tree is measured first, by an explicit stack: a collection
 * nested past `outputDepth` (a key's nesting counts too) is that breach
 * without being composed, so at the default stack no document the cap admits
 * overflows it. Should one still (a smaller `stackMb`), the error is thrown,
 * never a parse error: the worker reports it as the `stackMb` breach
 * (`isStackOverflow`), `refused`, never stored. And composing stops once the documents alone pass `outputRows`
 * (each is at least a document row and a node row), so a stream of many small
 * documents is never held whole.
 *
 * ## Positions
 *
 * From the shared line table, not the library's `LineCounter`: CR, LF and CRLF
 * are one break each and columns count UTF-16 code units, exactly as for JSON.
 * YAML 1.2 makes a lone CR a line break but the library's lexer does not, so
 * the composer is handed the text with each lone CR read as LF (one code unit
 * for one: every offset holds) and parses the lines the table counts.
 * A member is placed at its key; any other node at its value (after any tag or
 * anchor).
 *
 * ## Rows
 *
 * Documents are `doc` 0..n-1, each with its own ordinals and conditions; the
 * head row sums their nodes and takes their deepest container. An empty stream
 * has a head row of no documents and nothing else; a document with no content
 * (`---` alone) is one null root. A map is `object`, a sequence `array`, a
 * scalar its core-schema value's type. A number's `lexeme` is its source text
 * and its `value` the double the library resolves; the storage class still
 * follows the unchanged lexeme rule of the row encoder, so `0x1F` and `+1`
 * store as REAL. A non-finite number (`.inf`, `.nan`) or one whose double does
 * not hold it raises `DATA_LOSSY_NUMBER`. `tag` is the node's explicit tag as
 * the library resolves it, null when the source wrote none.
 *
 * A key that is not a string (a number, boolean, null or collection) keys its
 * member by its trimmed source text, escaped into the pointer like any key, and
 * raises `DATA_NON_STRING_KEY`; shadowing compares that text.
 *
 * ## Repeated keys, as YAML compares them
 *
 * Shadowing and `DATA_DUPLICATE_KEY` compare a key's text. YAML compares keys
 * otherwise, so where it holds a key equal to an earlier key of its mapping
 * (YAML 1.2.2, section 3.2.1.1: the keys of a mapping are unique) the later
 * member raises `DATA_YAML_DUPLICATE_KEY` too, at its key, naming no key. The
 * comparison is YAML's node equality (section 3.2.1.3) on the composed nodes
 * (`KeyIdentities`): a scalar by its tag (explicit, else the one the core
 * schema resolves its source to) and canonical form (an integer exactly, a
 * float as the real number its digits write, so `0.0` and `-0.0` are one, as
 * the core schema's canonical float `0` says, and `1e400` and `2e400` two), a
 * collection by its tag and content (a sequence's items in order, a mapping's
 * members as a set), an alias as the node its anchor names. So `~`, `null` and
 * an empty key are one key, `1` and `0x1` one, `[a]` and `[ a ]` one, `1` and
 * `1.0` two, `!foo x` and `x` two, `! x` (the non-specific tag) and `x` one. A
 * cycle (a collection holding an alias to an enclosing one) is compared as the
 * infinite tree it unfolds to, so two cycles that unfold alike are one key
 * however they are written. The keys of a mapping inside a collection key are
 * held unique too: a repeat there raises `DATA_YAML_DUPLICATE_KEY` about the
 * member whose key holds it, placed at the repeated key. The comparison's work
 * is polynomial and bounded; a document past the bound is `DATA_PARSE_ERROR`,
 * never its keys called distinct. A `DATA_DUPLICATE_KEY` with no
 * `DATA_YAML_DUPLICATE_KEY` at its node is two keys YAML holds apart that the
 * rows key alike (`"1"` and `1`).
 *
 * ## Aliases
 *
 * Expanded, by the same explicit stack that numbers every node (never a
 * recursion): an alias is a row copying the node its anchor names, and each of
 * that node's descendants is copied below it. Every row an expansion produces
 * carries `aliasOf`, the ordinal of the row it corresponds to in the anchored
 * subtree (that subtree's rows come first in pre-order and have the same
 * shape, so the k-th row of an expansion copies the anchored row plus k). A
 * copy inside a copy is part of the outer one. An anchor on a key has no row,
 * so an expansion of it has `aliasOf` null. The alias's own row is placed at
 * the alias (at its member's key when it has one); copied descendants keep
 * their original's line and column. An alias naming no anchor before it is
 * `DATA_PARSE_ERROR`.
 *
 * Rows are counted as they are produced, and the walk stops the moment the row
 * set passes `outputRows`, a container passes `outputDepth`, or the rows'
 * bytes pass `outputBytes`: an alias bomb (or a self-referencing anchor, or
 * one long anchored string aliased many times) is a breach before its
 * expansion is ever written out. The bytes are counted as a floor of each
 * row's JSON ({@link rowBytesFloor}), so a breach found during the walk is one
 * the whole row set breaches too. The finished row set is then held to every
 * cap by the shared rule, as the JSON variants are.
 *
 * A scalar the core schema resolves to anything but a string, number, boolean
 * or null (none does once the 1.1 tags are off) is `DATA_PARSE_ERROR` at the
 * node, never a throw.
 */

import { appendAll, compareCodeUnits } from '@vibe-agent-toolkit/utils';
import {
  type Alias,
  Composer,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  type Node as YamlNode,
  Parser,
  type CST,
  type Document,
  type Pair,
  type Scalar,
  type Schema,
  type YAMLError,
  type YAMLMap,
  type YAMLSeq,
} from '@vibe-agent-toolkit/utils/yaml';

import type { OutputLimitName, ParseLimits } from '../parse-limits.js';
import type { DataNodeType } from '../schemas/projection-data.js';
import { encodeJsonPointerSegment } from '../utils.js';

import type {
  DataExtractInput,
  DataExtraction,
  UnreadData,
  ExtractedDataCondition,
  ExtractedDataDocument,
  ExtractedDataNode,
} from './data-extractor.js';
import {
  type LoneSurrogate,
  loneSurrogateDefect,
  memberOrder,
  placedDefect,
  plainNumber,
  pushNodeConditions,
  pushYamlKeyRepeat,
  settleRows,
} from './data-row-rules.js';
import { lineStarts, positionOf } from './line-index.js';

/** The composer's options: YAML 1.2, core schema, duplicate keys admitted, `<<` a plain key, no 1.1 tags. */
const COMPOSE_OPTIONS = { version: '1.2', uniqueKeys: false, merge: false, resolveKnownTags: false, keepSourceTokens: false } as const;

/**
 * A CR not followed by LF. YAML 1.2 makes it a line break, the library's lexer
 * does not, so it is read as LF: one code unit for one, so every offset holds.
 */
const LONE_CR = /\r(?!\n)/g;

/** The one YAML version read. */
const READ_VERSION = '1.2';

/** The directive that names a version. */
const YAML_DIRECTIVE = '%YAML';

/** What separates a directive's name from its parameters (YAML 1.2 s-separate-in-line). */
const DIRECTIVE_SEPARATOR = /[ \t]+/;

/** A node an alias can name, and every node a row is made from. */
export type ValueNode = Scalar | YAMLMap | YAMLSeq;

/** A composed document's root, or a member's value: a node, an alias, or nothing (an absent value). */
export type Slot = ValueNode | Alias | null;

/** The output caps an extraction is held to. */
type Limits = Pick<ParseLimits, OutputLimitName>;

/** One YAML stream parsed: every document of it, none in error, and the text's line table. */
export interface ComposedYaml {
  readonly outcome: 'composed';
  readonly documents: readonly Document.Parsed[];
  readonly lines: readonly number[];
}

/**
 * Parse one YAML stream.
 *
 * @param text - The decoded text, BOM stripped
 * @param limits - The output caps in force
 * @returns The stream's documents, the first defect, or the output cap its shape alone breaches
 * @throws The composer's own stack exhaustion
 */
export function composeYaml(text: string, limits: Limits): ComposedYaml | UnreadData {
  const lines = lineStarts(text);
  const composed = composeStream(text.replaceAll(LONE_CR, '\n'), lines, limits);
  if ('outcome' in composed) return composed;
  const { documents, errors } = composed;
  // The composer's own stack overflow, which it reports as an error: the thread's stack decides it,
  // not the bytes, so it is thrown for the worker to report as the `stackMb` breach.
  const exhausted = errors.find((candidate) => candidate.code === 'RESOURCE_EXHAUSTION');
  if (exhausted !== undefined) throw exhausted;
  const error = firstError(errors);
  if (error !== undefined) return placedDefect('DATA_PARSE_ERROR', error.code, error.pos[0], lines);
  return { outcome: 'composed', documents, lines };
}

/**
 * Extract one YAML stream's row set.
 *
 * @param input - The decoded text and whether its bytes had a BOM
 * @param composed - The stream, parsed
 * @param limits - The output caps in force
 * @returns The rows, a defect, or the output cap breached
 */
export function extractYamlRows(
  { text, bom }: Pick<DataExtractInput, 'text' | 'bom'>,
  composed: ReturnType<typeof composeYaml>,
  limits: Limits,
): DataExtraction {
  if (composed.outcome !== 'composed') return composed;
  const { documents, lines } = composed;
  const walk = new StreamWalk(text, lines, limits, documents.length);
  for (const [doc, document] of documents.entries()) {
    const stopped = walk.document(doc, document.contents as Slot, document.schema);
    if (stopped !== undefined) return stopped;
  }
  const { nodes, conditions, heads } = walk;
  // A loop, never a spread: a stream of many documents would pass every head as an argument.
  let maxDepth = 0;
  for (const head of heads) maxDepth = Math.max(maxDepth, head.maxDepth);
  return settleRows({
    files: [{ documents: heads.length, bom, nodeCount: nodes.length, maxDepth }],
    documents: heads,
    nodes,
    conditions,
  }, limits);
}

/** A composed stream: its documents and every error the stream and they reported. */
interface ComposedStream {
  readonly documents: readonly Document.Parsed[];
  readonly errors: readonly YAMLError[];
}

/**
 * Compose a stream one token at a time, stopping at the first `%YAML` directive naming another
 * version, the first document nested past `outputDepth`, or once the documents alone pass
 * `outputRows`.
 *
 * @param text - The text, each lone CR read as LF
 * @param lines - Its line table
 * @param limits - The output caps in force
 * @returns The documents and errors, or the defect or breach that stops the stream
 */
function composeStream(text: string, lines: readonly number[], limits: Limits): ComposedStream | UnreadData {
  const composer = new Composer(COMPOSE_OPTIONS);
  const documents: Document.Parsed[] = [];
  for (const token of new Parser().parse(text)) {
    if (token.type === 'directive') {
      const version = versionOf(token);
      if (version !== undefined && version !== READ_VERSION) {
        return placedDefect('DATA_YAML_VERSION', `The %YAML directive names a version other than ${READ_VERSION}`, token.offset, lines);
      }
    }
    if (token.type === 'document') {
      const depth = nestingOf(token, limits.outputDepth);
      if (depth > limits.outputDepth) return { outcome: 'breach', limit: 'outputDepth', found: depth };
    }
    appendAll(documents, [...composer.next(token)]);
    const floor = 1 + 2 * documents.length;
    if (floor > limits.outputRows) return { outcome: 'breach', limit: 'outputRows', found: floor };
  }
  appendAll(documents, [...composer.end()]);
  return { documents, errors: [...composer.streamInfo().errors, ...documents.flatMap((document) => document.errors)] };
}

/**
 * @param directive - A directive token
 * @returns The version a `%YAML` directive names (its first parameter, '' when it names none);
 *   undefined for any other directive (`%TAG`, or a reserved one such as `%YAMLX`)
 */
function versionOf(directive: CST.Directive): string | undefined {
  const [name, version] = directive.source.trim().split(DIRECTIVE_SEPARATOR);
  return name === YAML_DIRECTIVE ? version ?? '' : undefined;
}

/**
 * How deep a document's token tree nests its collections, by an explicit stack: the root
 * collection is 1, as a row's depth is, and a collection under a key counts like one under a value.
 *
 * @param document - A document token
 * @param bound - The depth past which measuring stops
 * @returns The deepest nesting, or the first past `bound`
 */
function nestingOf(document: CST.Document, bound: number): number {
  let deepest = 0;
  const stack: Array<{ readonly token: CST.Token; readonly depth: number }> = [];
  const below = (token: CST.Token | null | undefined, depth: number): void => {
    if (token?.type === 'block-map' || token?.type === 'block-seq' || token?.type === 'flow-collection') stack.push({ token, depth: depth + 1 });
  };
  below(document.value, 0);
  while (stack.length > 0) {
    const { token, depth } = stack.pop() as (typeof stack)[number];
    if (depth > bound) return depth;
    deepest = Math.max(deepest, depth);
    if (!('items' in token)) continue;
    for (const item of token.items) {
      if ('key' in item) below(item.key, depth);
      below(item.value, depth);
    }
  }
  return deepest;
}

/**
 * @param errors - Every error the stream and its documents reported
 * @returns The one earliest in the text
 */
function firstError(errors: readonly YAMLError[]): YAMLError | undefined {
  return errors.reduce<YAMLError | undefined>((first, error) => (first === undefined || error.pos[0] < first.pos[0] ? error : first), undefined);
}

/** The expansion a row is part of: the anchored row it copies from, and the ordinal the alias's own row took. */
interface Expansion {
  /** The anchored node's ordinal, or null when the anchor is on a key (which has no row). */
  readonly anchor: number | null;
  readonly start: number;
}

/** A node waiting to be numbered, with what its parent decided about it. */
interface PendingNode {
  readonly slot: Slot;
  readonly parent: number | null;
  readonly pointer: string;
  readonly key: string | null;
  readonly idx: number | null;
  readonly depth: number;
  readonly shadowed: boolean;
  /** Where the node is placed: its member's key when it has one, else itself. */
  readonly offset: number;
  /** The pointer of the object holding it when its key repeats an earlier sibling's; null when it does not. */
  readonly repeatIn: string | null;
  readonly nonStringKey: boolean;
  /** Its key is one YAML holds equal to an earlier key of its mapping. */
  readonly yamlDuplicateKey: boolean;
  /** Where a mapping inside its key (a collection) first repeats a key; null when none does. */
  readonly repeatWithinKey: number | null;
  readonly expansion: Expansion | null;
}

/**
 * @param offset - Where the first collection key past the bound is
 * @param lines - The line table
 * @returns The document's defect: its keys took more than {@link KEY_COMPARISON_STEPS} to compare
 */
function keyComparisonDefect(offset: number, lines: readonly number[]): UnreadData {
  const what = `Comparing the collection keys of the document as YAML compares nodes takes more than ${String(KEY_COMPARISON_STEPS)} steps, from the key`;
  return placedDefect('DATA_PARSE_ERROR', what, offset, lines);
}

/** What one document's walk resolved its aliases to. */
type AliasTargets = ReadonlyMap<Alias, ValueNode>;

/**
 * Numbers every document's nodes in turn, holding the running row count to
 * the caps as it goes.
 */
class StreamWalk {
  readonly nodes: ExtractedDataNode[] = [];
  readonly conditions: ExtractedDataCondition[] = [];
  readonly heads: ExtractedDataDocument[] = [];
  /** A floor of the rows' JSON bytes so far ({@link rowBytesFloor}). */
  private bytes = 0;

  constructor(
    private readonly text: string,
    private readonly lines: readonly number[],
    private readonly limits: Limits,
    private readonly documentCount: number,
  ) {}

  /**
   * Number one document's nodes.
   *
   * @param doc - Its ordinal in the stream
   * @param root - Its composed root
   * @param schema - The schema it was composed under, whose tags resolve an untagged scalar key
   * @returns Nothing when its rows were added; else the defect or breach that stops the stream
   */
  document(doc: number, root: Slot, schema: Schema): DataExtraction | undefined {
    const keys = keyContext(this.text, this.lines, root, schema);
    if ('outcome' in keys) return keys;
    const nodes: ExtractedDataNode[] = [];
    const conditions: ExtractedDataCondition[] = [];
    const ordinalOf = new Map<ValueNode, number>();
    let maxDepth = 0;
    const stack: PendingNode[] = [{
      slot: root, parent: null, pointer: '', key: null, idx: null, depth: 1, shadowed: false,
      offset: root === null ? 0 : offsetOf(root), repeatIn: null, nonStringKey: false, yamlDuplicateKey: false, repeatWithinKey: null,
      expansion: null,
    }];
    while (stack.length > 0) {
      const pending = stack.pop() as PendingNode;
      const { node, expansion } = this.resolve(pending, nodes.length, keys, ordinalOf);
      const numbered = this.numbered({ doc, pending, node }, nodes.length, expansion);
      if ('outcome' in numbered) return numbered;
      const { row } = numbered;
      const container = isMap(node) || isSeq(node);
      if (container && row.depth > this.limits.outputDepth) return { outcome: 'breach', limit: 'outputDepth', found: row.depth };
      if (container) maxDepth = Math.max(maxDepth, row.depth);
      nodes.push(row);
      this.pushConditions(conditions, row, pending);
      const breach = this.producedBreach(row, nodes.length + conditions.length);
      if (breach !== undefined) return breach;
      const children = childrenOf(pending, node, row.ordinal, expansion, keys);
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index] as PendingNode);
    }
    this.heads.push({ doc, rootType: (nodes[0] as ExtractedDataNode).type, nodeCount: nodes.length, maxDepth });
    appendAll(this.nodes, nodes);
    appendAll(this.conditions, conditions);
    return undefined;
  }

  /** Append the conditions one node raises: its own, then a key repeated inside its collection key. */
  private pushConditions(conditions: ExtractedDataCondition[], row: ExtractedDataNode, pending: PendingNode): void {
    pushNodeConditions(conditions, row, pending);
    if (pending.repeatWithinKey !== null) pushYamlKeyRepeat(conditions, row, positionOf(pending.repeatWithinKey, this.lines));
  }

  /**
   * A node's row, or why it has none: a lone surrogate in its key or string, or a scalar no row holds.
   *
   * @param node - The node, its document and its parent's decisions
   * @param ordinal - Its pre-order number
   * @param expansion - The expansion its row is part of
   * @returns The row, or the defect
   */
  private numbered(
    { doc, pending, node }: Omit<TypedNode, 'scalar'>,
    ordinal: number,
    expansion: Expansion | null,
  ): { row: ExtractedDataNode } | DataExtraction {
    const scalar = readScalar(pending, node, this.lines);
    if ('outcome' in scalar) return scalar;
    return { row: this.nodeRow({ doc, pending, node, scalar }, ordinal, expansion) };
  }

  /**
   * Count one more row against `outputRows` and `outputBytes`.
   *
   * @param row - The row just produced
   * @param documentRows - The current document's node and condition rows so far, the row included
   * @returns The cap the rows so far pass, if any
   */
  private producedBreach(row: ExtractedDataNode, documentRows: number): DataExtraction | undefined {
    const produced = 1 + this.documentCount + this.nodes.length + this.conditions.length + documentRows;
    if (produced > this.limits.outputRows) return { outcome: 'breach', limit: 'outputRows', found: produced };
    this.bytes += rowBytesFloor(row);
    if (this.bytes > this.limits.outputBytes) return { outcome: 'breach', limit: 'outputBytes', found: this.bytes };
    return undefined;
  }

  /**
   * The node a pending slot stands for, and the expansion its row is part of:
   * an alias outside any expansion starts one; an original node is recorded
   * as the row its anchor's aliases copy.
   */
  private resolve(
    pending: PendingNode,
    ordinal: number,
    keys: KeyContext,
    ordinalOf: Map<ValueNode, number>,
  ): { node: ValueNode | null; expansion: Expansion | null } {
    const { slot } = pending;
    if (isAlias(slot)) {
      const node = keys.resolve(slot) as ValueNode;
      return { node, expansion: pending.expansion ?? { anchor: ordinalOf.get(node) ?? null, start: ordinal } };
    }
    if (slot !== null && pending.expansion === null && !ordinalOf.has(slot)) ordinalOf.set(slot, ordinal);
    return { node: slot, expansion: pending.expansion };
  }

  private nodeRow({ doc, pending, node, scalar }: TypedNode, ordinal: number, expansion: Expansion | null): ExtractedDataNode {
    const { type, value, lexeme } = scalar;
    const copied = expansion?.anchor ?? null;
    return {
      doc,
      ordinal,
      parent: pending.parent,
      pointer: pending.pointer,
      key: pending.key,
      idx: pending.idx,
      depth: pending.depth,
      type,
      value,
      lexeme,
      childCount: isMap(node) || isSeq(node) ? node.items.length : 0,
      tag: node?.tag ?? null,
      aliasOf: copied === null || expansion === null ? null : copied + (ordinal - expansion.start),
      shadowed: pending.shadowed,
      ...positionOf(pending.offset, this.lines),
    };
  }
}

/** A node's row type and scalar value, and a number's source text. */
interface TypedScalar {
  readonly type: DataNodeType;
  readonly value: string | number | boolean | null;
  readonly lexeme: string | null;
}

/** What a node's row is made from: its document, its parent's decisions, the node and its typed value. */
interface TypedNode {
  readonly doc: number;
  readonly pending: PendingNode;
  readonly node: ValueNode | null;
  readonly scalar: TypedScalar;
}

/**
 * @param node - A composed node, or null for an absent value
 * @returns Its row type and scalar value (a number's `-0` as `0`; null for null and containers);
 *   undefined for a scalar no row holds
 */
export function typed(node: ValueNode | null): TypedScalar | undefined {
  const lexeme = null;
  if (isMap(node)) return { type: 'object', value: null, lexeme };
  if (isSeq(node)) return { type: 'array', value: null, lexeme };
  const value: unknown = node?.value ?? null;
  if (value === null) return { type: 'null', value: null, lexeme };
  if (typeof value === 'number') return { type: 'number', value: plainNumber(value), lexeme: node?.source ?? String(value) };
  if (typeof value === 'boolean') return { type: 'boolean', value, lexeme };
  // With the 1.1 tags off, the core schema resolves every other scalar to a string (an unresolved tag keeps its source).
  if (typeof value === 'string') return { type: 'string', value, lexeme };
  return undefined;
}

/**
 * Read one value, its alias followed: the one rule of what no reader of a stream takes.
 *
 * @param at - The key it is the member of, or null, and where it is placed
 * @param node - The node
 * @param lines - The line table
 * @returns Its type and value, or the defect: a lone surrogate in its key or string, or a scalar of no type
 */
export function readScalar(at: Pick<PendingNode, 'key' | 'offset'>, node: ValueNode | null, lines: readonly number[]): TypedScalar | UnreadData {
  const lone = loneSurrogateIn(at, node);
  if (lone !== undefined) return loneSurrogateDefect(lone, lines);
  return typed(node) ?? placedDefect('DATA_PARSE_ERROR', `The scalar resolves to a ${typeof (node as Scalar).value}, which no data row holds`, at.offset, lines);
}

/**
 * The JSON of a row with every column at its shortest: each string empty, each number and each
 * nullable column a one-digit number, the shortest type name. A row's JSON is never shorter.
 */
const SHORTEST_ROW_BYTES = Buffer.byteLength(JSON.stringify({
  doc: 0, ordinal: 0, parent: 0, pointer: '', key: '', idx: 0, depth: 0, type: 'null', value: 0, lexeme: '', childCount: 0,
  tag: '', aliasOf: 0, shadowed: true, line: 0, column: 0,
} satisfies Record<keyof ExtractedDataNode, unknown>));

/**
 * A floor of one row's JSON bytes: the shortest row, plus each string column's length (a UTF-16
 * code unit is never fewer UTF-8 bytes, and escaping only lengthens). Never above the bytes
 * `factsOutputBreach` counts for the row, so a breach of the floor is a breach of the row set.
 *
 * @param row - A node row
 * @returns The floor
 */
function rowBytesFloor(row: ExtractedDataNode): number {
  const value = typeof row.value === 'string' ? row.value.length : 0;
  return SHORTEST_ROW_BYTES + row.pointer.length + (row.key?.length ?? 0) + value + (row.lexeme?.length ?? 0) + (row.tag?.length ?? 0);
}

/**
 * @param node - A composed node
 * @returns Where it starts in the text (after any tag or anchor)
 */
export function offsetOf(node: YamlNode): number {
  return node.range?.[0] ?? 0;
}

/**
 * Resolve every alias of one document to the node its anchor names: the last
 * node anchored so before the alias in document order (keys included, an
 * anchor before its own descendants), as the library's `Alias.resolve` does,
 * in one pass by an explicit stack rather than one pass per alias.
 *
 * @param root - The document's root
 * @returns Each alias's target, or the first alias that names no anchor before it
 */
function resolveAliases(root: Slot): { targets: AliasTargets } | { unresolved: Alias } {
  const targets = new Map<Alias, ValueNode>();
  const anchors = new Map<string, ValueNode>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (isAlias(node)) {
      const target = anchors.get(node.source);
      if (target === undefined) return { unresolved: node };
      targets.set(node, target);
    } else if (isScalar(node) || isMap(node) || isSeq(node)) {
      if (node.anchor !== undefined) anchors.set(node.anchor, node);
      const children = childNodesOf(node);
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
    }
  }
  return { targets };
}

/**
 * @param node - A composed node
 * @returns Every node directly under it, in document order: a map's keys and values, a sequence's items
 */
function childNodesOf(node: ValueNode): unknown[] {
  if (isMap(node)) return (node.items as Pair[]).flatMap((pair) => [pair.key, pair.value]);
  return isSeq(node) ? node.items : [];
}

/**
 * @param pending - A node and its parent's decisions
 * @param node - The node it resolved to
 * @returns Where its key, or its string value, holds a lone surrogate; undefined when neither does
 */
function loneSurrogateIn(pending: Pick<PendingNode, 'key' | 'offset'>, node: ValueNode | null): LoneSurrogate | undefined {
  if (pending.key !== null && !pending.key.isWellFormed()) return { inKey: true, offset: pending.offset };
  if (isScalar(node) && typeof node.value === 'string' && !node.value.isWellFormed()) return { inKey: false, offset: offsetOf(node) };
  return undefined;
}

/** A member's key as a row keys it. */
interface MemberKey {
  readonly key: string;
  readonly nonString: boolean;
  /** Where the member is placed: its key, or its value when it has no key node. */
  readonly offset: number;
}

/** What reading a member's key needs: the document, what its aliases name, and its keys' identities. */
export interface KeyContext {
  readonly text: string;
  /** The node a slot stands for: what an alias names, or itself. */
  readonly resolve: (slot: Slot) => ValueNode | null;
  readonly identities: KeyIdentities;
}

/**
 * What reading one document's member keys needs, or the defect that stops it: an alias naming no
 * anchor before it, or collection keys past {@link KEY_COMPARISON_STEPS} to compare.
 *
 * @param text - The stream
 * @param lines - Its line table
 * @param root - The document's composed root
 * @param schema - The schema it was composed under, whose tags resolve an untagged scalar key
 */
export function keyContext(text: string, lines: readonly number[], root: Slot, schema: Schema): KeyContext | UnreadData {
  const resolved = resolveAliases(root);
  if ('unresolved' in resolved) return placedDefect('DATA_PARSE_ERROR', 'An alias names no anchor before it', offsetOf(resolved.unresolved), lines);
  const { targets } = resolved;
  const identities = KeyIdentities.compare(root, targets, schema.tags);
  if ('exhausted' in identities) return keyComparisonDefect(identities.exhausted, lines);
  return { text, identities, resolve: (slot) => (isAlias(slot) ? targets.get(slot) as ValueNode : slot) };
}

/** The core schema's tags a key's identity names directly. */
const STRING_TAG = 'tag:yaml.org,2002:str';
const NULL_TAG = 'tag:yaml.org,2002:null';
const BOOL_TAG = 'tag:yaml.org,2002:bool';
const INT_TAG = 'tag:yaml.org,2002:int';
const FLOAT_TAG = 'tag:yaml.org,2002:float';
const MAP_TAG = 'tag:yaml.org,2002:map';
const SEQ_TAG = 'tag:yaml.org,2002:seq';
/** The non-specific tag `!`: a scalar so tagged is a string, a collection its kind. */
const NON_SPECIFIC_TAG = '!';

/**
 * The most refinement steps (a collection's signature read once, per child) comparing one
 * document's cyclic collection keys may take. Past it the document is refused as defective, never
 * its keys called distinct: a bound on work, so the bytes alone decide it. A chain of 350 aliased
 * sequences inside a key that holds it, told apart one link per round, exceeds it; a key that
 * reaches no cycle never spends a step.
 */
const KEY_COMPARISON_STEPS = 250_000;

/** A collection node. */
type YamlCollection = YAMLMap | YAMLSeq;

/** A collection key of a document: the slot written, and the collection it is or aliases. */
interface CollectionKey {
  readonly slot: Slot;
  readonly node: YamlCollection;
}

/** A collection being classified depth first: its children, and how many have been read. */
interface OpenCollection {
  readonly node: YamlCollection;
  readonly children: readonly unknown[];
  next: number;
}

/**
 * The keys of one document compared as YAML compares nodes (YAML 1.2.2, 3.2.1.3): two scalars by tag
 * and canonical form, two collections by tag and content, recursively (a sequence's items in order,
 * a mapping's key and value pairs as a set), an alias as the node its anchor names. Each identity is
 * interned to a number, so equal content is one number.
 *
 * Every collection a collection key reaches is classified once, before the document is walked. One
 * that reaches no cycle is a finite tree: its number is interned from its children's, bottom up, so
 * a collection aliased many times is read once. One that reaches a cycle is an infinite tree, never
 * equal to a finite one: these are compared together by partition refinement, the coarsest
 * partition in which two collections share a class only if their tags and their children's classes
 * agree, which is exactly YAML's equality of the trees they unfold to. Its rounds are bounded by
 * {@link KEY_COMPARISON_STEPS}.
 */
class KeyIdentities {
  readonly #ids = new Map<string, number>();
  /** Every classified collection's number. */
  readonly #collections = new Map<ValueNode, number>();
  /** The collections that reach a cycle, in the order they were finished. */
  readonly #cyclic: YamlCollection[] = [];
  readonly #cyclicSet = new Set<ValueNode>();
  /** For a collection key, where a mapping inside it first repeats a key; null when none does. */
  readonly #repeatsWithin = new Map<ValueNode, number | null>();

  private constructor(
    private readonly targets: AliasTargets,
    private readonly tags: Schema['tags'],
  ) {}

  /**
   * @param root - A document's root
   * @param targets - Its aliases' targets
   * @param tags - The schema's tags, which resolve an untagged scalar
   * @returns Its keys' identities; or, when its cyclic collection keys take more than
   *   {@link KEY_COMPARISON_STEPS} to compare, the offset of the first such key
   */
  static compare(root: Slot, targets: AliasTargets, tags: Schema['tags']): KeyIdentities | { readonly exhausted: number } {
    const identities = new KeyIdentities(targets, tags);
    const keys = collectionKeys(root, targets);
    for (const { node } of keys) identities.#classify(node);
    if (identities.#refine()) return identities;
    const first = keys.find(({ node }) => identities.#cyclicSet.has(node)) as CollectionKey;
    return { exhausted: offsetOf(first.slot as YamlNode) };
  }

  /**
   * @param key - A member's key node: a node, an alias, or null for an absent key
   * @returns Its identity: two keys are one to YAML exactly when their identities are equal
   */
  of(key: Slot): number {
    const node = this.#resolve(key);
    if (node === null || isScalar(node)) return this.#leaf(node);
    const id = this.#collections.get(node);
    // Every collection key of the document was classified before its walk began.
    if (id === undefined) throw new Error('A collection key was not classified before its document was walked');
    return id;
  }

  /**
   * @param key - A member's key node
   * @returns The offset of the first key, in document order, that repeats an earlier key of a
   *   mapping inside this key; null when none does (and for a scalar key)
   */
  repeatWithin(key: Slot): number | null {
    const node = this.#resolve(key);
    if (!isMap(node) && !isSeq(node)) return null;
    let found = this.#repeatsWithin.get(node);
    if (found === undefined) {
      found = this.#firstRepeatUnder(node);
      this.#repeatsWithin.set(node, found);
    }
    return found;
  }

  #firstRepeatUnder(root: YamlCollection): number | null {
    const seen = new Set<ValueNode>([root]);
    const stack: YamlCollection[] = [root];
    while (stack.length > 0) {
      const node = stack.pop() as YamlCollection;
      if (isMap(node)) {
        const pairs = node.items as Pair[];
        const repeat = yamlKeyRepeats(pairs, this).indexOf(true);
        if (repeat !== -1) return memberOffset(pairs[repeat] as Pair);
      }
      const children = childNodesOf(node);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = this.#resolve(children[index]);
        if ((isMap(child) || isSeq(child)) && !seen.has(child)) {
          seen.add(child);
          stack.push(child);
        }
      }
    }
    return null;
  }

  #resolve(slot: unknown): ValueNode | null {
    return isAlias(slot) ? this.targets.get(slot) ?? null : slot as ValueNode | null;
  }

  #leaf(node: Scalar | null): number {
    return this.#intern(JSON.stringify(node === null ? [NULL_TAG, ''] : scalarIdentity(node, this.tags)));
  }

  /** Classify a collection and every collection it reaches, depth first by an explicit stack. */
  #classify(root: YamlCollection): void {
    if (this.#classified(root)) return;
    const open = new Set<ValueNode>([root]);
    const stack: OpenCollection[] = [{ node: root, children: childNodesOf(root), next: 0 }];
    while (stack.length > 0) {
      const top = stack.at(-1) as OpenCollection;
      if (top.next < top.children.length) {
        const child = this.#resolve(top.children[top.next]);
        top.next += 1;
        if ((isMap(child) || isSeq(child)) && !open.has(child) && !this.#classified(child)) {
          open.add(child);
          stack.push({ node: child, children: childNodesOf(child), next: 0 });
        }
        continue;
      }
      stack.pop();
      this.#finish(top.node, open);
      open.delete(top.node);
    }
  }

  #classified(node: ValueNode): boolean {
    return this.#collections.has(node) || this.#cyclicSet.has(node);
  }

  /**
   * A collection whose children are all classified or open: one that reaches an open collection (a
   * back reference, itself included) or a cyclic one is cyclic; else its number is its content's.
   */
  #finish(node: YamlCollection, open: ReadonlySet<ValueNode>): void {
    const tokens: number[] = [];
    for (const slot of childNodesOf(node)) {
      const child = this.#resolve(slot);
      if (child === null || isScalar(child)) tokens.push(this.#leaf(child));
      else {
        const id = this.#collections.get(child);
        if (id === undefined || open.has(child)) {
          this.#cyclic.push(node);
          this.#cyclicSet.add(node);
          return;
        }
        tokens.push(id);
      }
    }
    this.#collections.set(node, this.#intern(this.#contentText(node, tokens.map(String))));
  }

  /**
   * Partition the cyclic collections into YAML's equality classes, starting from one class per tag
   * and splitting by signature until no class splits.
   *
   * @returns false when the rounds pass {@link KEY_COMPARISON_STEPS}
   */
  #refine(): boolean {
    let classes = new Map<ValueNode, number>();
    const tagClasses = new Map<string, number>();
    for (const node of this.#cyclic) classes.set(node, internIn(tagClasses, collectionTag(node)));
    let count = tagClasses.size;
    let steps = 0;
    for (;;) {
      const round = new Map<string, number>();
      const next = new Map<ValueNode, number>();
      for (const node of this.#cyclic) {
        steps += 1 + node.items.length;
        if (steps > KEY_COMPARISON_STEPS) return false;
        const tokens = childNodesOf(node).map((slot) => this.#token(slot, classes));
        next.set(node, internIn(round, `${String(classes.get(node))}|${this.#contentText(node, tokens)}`));
      }
      if (round.size === count) break;
      classes = next;
      count = round.size;
    }
    for (const [node, id] of classes) this.#collections.set(node, this.#intern(`~${String(id)}`));
    return true;
  }

  /** A child as a refinement round reads it: a cyclic collection by its class, anything else by its number. */
  #token(slot: unknown, classes: ReadonlyMap<ValueNode, number>): string {
    const child = this.#resolve(slot);
    if (child === null || isScalar(child)) return String(this.#leaf(child));
    const id = classes.get(child);
    return id === undefined ? String(this.#collections.get(child)) : `~${String(id)}`;
  }

  /** A collection's tag and content: a sequence's items in order, a mapping's pairs as a set. */
  #contentText(node: YamlCollection, tokens: readonly string[]): string {
    if (isSeq(node)) return JSON.stringify([collectionTag(node), tokens]);
    const pairs = new Set<string>();
    for (let index = 0; index < tokens.length; index += 2) pairs.add(`${String(tokens[index])}:${String(tokens[index + 1])}`);
    return JSON.stringify([collectionTag(node), '{}', [...pairs].toSorted(compareCodeUnits)]);
  }

  #intern(text: string): number {
    return internIn(this.#ids, text);
  }
}

/**
 * @param table - Texts interned so far
 * @param text - A text
 * @returns Its number in the table, the next one when it is new
 */
function internIn(table: Map<string, number>, text: string): number {
  let id = table.get(text);
  if (id === undefined) {
    id = table.size;
    table.set(text, id);
  }
  return id;
}

/**
 * @param node - A collection
 * @returns Its tag: the one written (the non-specific `!` the library already resolves to the
 *   collection's kind), else its kind's
 */
function collectionTag(node: YamlCollection): string {
  return node.tag ?? (isSeq(node) ? SEQ_TAG : MAP_TAG);
}

/**
 * Every collection key of a document, in document order: every mapping's, keys inside keys included.
 *
 * @param root - The document's root
 * @param targets - Its aliases' targets
 * @returns Each key that is a collection, or an alias to one
 */
function collectionKeys(root: Slot, targets: AliasTargets): CollectionKey[] {
  const keys: CollectionKey[] = [];
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!isMap(node) && !isSeq(node)) continue;
    if (isMap(node)) appendAll(keys, mapCollectionKeys(node, targets));
    const children = childNodesOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return keys;
}

/**
 * @param node - A mapping
 * @param targets - Its document's aliases' targets
 * @returns Its members' keys that are collections, or aliases to one, in order
 */
function mapCollectionKeys(node: YAMLMap, targets: AliasTargets): CollectionKey[] {
  const keys: CollectionKey[] = [];
  for (const { key } of node.items as Pair[]) {
    const resolved = isAlias(key) ? targets.get(key) : key;
    if (isMap(resolved) || isSeq(resolved)) keys.push({ slot: key as Slot, node: resolved });
  }
  return keys;
}

/**
 * A scalar's tag and canonical form: an integer exactly (by its text, so `!!int 0x10` and `16` are
 * one), a float as the real number its digits
 * write (so `0.0` and `-0.0` are one, `1e400` and `2e400` two; the core schema's canonical float is
 * `0` or exact scientific notation), any other value as its text.
 *
 * @param node - A key scalar
 * @param tags - The schema's tags, which resolve an untagged one
 * @returns Its tag and canonical text
 */
function scalarIdentity(node: Scalar, tags: Schema['tags']): [string, string] {
  // Parsed with no custom tag classes, every scalar's value is a primitive (a tag the schema does not
  // know leaves its text a string).
  const value = node.value as KeyPrimitive;
  // The non-specific tag `!` resolves a scalar to a string (YAML 1.2.2, 6.9.1); the library keeps it as written.
  const tag = node.tag === NON_SPECIFIC_TAG ? STRING_TAG : node.tag ?? implicitTag(node, value, tags);
  const source = String(node.source);
  if (tag === INT_TAG) return [tag, CORE_INTEGER.test(source) ? BigInt(source).toString() : scalarText(value)];
  if (tag === FLOAT_TAG) return [tag, exactReal(source, value)];
  return [tag, scalarText(value)];
}

/** A key scalar's value: a primitive, or null for an empty or null key. */
type KeyPrimitive = string | number | boolean | bigint | null | undefined;

/**
 * @param value - A key scalar's value
 * @returns The text its identity compares
 */
function scalarText(value: KeyPrimitive): string {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * @param node - An untagged scalar
 * @param value - Its value
 * @param tags - The schema's tags
 * @returns The tag the core schema resolved it under: a string, a null or a boolean by its value; a
 *   number by the first default tag whose test its source passes, as the library resolves it
 */
function implicitTag(node: Scalar, value: KeyPrimitive, tags: Schema['tags']): string {
  if (value === null) return NULL_TAG;
  if (typeof value === 'boolean') return BOOL_TAG;
  if (typeof value !== 'number') return STRING_TAG;
  const source = String(node.source);
  return tags.find((candidate) => candidate.default === true && candidate.test?.test(source) === true)?.tag ?? STRING_TAG;
}

/** A core schema integer (decimal, possibly signed, or `0x` or `0o`): its exact value is `BigInt` of its text. */
const CORE_INTEGER = /^(?:[-+]?\d+|0x[\dA-Fa-f]+|0o[0-7]+)$/;

/** Digits, possibly none. */
const DIGITS = /^\d*$/;
/** A float's exponent: a signed run of digits. */
const EXPONENT = /^[-+]?\d+$/;

/** A core schema decimal float's parts, or `undefined` for anything else (an infinity, NaN). */
interface DecimalParts {
  readonly negative: boolean;
  readonly whole: string;
  readonly fraction: string;
  readonly exponent: string;
}

/**
 * @param source - A float's source text
 * @returns Its sign, whole and fraction digits and exponent, when it is a decimal float
 */
function decimalParts(source: string): DecimalParts | undefined {
  const signed = source.startsWith('-') || source.startsWith('+');
  const [mantissa = '', exponent = '0', extra] = source.slice(signed ? 1 : 0).split(/[eE]/);
  const [whole = '', fraction = '', more] = mantissa.split('.');
  const valid = extra === undefined && more === undefined && whole + fraction !== ''
    && DIGITS.test(whole) && DIGITS.test(fraction) && EXPONENT.test(exponent);
  return valid ? { negative: source.startsWith('-'), whole, fraction, exponent } : undefined;
}

/**
 * @param source - A float's source text
 * @param value - Its value: the double it reads as, or its text under an explicit tag
 * @returns The exact real number a decimal float writes, as `<sign><digits>e<exponent>` with no
 *   leading or trailing zero digit (zero as `0`, unsigned); an infinity or NaN as its value's text
 */
function exactReal(source: string, value: KeyPrimitive): string {
  const parts = decimalParts(source);
  if (parts === undefined) return scalarText(value);
  const { negative, whole, fraction, exponent } = parts;
  const written = whole + fraction;
  let first = 0;
  while (first < written.length && written[first] === '0') first += 1;
  let end = written.length;
  while (end > first && written[end - 1] === '0') end -= 1;
  if (first === end) return '0';
  const scale = BigInt(exponent) - BigInt(fraction.length) + BigInt(written.length - end);
  return `${negative ? '-' : ''}${written.slice(first, end)}e${scale.toString()}`;
}

/**
 * @param pairs - A map's members, in document order
 * @param identities - The document's key identities
 * @returns For each member, whether YAML holds its key equal to an earlier member's
 */
function yamlKeyRepeats(pairs: readonly Pair[], identities: KeyIdentities): boolean[] {
  const seen = new Set<number>();
  return pairs.map((pair) => {
    const identity = identities.of(pair.key as Slot);
    const repeat = seen.has(identity);
    seen.add(identity);
    return repeat;
  });
}

/**
 * @param pair - A map's member
 * @returns Where it is placed: its key, or its value when it has no key node
 */
function memberOffset(pair: Pair): number {
  const placed = (pair.key ?? pair.value) as Slot;
  return placed === null ? 0 : offsetOf(placed);
}

/**
 * @param pair - A map's member
 * @param context - The document and its aliases' targets
 * @returns Its key: a string key's value (an alias to a string scalar reads as that string), any
 *   other key's trimmed source text
 */
export function memberKey(pair: Pair, { text, resolve }: KeyContext): MemberKey {
  const keyNode = pair.key as Slot;
  const offset = memberOffset(pair);
  const resolved = resolve(keyNode);
  if (isScalar(resolved) && typeof resolved.value === 'string') return { key: resolved.value, nonString: false, offset };
  const range = keyNode?.range;
  const source = range === undefined || range === null ? '' : text.slice(range[0], range[1]).trim();
  return { key: source, nonString: true, offset };
}

/**
 * A container's children, in document order, with what this container decides
 * about each: pointer, key or index, depth, place, and whether a later sibling
 * with the same key shadows it.
 *
 * @param pending - The container (or a scalar, which has none)
 * @param node - The node it resolved to
 * @param ordinal - Its pre-order number, the children's parent
 * @param expansion - The expansion its row is part of, which its children share
 * @param context - The document and its aliases' targets, to read member keys
 * @returns Its children
 */
function childrenOf(pending: PendingNode, node: ValueNode | null, ordinal: number, expansion: Expansion | null, context: KeyContext): PendingNode[] {
  const below = { parent: ordinal, depth: pending.depth + 1, expansion };
  if (isSeq(node)) {
    return node.items.map((item, idx) => {
      const slot = item as Slot;
      return {
        ...below,
        slot,
        pointer: `${pending.pointer}/${String(idx)}`,
        key: null,
        idx,
        shadowed: pending.shadowed,
        offset: slot === null ? pending.offset : offsetOf(slot),
        repeatIn: null,
        nonStringKey: false,
        yamlDuplicateKey: false,
        repeatWithinKey: null,
      };
    });
  }
  if (!isMap(node)) return [];
  const pairs = node.items as Pair[];
  const keys = pairs.map((pair) => memberKey(pair, context));
  const order = memberOrder(keys.map((member) => member.key));
  const yamlRepeats = yamlKeyRepeats(pairs, context.identities);
  return pairs.map((pair, index) => {
    const member = keys[index] as MemberKey;
    const { shadowed, repeat } = order[index] as (typeof order)[number];
    return {
      ...below,
      slot: pair.value as Slot,
      pointer: `${pending.pointer}/${encodeJsonPointerSegment(member.key)}`,
      key: member.key,
      idx: null,
      shadowed: pending.shadowed || shadowed,
      offset: member.offset,
      repeatIn: repeat ? pending.pointer : null,
      nonStringKey: member.nonString,
      yamlDuplicateKey: yamlRepeats[index] === true,
      repeatWithinKey: context.identities.repeatWithin(pair.key as Slot),
    };
  });
}
