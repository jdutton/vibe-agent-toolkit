/**
 * The `data` instance's extractor: one JSON, JSONC, JSON Lines or YAML file's decoded text in,
 * its row set out (`data__files`, `data__documents`, `data__nodes`,
 * `data__conditions`), minus the `blob` and `variant` columns the data stage adds.
 * A YAML stream (variant `yaml`) is handed to `data-yaml.ts`, an `.npmrc`
 * (variant `ini`) to `data-ini.ts`, and a `.yarnrc.yml` (variant `yarnrc`) is that YAML
 * extraction kept through `data-yarnrc.ts`'s key allowlist; this module is the one
 * importer of the first two.
 * The rules all of them hold their rows to (positions, last occurrence wins, lossy
 * numbers, the caps) are `data-row-rules.ts`.
 *
 * It runs in the parse worker only (ADR I8): `parser-loader.ts` is its one
 * importer, held by `packages/dev-tools/test/parser-import-boundary.test.ts`.
 *
 * ## Structure before the parse
 *
 * `jsonc-parser`'s `parseTree` recurses once per open bracket or brace, and its
 * error recovery skips a closer that does not match, so a deep or malformed
 * document would overflow the worker's stack before any cap saw it. The text is
 * scanned first with the library's own scanner, a loop over tokens that keeps a
 * stack of the containers open: a closer that does not match the innermost open
 * container, or closes one when none is open, is a `DATA_PARSE_ERROR` without a
 * parse, so every text the parser sees nests exactly as deep as the scan
 * measured. A container is one level deeper than the one holding it, a scalar
 * root measures 0 (the convention `expandedSize` in `parse-limits.ts` keeps).
 * Past `outputDepth` the document is refused without being parsed.
 *
 * ## Rows
 *
 * Nodes in pre-order, containers included. A member is placed at its key; line
 * and column are 1-based, the column in UTF-16 code units, and CR, LF and CRLF
 * are one line break each. The last occurrence of a key wins: every earlier
 * occurrence and all of its descendants are `shadowed`, and each occurrence
 * after the first raises one `DATA_DUPLICATE_KEY` at the later member. A number
 * whose lexeme's exact decimal value differs from that of its double's shortest
 * round-trip form, or whose double is not finite, raises `DATA_LOSSY_NUMBER`.
 * JSON writes no tag and no alias: `tag` and `aliasOf` are null on every node.
 * The whole row set is held to the output caps by `factsOutputBreach`, the one
 * rule every worker answer is held to.
 *
 * A key or string holding a lone UTF-16 surrogate (an unpaired escape in
 * U+D800 to U+DFFF, which RFC 8259 admits) is `DATA_LONE_SURROGATE`: no UTF-8
 * text holds it, so two such keys a JavaScript string tells apart would be
 * stored as one.
 *
 * ## JSON Lines (variant `jsonl`)
 *
 * A `.jsonl` or `.ndjson` file is one document per record. A record is a line
 * holding anything but spaces and tabs; a line ends at LF only, as JSON Lines
 * says (https://jsonlines.org/), so a CR before the LF, or a lone CR inside a
 * record, is JSON whitespace. A blank line is skipped and numbers no document,
 * so a file of blank lines holds none. Each record is read by the strict JSON
 * rules above, its own depth pre-scan included, and every node, condition and
 * defect is placed at its real line and column in the file by the one line
 * index (where a lone CR is still a break, so positions mean the same in every
 * instance). The first record that does not
 * parse is the whole file's defect: a row set is all of a file or nothing. The
 * output caps hold the whole file's row set. A byte order mark is read only at
 * the file's start (the decode strips it); one anywhere else is a parse error.
 */

import { createRequire } from 'node:module';

import { appendAll } from '@vibe-agent-toolkit/utils';
import type * as JsoncParser from 'jsonc-parser';

import { factsOutputBreach, type OutputLimitName, type ParseLimits } from '../parse-limits.js';
import type {
  DataConditionRow,
  DataDocumentRow,
  DataFileRow,
  DataNodeRow,
  DataNodeType,
  DataVariant,
} from '../schemas/projection-data.js';
import { encodeJsonPointerSegment } from '../utils.js';

