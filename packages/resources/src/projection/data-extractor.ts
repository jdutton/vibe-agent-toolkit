/**
 * The `data` instance's extractor: one JSON, JSONC, JSON Lines or YAML file's decoded text in,
 * its row set out (`data__files`, `data__documents`, `data__nodes`,
 * `data__conditions`), minus the `blob` and `variant` columns the data stage adds.
 * A YAML stream (variant `yaml`) is handed to `data-yaml.ts`, an `.npmrc`
 * (variant `ini`) to `data-ini.ts`, and a `.yarnrc.yml` (variant `yarnrc`) is that YAML
 * extraction kept through `data-yarnrc.ts`'s key allowlist; no lane outside this module
 * reaches the first two.
 * The rules all of them hold their rows to (positions, last occurrence wins, lossy
 * numbers, the caps) are `data-row-rules.ts`.
 *
 * It runs in the parse worker only (ADR I8): `parser-loader.ts` is its one
 * importer, held by `packages/dev-tools/test/parser-import-boundary.test.ts`.
 *
 * ## One parse, every consumer
 *
 * What the parsers build is a {@link DataParse}, and the rows are made from it by a consumer
 * ({@link DATA_CONSUMERS}). A job with several consumers of one file makes each parse once
 * ({@link extractDataRowSets}). An `.npmrc` and a `.yarnrc.yml` may hold credentials, so a consumer of
 * one is handed the rows `data-ini.ts` or `data-yarnrc.ts` kept, never its text or its whole parse.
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

import type { DataKind } from '@vibe-agent-toolkit/schema/module-types';
import { appendAll } from '@vibe-agent-toolkit/utils';
import jsonc from 'jsonc-parser';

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
  plainNumber,
  pushNodeConditions,
  settleRows,
} from './data-row-rules.js';
import { packJson, TreePacker } from './data-tree.js';
import { packYaml } from './data-yaml-tree.js';
import { composeYaml, type ComposedYaml, extractYamlRows } from './data-yaml.js';
import { keptYarnrcRows } from './data-yarnrc.js';
import { lineStarts, positionOf } from './line-index.js';
import { consumed, type ConsumerExtraction, once, type RowSetConsumers } from './row-set-consumers.js';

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

/** Why a file has no rows and no tree. */
export type Unread<Code extends string> = Exclude<RowSetExtraction<never, Code>, { readonly outcome: 'rows' }>;

/** {@link Unread}, of a data file. */
export type UnreadData = Unread<DataDefectCode>;

/** What one data extraction answers ({@link RowSetExtraction}). */
export type DataExtraction = RowSetExtraction<ExtractedDataRows, DataDefectCode>;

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
const PARSE_OPTIONS: Readonly<Record<JsonVariant, jsonc.ParseOptions>> = {
  json: { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false },
  jsonc: { disallowComments: false, allowTrailingComma: true, allowEmptyContent: false },
};

/** The output caps an extraction is held to. */
type Limits = Pick<ParseLimits, OutputLimitName>;

/** One JSON text's tree, and how deep its containers nest. */
interface JsonTree {
  readonly outcome: 'tree';
  readonly root: jsonc.Node;
  readonly depth: number;
}

/** The variants whose files may hold credentials: read through a list of the keys kept. */
type KeptVariant = 'ini' | 'yarnrc';

/** One file as every consumer of it reads it, each parse of it made at most once. */
type DataParse = OpenParse | KeptParse;

/** A file whose text a consumer may read. */
interface OpenParse {
  readonly variant: Exclude<DataVariant, KeptVariant>;
  readonly input: DataExtractInput;
  /** The output caps the job runs under. */
  readonly limits: Limits;
  /** The file as one YAML stream. */
  readonly yaml: () => ComposedYaml | UnreadData;
  /** One JSON text of the file, the text `placement` starts, as a tree. */
  readonly json: (text: string, variant: JsonVariant, placement: TextPlacement) => JsonTree | UnreadData;
}

/** A file that may hold credentials: the rows kept of it, and nothing they were read from. */
interface KeptParse {
  readonly variant: KeptVariant;
  readonly rows: () => DataExtraction;
}

/**
 * A file's parses, none made yet.
 *
 * @param input - The decoded text, its variant and whether its bytes had a BOM
 * @param limits - The output caps in force
 * @param consumers - How many consumers read it: a tree is held only for a second one, so a JSON
 *   Lines file read once never holds every record's tree at a time
 * @returns The parses
 */
