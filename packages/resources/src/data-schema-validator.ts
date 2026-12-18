/**
 * Validate reassembled data documents against a compiled schema, into structured errors that each
 * carry the line of the node they are about.
 *
 * An error keeps Ajv's structural fields only (`keyword`, `instancePath`, `propertyName`, and of
 * `params` only those its message renders, `renderedParams`) plus the document index and the line:
 * no Ajv `message` prose and no param the message does not read, so it can be stored as it stands. A
 * message is rendered from `keyword` and `params` when it is reported.
 */

import type { DataDocumentValue } from './projection/data-reassembly.js';
import { renderedParams, type SchemaErrorLike } from './schema-error-message.js';
import type { CompiledSchema } from './schema-loader.js';
import { encodeJsonPointerSegment } from './utils.js';

/** One schema error in one data document, at the line of the node it is about. */
export interface DataSchemaError {
  readonly doc: number;
  readonly keyword: string;
  readonly instancePath: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly propertyName?: string;
  readonly line: number;
}

/** The `params` that name the member an object-level error is about. */
const MEMBER_PARAMS = ['additionalProperty', 'unevaluatedProperty', 'propertyName'] as const;

/**
 * Validate each document against `compiled`.
 *
 * @param documents - The reassembled documents, in document order
 * @param compiled - The compiled schema
 * @returns The errors of every document in document order, each document's in Ajv's order
 */
export function validateDataDocuments(documents: readonly DataDocumentValue[], compiled: CompiledSchema): DataSchemaError[] {
  const errors: DataSchemaError[] = [];
  for (const document of documents) {
    if (compiled.validate(document.value)) continue;
    for (const error of compiled.validate.errors ?? []) {
      errors.push({
        doc: document.doc,
        keyword: error.keyword,
        instancePath: error.instancePath,
        params: renderedParams(error.keyword, error.params),
        ...(error.propertyName === undefined ? {} : { propertyName: error.propertyName }),
        line: lineOfError(document, error),
      });
    }
  }
  return errors;
}

/**
 * The name of the member an error is about, when it names one: its own `propertyName`, else a
 * member parameter (`additionalProperty`, `unevaluatedProperty`, `propertyName`).
 */
function memberNameOf(error: SchemaErrorLike): string | undefined {
  if (error.propertyName !== undefined) return error.propertyName;
  for (const param of MEMBER_PARAMS) {
    const named = error.params?.[param];
    if (typeof named === 'string') return named;
  }
  return undefined;
}

/**
 * The line of the node an error is about: the named member when the error names one, else the node
 * at `instancePath`; absent from the document's lines, its nearest present ancestor; else line 1.
 *
 * @param document - The document the error was raised on
 * @param error - The Ajv error
 * @returns A 1-based line
 */
export function lineOfError(document: DataDocumentValue, error: SchemaErrorLike): number {
  const member = memberNameOf(error);
  let pointer = member === undefined ? error.instancePath : `${error.instancePath}/${encodeJsonPointerSegment(member)}`;
  for (;;) {
    const line = document.lines.get(pointer);
    if (line !== undefined) return line;
    if (pointer === '') return 1;
    pointer = pointer.slice(0, pointer.lastIndexOf('/'));
  }
}