import { extractIniRows } from './data-ini.js';
import {
  type LoneSurrogate,
  loneSurrogateDefect,
  memberOrder,
  placedDefect,
  type PlacedDefect,
  pushNodeConditions,
  settleRows,
} from './data-row-rules.js';
import { extractYamlRows } from './data-yaml.js';
import { keptYarnrcRows } from './data-yarnrc.js';
import { lineStarts, positionOf } from './line-index.js';

/**
 * `jsonc-parser`, loaded by a literal `createRequire`: its `main` is a UMD
 * bundle and it has no `exports` map, so an ESM `import` of it does not resolve
 * its named exports. The version is pinned in `package.json` and by a test.
 */
const jsonc = createRequire(import.meta.url)('jsonc-parser') as typeof JsoncParser;

/** A row of the instance's tables minus the pair the data stage adds: the extractor never sees the content key. */
type WithoutPair<Row> = Omit<Row, 'blob' | 'variant'>;

/** `data__files` minus `blob` and `variant`. */
export type ExtractedDataFile = WithoutPair<DataFileRow>;

/** `data__documents` minus `blob` and `variant`. */
export type ExtractedDataDocument = WithoutPair<DataDocumentRow>;

/** `data__nodes` minus `blob` and `variant`. */
export type ExtractedDataNode = WithoutPair<DataNodeRow>;

/** `data__conditions` minus `blob` and `variant`. */
export type ExtractedDataCondition = WithoutPair<DataConditionRow>;

/** One document's row set, minus the `blob` and `variant` columns. */
export interface ExtractedDataRows {
  readonly files: readonly [ExtractedDataFile];
  readonly documents: readonly ExtractedDataDocument[];
  readonly nodes: readonly ExtractedDataNode[];
  readonly conditions: readonly ExtractedDataCondition[];
}

/**
 * The document defects the bytes alone decide: each is a `defective` pair, and each has its own row
 * in the pair-codes table of `docs/validation-codes.md` (a unit test holds the two together).
 */
export const DATA_DEFECT_CODES = ['DATA_PARSE_ERROR', 'DATA_LONE_SURROGATE', 'DATA_YAML_VERSION'] as const;

/** One {@link DATA_DEFECT_CODES} member. */
export type DataDefectCode = (typeof DATA_DEFECT_CODES)[number];

/**
 * What one row-set extraction answers, whichever instance extracts: the rows; a document defect the
 * bytes alone decide (one of the instance's `Code`s); or an output cap the bytes breach. The breach
 * is a value, not a throw, so the worker can post the limit and what was found as it does for every
 * other job (`settleJob` in `parse-pool.ts` turns it into a `ParseLimitError`).
 */
export type RowSetExtraction<Rows, Code extends string> =
  | {
    readonly outcome: 'rows';
    readonly rows: Rows;
    /** The bytes of the rows' JSON, as `outputBytes` counted them: what the row-set stage batches its store writes by. */
    readonly bytes: number;
  }
  | PlacedDefect<Code>
  | { readonly outcome: 'breach'; readonly limit: OutputLimitName; readonly found: number };

/** What one data extraction answers ({@link RowSetExtraction}). */
export type DataExtraction = RowSetExtraction<ExtractedDataRows, DataDefectCode>;

/**
 * What a data job settles to on the pool: the rows or the document's defect. A
 * breach never resolves; the pool rejects it as a `ParseLimitError`.
 */
export type DataRowsAnswer = Exclude<DataExtraction, { readonly outcome: 'breach' }>;

/** One document to extract. */
export interface DataExtractInput {
  /** The decoded text, BOM stripped. */
  readonly text: string;
  readonly variant: DataVariant;
  /** Whether the bytes carried a BOM (the decode's `encodingSource === 'bom'`). */
  readonly bom: boolean;
}

/** The only document a JSON file holds. */
const DOC = 0;

/** The variants `jsonc-parser` reads as one document. */
type JsonVariant = 'json' | 'jsonc';

/** Parse options per JSON variant: strict JSON refuses comments and trailing commas. */
const PARSE_OPTIONS: Readonly<Record<JsonVariant, JsoncParser.ParseOptions>> = {
  json: { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false },
  jsonc: { disallowComments: false, allowTrailingComma: true, allowEmptyContent: false },
};

/**
 * Extract one document's row set.
 *
 * @param input - The decoded text, its variant and whether its bytes had a BOM
 * @param limits - The output caps in force
 * @returns The rows, a {@link DataDefectCode} defect, or the output cap breached
 */