function dataParseOf(input: DataExtractInput, limits: Limits, consumers: number): DataParse {
  const { text, variant } = input;
  if (variant === 'ini') return { variant, rows: once(() => extractIniRows(text, input.bom, limits)) };
  if (variant === 'yarnrc') return { variant, rows: once(() => keptYarnrcRows(extractYamlRows(input, composeYaml(text, limits), limits), text, limits)) };
  const trees = new Map<number, JsonTree | UnreadData>();
  return {
    variant,
    input,
    limits,
    yaml: once(() => composeYaml(text, limits)),
    json: (record, options, placement) => {
      const tree = trees.get(placement.base) ?? jsonTree(record, options, limits, placement);
      if (consumers > 1) trees.set(placement.base, tree);
      return tree;
    },
  };
}

/** The consumers of a data parse, by name: the `data` instance. */
export const DATA_CONSUMERS: RowSetConsumers<DataParse> = { data: dataRowsOf };

/**
 * Extract one document's row set for each of a job's consumers, over one parse.
 *
 * @param input - The decoded text, its variant and whether its bytes had a BOM
 * @param limits - The output caps in force, which hold each consumer's rows alone
 * @param names - The job's consumers
 * @param consumers - Every consumer of a data parse
 * @returns Each named consumer's answer, in `names` order
 */
export function extractDataRowSets(input: DataExtractInput, limits: Limits, names: readonly string[], consumers: RowSetConsumers<DataParse>): readonly ConsumerExtraction[] {
  return consumed(names, consumers, dataParseOf(input, limits, names.length));
}