export function extractDataRows(input: DataExtractInput, limits: Pick<ParseLimits, OutputLimitName>): DataExtraction {
  if (input.variant === 'yaml') return extractYamlRows(input.text, input.bom, limits);
  if (input.variant === 'yarnrc') return keptYarnrcRows(extractYamlRows(input.text, input.bom, limits), input.text, limits);
  if (input.variant === 'ini') return extractIniRows(input.text, input.bom, limits);
  if (input.variant === 'jsonl') return extractJsonlRows(input.text, input.bom, limits);
  return extractJsonRows({ ...input, variant: input.variant }, limits);
}

/**
 * Where a JSON text sits in its file: the document it is, the file offset it starts at, and the
 * file's {@link lineStarts}, so every node, condition and defect is placed in the file.
 */
interface TextPlacement {
  readonly doc: number;
  readonly base: number;
  readonly starts: readonly number[];
}

/** One JSON text read as one document: its `data__documents` row, its nodes and conditions. */
interface JsonDocumentRows {
  readonly outcome: 'document';
  readonly document: ExtractedDataDocument;
  readonly nodes: readonly ExtractedDataNode[];
  readonly conditions: readonly ExtractedDataCondition[];
}

/**
 * Read one JSON text as one document: the depth pre-scan, the parse, then the walk.
 *
 * @param text - The document's text
 * @param variant - The parse options it is read under
 * @param limits - The output caps in force (only `outputDepth` is held here; the caller settles the row set)
 * @param placement - Where the text sits in its file
 * @returns The document's rows, a defect, or the `outputDepth` breach
 */
function jsonDocument(
  text: string,
  variant: JsonVariant,
  limits: Pick<ParseLimits, OutputLimitName>,
  placement: TextPlacement,
): JsonDocumentRows | Exclude<DataExtraction, { readonly outcome: 'rows' }> {
  const gate = depthGate(text, limits, placement);
  if (gate.outcome !== 'depth') return gate;
  const { depth } = gate;

  const errors: JsoncParser.ParseError[] = [];
  const root = jsonc.parseTree(text, errors, PARSE_OPTIONS[variant]);
  const [first] = errors;
  if (first !== undefined || root === undefined) {
    return parseErrorDefect(first, text.length, placement);
  }

  const walked = walk(root, text, placement);
  if ('lone' in walked) return loneSurrogateDefect({ ...walked.lone, offset: placement.base + walked.lone.offset }, placement.starts);
  const { nodes, conditions } = walked;
  const document = { doc: placement.doc, rootType: root.type as DataNodeType, nodeCount: nodes.length, maxDepth: depth };
  return { outcome: 'document', document, nodes, conditions };
}

/**
 * @param input - A JSON or JSONC document
 * @param limits - The output caps in force
 * @returns The rows, a defect, or the output cap breached
 */
function extractJsonRows(input: DataExtractInput & { readonly variant: JsonVariant }, limits: Pick<ParseLimits, OutputLimitName>): DataExtraction {
  const read = jsonDocument(input.text, input.variant, limits, { doc: DOC, base: 0, starts: lineStarts(input.text) });
  if (read.outcome !== 'document') return read;
  const { document, nodes, conditions } = read;
  const rows: ExtractedDataRows = {
    files: [{ documents: 1, bom: input.bom, nodeCount: document.nodeCount, maxDepth: document.maxDepth }],
    documents: [document],
    nodes,
    conditions,
  };
  return settleRows(rows, limits, { rows: 0, bytes: 0, depth: document.maxDepth });
}

/** A line holding only spaces and tabs, JSON's whitespace within a line: no record. */
const BLANK_LINE = /^[\t ]*$/u;

/** One JSON Lines line: its text, its break and a CR just before that break excluded, and the file offset it starts at. */
interface JsonLine {
  readonly text: string;
  readonly base: number;
}

/**
 * A JSON Lines file's lines. JSON Lines ends a line at LF only: a CR just before the LF is dropped
 * (JSON whitespace, so a CRLF file reads the same), and a lone CR anywhere else stays in its line,
 * where it is JSON whitespace between tokens.
 *
 * @param text - The file
 * @returns Its lines, in order; a trailing LF opens none
 */
function jsonLines(text: string): JsonLine[] {
  const lines: JsonLine[] = [];
  let base = 0;
  while (base < text.length) {
    const lf = text.indexOf('\n', base);
    if (lf < 0) {
      lines.push({ text: text.slice(base), base });
      break;
    }
    lines.push({ text: text.slice(base, text[lf - 1] === '\r' && lf > base ? lf - 1 : lf), base });
    base = lf + 1;
  }
  return lines;
}

/**
 * A JSON Lines file's row set: one document per record (a line, ended by LF, holding anything but
 * spaces and tabs), each read by the strict JSON rules and placed in the file. The first record that
 * does not read is the file's answer, unless the records before it already pass `outputRows`: the
 * walk stops at the record that passes it, so a file of many records never holds more than the cap.
 *
 * @param text - The decoded text, BOM stripped
 * @param bom - Whether the bytes carried a BOM
 * @param limits - The output caps in force
 * @returns The rows, the first record's defect, or the output cap breached
 */
function extractJsonlRows(text: string, bom: boolean, limits: Pick<ParseLimits, OutputLimitName>): DataExtraction {
  const starts = lineStarts(text);
  const documents: ExtractedDataDocument[] = [];
  const nodes: ExtractedDataNode[] = [];
  const conditions: ExtractedDataCondition[] = [];
  let maxDepth = 0;
  for (const { text: record, base } of jsonLines(text)) {
    if (BLANK_LINE.test(record)) continue;
    const read = jsonDocument(record, 'json', limits, { doc: documents.length, base, starts });
    if (read.outcome !== 'document') return read;
    documents.push(read.document);
    appendAll(nodes, read.nodes);
    appendAll(conditions, read.conditions);
    maxDepth = Math.max(maxDepth, read.document.maxDepth);
    // The rows so far already pass outputRows: stop, so memory stays bounded by the cap.
    const produced = 1 + documents.length + nodes.length + conditions.length;
    if (produced > limits.outputRows) return { outcome: 'breach', limit: 'outputRows', found: produced };
  }
  const rows: ExtractedDataRows = {
    files: [{ documents: documents.length, bom, nodeCount: nodes.length, maxDepth }],
    documents,
    nodes,
    conditions,
  };
  return settleRows(rows, limits, { rows: 0, bytes: 0, depth: maxDepth });
}

/**
 * What {@link gateJsonDepth} answers: the text's nesting depth, within `outputDepth`; or the
 * `DATA_PARSE_ERROR` a mismatched closer is; or the `outputDepth` breach.
 */
export type JsonDepthGate =
  | { readonly outcome: 'depth'; readonly depth: number }
  | PlacedDefect<'DATA_PARSE_ERROR'>
  | { readonly outcome: 'breach'; readonly limit: OutputLimitName; readonly found: number };

/**
 * The nesting pre-scan a JSON text passes before anything that recurses reads it: the depth by the
 * scanner alone ({@link scanStructure}), held to `outputDepth` by the one cap rule. The data
 * instance runs it before its parse, and the tsconfig parse job (`tsconfig-parse.ts`) runs it on
 * each rebuilt config text before TypeScript's recursive JSON reader does.
 *
 * @param text - The JSON or JSONC text
 * @param limits - The output caps in force
 * @returns The depth, the defect, or the breach
 */
export function gateJsonDepth(text: string, limits: Pick<ParseLimits, OutputLimitName>): JsonDepthGate {
  return depthGate(text, limits, { doc: DOC, base: 0, starts: lineStarts(text) });
}

/**
 * {@link gateJsonDepth}, its defect placed in the text's file.
 *
 * @param text - The JSON or JSONC text
 * @param limits - The output caps in force
 * @param placement - Where the text sits in its file
 * @returns The depth, the defect, or the breach
 */
function depthGate(text: string, limits: Pick<ParseLimits, OutputLimitName>, placement: TextPlacement): JsonDepthGate {
  const scan = scanStructure(text);
  if (typeof scan !== 'number') {
    return placedDefect('DATA_PARSE_ERROR', jsonc.printParseErrorCode(scan.error), placement.base + scan.offset, placement.starts);
  }
  // The one cap rule, applied to the depth alone before anything recurses.
  const deep = factsOutputBreach({}, limits, { rows: 0, bytes: 0, depth: scan });
  if (deep !== undefined) return { outcome: 'breach', limit: deep.limit, found: deep.found };
  return { outcome: 'depth', depth: scan };
}