/** The `data` instance's rows of one parsed file. */
function dataRowsOf(parse: DataParse): DataExtraction {
  if ('rows' in parse) return parse.rows();
  if (parse.variant === 'yaml') return extractYamlRows(parse.input, parse.yaml(), parse.limits);
  if (parse.variant === 'jsonl') return extractJsonlRows(parse);
  return extractJsonRows(parse, parse.variant);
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
 * Parse one JSON text: the depth pre-scan, then the parse.
 *
 * @param text - The document's text
 * @param variant - The parse options it is read under
 * @param limits - The output caps in force (only `outputDepth` is held here; the caller settles the row set)
 * @param placement - Where the text sits in its file
 * @returns The tree, a defect, or the `outputDepth` breach
 */
function jsonTree(text: string, variant: JsonVariant, limits: Limits, placement: TextPlacement): JsonTree | UnreadData {
  const gate = depthGate(text, limits, placement);
  if (gate.outcome !== 'depth') return gate;

  const errors: jsonc.ParseError[] = [];
  const root = jsonc.parseTree(text, errors, PARSE_OPTIONS[variant]);
  const [first] = errors;
  if (first !== undefined || root === undefined) {
    return parseErrorDefect(first, text.length, placement);
  }
  return { outcome: 'tree', root, depth: gate.depth };
}

/**
 * Read one JSON text as one document: its tree, then the walk.
 *
 * @param parse - The file's parses
 * @param text - The document's text
 * @param variant - The parse options it is read under
 * @param placement - Where the text sits in its file
 * @returns The document's rows, a defect, or the `outputDepth` breach
 */
function jsonDocument(parse: OpenParse, text: string, variant: JsonVariant, placement: TextPlacement): JsonDocumentRows | UnreadData {
  const tree = parse.json(text, variant, placement);
  if (tree.outcome !== 'tree') return tree;
  const { root, depth } = tree;

  const walked = walk(root, text, placement);
  if ('lone' in walked) return loneSurrogateDefect({ ...walked.lone, offset: placement.base + walked.lone.offset }, placement.starts);
  const { nodes, conditions } = walked;
  const document = { doc: placement.doc, rootType: root.type as DataNodeType, nodeCount: nodes.length, maxDepth: depth };
  return { outcome: 'document', document, nodes, conditions };
}

/**
 * @param parse - A JSON or JSONC document's parses
 * @param variant - Which of the two it is
 * @returns The rows, a defect, or the output cap breached
 */
function extractJsonRows(parse: OpenParse, variant: JsonVariant): DataExtraction {
  const { input, limits } = parse;
  const read = jsonDocument(parse, input.text, variant, { doc: DOC, base: 0, starts: lineStarts(input.text) });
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

/** A data file as a map gets it: a `PackedTree` as text (`data-tree.ts`), or why it has none. */
export type DataTreeRead = { readonly outcome: 'tree'; readonly packed: string } | UnreadData;

/**
 * Read one data file for its maps, by the parse and the refusals of the `data` instance. Its caps on
 * rows are not a tree's, so they are not applied; how deep it may nest is.
 *
 * @param text - The decoded text, BOM stripped
 * @param kind - How it is read
 * @param limits - The output caps in force
 */
export function readDataTree(text: string, kind: DataKind, limits: Limits): DataTreeRead {
  const packer = new TreePacker();
  const uncapped = { ...limits, outputRows: Number.POSITIVE_INFINITY, outputBytes: Number.POSITIVE_INFINITY };
  const unread = kind === 'yaml' ? packYamlText(text, uncapped, packer) : packJsonText(text, kind, uncapped, packer);
  return unread ?? { outcome: 'tree', packed: packer.packed() };
}

function packYamlText(text: string, limits: Limits, packer: TreePacker): UnreadData | undefined {
  const composed = composeYaml(text, limits);
  return composed.outcome === 'composed' ? packYaml(text, composed, limits, packer) : composed;
}

/** Every JSON text of a file, one after the other, so that no more than one tree is held at a time. */
function packJsonText(text: string, kind: Exclude<DataKind, 'yaml'>, limits: Limits, packer: TreePacker): UnreadData | undefined {
  const starts = lineStarts(text);
  const variant = kind === 'jsonl' ? 'json' : kind;
  for (const { text: record, base } of kind === 'jsonl' ? jsonRecords(text) : [{ text, base: 0 }]) {
    const tree = jsonTree(record, variant, limits, { doc: DOC, base, starts });
    if (tree.outcome !== 'tree') return tree;
    const lone = packJson(tree.root, record, base, packer);
    if (lone !== undefined) return loneSurrogateDefect({ ...lone, offset: base + lone.offset }, starts);
  }
  return undefined;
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

/** A JSON Lines file's records: its lines but the blank ones. */
const jsonRecords = (text: string): JsonLine[] => jsonLines(text).filter(({ text: line }) => !BLANK_LINE.test(line));

/**
 * A JSON Lines file's row set: one document per record (a line, ended by LF, holding anything but
 * spaces and tabs), each read by the strict JSON rules and placed in the file. The first record that
 * does not read is the file's answer, unless the records before it already pass `outputRows`: the
 * walk stops at the record that passes it, so a file of many records never holds more than the cap.
 *
 * @param parse - The file's parses
 * @returns The rows, the first record's defect, or the output cap breached
 */
function extractJsonlRows(parse: OpenParse): DataExtraction {
  const { input: { text, bom }, limits } = parse;
  const starts = lineStarts(text);
  const documents: ExtractedDataDocument[] = [];
  const nodes: ExtractedDataNode[] = [];
  const conditions: ExtractedDataCondition[] = [];
  let maxDepth = 0;
  for (const { text: record, base } of jsonRecords(text)) {
    const read = jsonDocument(parse, record, 'json', { doc: documents.length, base, starts });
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
export function gateJsonDepth(text: string, limits: Limits): JsonDepthGate {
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
function depthGate(text: string, limits: Limits, placement: TextPlacement): JsonDepthGate {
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
  readonly error: jsonc.ParseErrorCode;
  readonly offset: number;
}

/** Each closer token, by the opener it closes. */
const CLOSER_OF: ReadonlyMap<jsonc.SyntaxKind, jsonc.SyntaxKind> = new Map([
  [jsonc.SyntaxKind.OpenBraceToken, jsonc.SyntaxKind.CloseBraceToken],
  [jsonc.SyntaxKind.OpenBracketToken, jsonc.SyntaxKind.CloseBracketToken],
]);

/** The error a parse names when the innermost open container is not closed by what closes it. */
const UNCLOSED: ReadonlyMap<jsonc.SyntaxKind, jsonc.ParseErrorCode> = new Map([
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
  const expected: jsonc.SyntaxKind[] = [];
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
      if (innermost !== undefined) return { error: UNCLOSED.get(innermost) as jsonc.ParseErrorCode, offset };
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
function parseErrorDefect(error: jsonc.ParseError | undefined, length: number, placement: TextPlacement): PlacedDefect<'DATA_PARSE_ERROR'> {
  const name = error === undefined ? 'ValueExpected' : jsonc.printParseErrorCode(error.error);
  return placedDefect('DATA_PARSE_ERROR', name, placement.base + (error?.offset ?? length), placement.starts);
}

/** A value node waiting to be numbered, with what its parent decided about it. */
interface PendingNode {
  readonly node: jsonc.Node;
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
  root: jsonc.Node,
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
function scalarValue(node: jsonc.Node, lexeme: string | null): string | number | boolean | null {
  if (lexeme !== null) return plainNumber(Number(lexeme));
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
      node: property.children?.[1] as jsonc.Node,
      pointer: `${pending.pointer}/${encodeJsonPointerSegment(key)}`,
      key,
      idx: null,
      shadowed: pending.shadowed || shadowed,
      offset: property.offset,
      repeatIn: repeat ? pending.pointer : null,
    };
  });
}