/** A closer the structure scan refused: the error the parse would name, and where the closer is. */
interface StructureError {
  readonly error: JsoncParser.ParseErrorCode;
  readonly offset: number;
}

/** Each closer token, by the opener it closes. */
const CLOSER_OF: ReadonlyMap<JsoncParser.SyntaxKind, JsoncParser.SyntaxKind> = new Map([
  [jsonc.SyntaxKind.OpenBraceToken, jsonc.SyntaxKind.CloseBraceToken],
  [jsonc.SyntaxKind.OpenBracketToken, jsonc.SyntaxKind.CloseBracketToken],
]);

/** The error a parse names when the innermost open container is not closed by what closes it. */
const UNCLOSED: ReadonlyMap<JsoncParser.SyntaxKind, JsoncParser.ParseErrorCode> = new Map([
  [jsonc.SyntaxKind.CloseBraceToken, jsonc.ParseErrorCode.CloseBraceExpected],
  [jsonc.SyntaxKind.CloseBracketToken, jsonc.ParseErrorCode.CloseBracketExpected],
]);

/**
 * How deep the text's containers nest, by the scanner alone (a loop, never a
 * recursion). It keeps a stack of expected closers: an opener pushes the one
 * that closes it, and a closer pops the top. The depth is the stack's greatest
 * height. A closer that is not the top (mismatched) or meets an empty stack
 * (unopened) ends the scan as a `DATA_PARSE_ERROR` before the parse, because
 * the parse would skip it and keep nesting past the depth measured.
 *
 * @param text - The document
 * @returns The deepest nesting (0 for a scalar root), or the mismatched closer
 */
function scanStructure(text: string): number | StructureError {
  const scanner = jsonc.createScanner(text, true);
  const expected: JsoncParser.SyntaxKind[] = [];
  let deepest = 0;
  let scanned = 0;
  for (let kind = scanner.scan(); kind !== jsonc.SyntaxKind.EOF; kind = scanner.scan(), scanned += 1) {
    const closer = CLOSER_OF.get(kind);
    if (closer !== undefined) {
      expected.push(closer);
      deepest = Math.max(deepest, expected.length);
    } else if (UNCLOSED.has(kind)) {
      const innermost = expected.pop();
      if (innermost === kind) continue;
      const offset = scanner.getTokenOffset();
      if (innermost !== undefined) return { error: UNCLOSED.get(innermost) as JsoncParser.ParseErrorCode, offset };
      const error = scanned === 0 ? jsonc.ParseErrorCode.ValueExpected : jsonc.ParseErrorCode.EndOfFileExpected;
      return { error, offset };
    }
  }
  return deepest;
}

/**
 * @param error - The parse's first error, if it reported one
 * @param length - The text's length, where an error-less refusal (no root) is placed
 * @param placement - Where the text sits in its file
 * @returns The `DATA_PARSE_ERROR` message: the error's code name and where it is
 */
function parseErrorDefect(error: JsoncParser.ParseError | undefined, length: number, placement: TextPlacement): PlacedDefect<'DATA_PARSE_ERROR'> {
  const name = error === undefined ? 'ValueExpected' : jsonc.printParseErrorCode(error.error);
  return placedDefect('DATA_PARSE_ERROR', name, placement.base + (error?.offset ?? length), placement.starts);
}

/** A value node waiting to be numbered, with what its parent decided about it. */
interface PendingNode {
  readonly node: JsoncParser.Node;
  readonly parent: number | null;
  readonly pointer: string;
  readonly key: string | null;
  readonly idx: number | null;
  readonly depth: number;
  readonly shadowed: boolean;
  /** Where the node is placed: its member's key when it has one, else itself. */
  readonly offset: number;
  /**
   * The pointer of the object holding it when its key repeats an earlier
   * sibling's (one `DATA_DUPLICATE_KEY`); null when it does not.
   */
  readonly repeatIn: string | null;
}

/**
 * @param pending - A node and its parent's decisions
 * @returns Where its key, or its string value, holds a lone surrogate; undefined when neither does
 */
function loneSurrogateIn(pending: PendingNode): LoneSurrogate | undefined {
  if (pending.key !== null && !pending.key.isWellFormed()) return { inKey: true, offset: pending.offset };
  const { node } = pending;
  if (node.type === 'string' && !(node.value as string).isWellFormed()) return { inKey: false, offset: node.offset };
  return undefined;
}

/**
 * Number every node in pre-order and raise the conditions, by an explicit
 * stack (never a recursion). The first key or string holding a lone surrogate
 * ends the walk: the document has no rows.
 *
 * @param root - The parsed tree, error-free
 * @param text - The document
 * @param placement - Where the text sits in its file
 * @returns The node and condition rows, or the first lone surrogate (its offset in the text)
 */
function walk(
  root: JsoncParser.Node,
  text: string,
  placement: TextPlacement,
): { nodes: ExtractedDataNode[]; conditions: ExtractedDataCondition[] } | { lone: LoneSurrogate } {
  const nodes: ExtractedDataNode[] = [];
  const conditions: ExtractedDataCondition[] = [];
  const stack: PendingNode[] = [
    { node: root, parent: null, pointer: '', key: null, idx: null, depth: 1, shadowed: false, offset: root.offset, repeatIn: null },
  ];
  while (stack.length > 0) {
    const pending = stack.pop() as PendingNode;
    const lone = loneSurrogateIn(pending);
    if (lone !== undefined) return { lone };
    const row = nodeRow(pending, nodes.length, text, placement);
    nodes.push(row);
    pushNodeConditions(conditions, row, { repeatIn: pending.repeatIn, nonStringKey: false, yamlDuplicateKey: false });
    const children = childrenOf(pending, row.ordinal);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index] as PendingNode);
  }
  return { nodes, conditions };
}

/**
 * @param pending - The node and its parent's decisions
 * @param ordinal - Its pre-order number
 * @param text - The document
 * @param placement - Where the text sits in its file
 * @returns Its row
 */
function nodeRow(pending: PendingNode, ordinal: number, text: string, placement: TextPlacement): ExtractedDataNode {
  const { node } = pending;
  const type = node.type as DataNodeType;
  const lexeme = type === 'number' ? text.slice(node.offset, node.offset + node.length) : null;
  return {
    doc: placement.doc,
    ordinal,
    parent: pending.parent,
    pointer: pending.pointer,
    key: pending.key,
    idx: pending.idx,
    depth: pending.depth,
    type,
    value: scalarValue(node, lexeme),
    lexeme,
    childCount: node.children?.length ?? 0,
    tag: null,
    aliasOf: null,
    shadowed: pending.shadowed,
    ...positionOf(placement.base + pending.offset, placement.starts),
  };
}

/**
 * @param node - A parsed node
 * @param lexeme - Its source text when it is a number
 * @returns Its scalar value: the number its lexeme reads as (`-0` as `0`), the
 *   string or boolean; null for null, an object or an array
 */
function scalarValue(node: JsoncParser.Node, lexeme: string | null): string | number | boolean | null {
  if (lexeme !== null) {
    const number = Number(lexeme);
    return number === 0 ? 0 : number;
  }
  if (node.type === 'string' || node.type === 'boolean') return node.value as string | boolean;
  return null;
}

/**
 * A container's children, in document order, with what this container decides
 * about each: pointer, key or index, depth, and whether a later sibling with the
 * same key shadows it.
 *
 * @param pending - The container (or a scalar, which has none)
 * @param ordinal - Its pre-order number, the children's parent
 * @returns Its children
 */
function childrenOf(pending: PendingNode, ordinal: number): PendingNode[] {
  const { node } = pending;
  const children = node.children ?? [];
  const below = { parent: ordinal, depth: pending.depth + 1 };
  if (node.type === 'array') {
    return children.map((child, idx) => ({
      ...below,
      node: child,
      pointer: `${pending.pointer}/${String(idx)}`,
      key: null,
      idx,
      shadowed: pending.shadowed,
      offset: child.offset,
      repeatIn: null,
    }));
  }
  if (node.type !== 'object') return [];
  const keys = children.map((property) => property.children?.[0]?.value as string);
  const order = memberOrder(keys);
  return children.map((property, index) => {
    const key = keys[index] as string;
    const { shadowed, repeat } = order[index] as (typeof order)[number];
    return {
      ...below,
      node: property.children?.[1] as JsoncParser.Node,
      pointer: `${pending.pointer}/${encodeJsonPointerSegment(key)}`,
      key,
      idx: null,
      shadowed: pending.shadowed || shadowed,
      offset: property.offset,
      repeatIn: repeat ? pending.pointer : null,
    };
  });
}
