/**
 * The document the stored-reduce tier keeps for one data-schema verdict (reduce
 * `dataSchemaVerdict`): what `validateRowSet` answers for one row set against one schema set, when
 * the bytes alone decided it. A `checked` verdict with its document count and errors (zero errors
 * included, so "valid" is stored, not inferred from absence), or an `unvalidated` one whose reason
 * is a repeated or indistinct YAML key or a defect whose cause the bytes decide
 * (`BYTES_DECIDED_CAUSES`).
 *
 * Strict throughout: a stored document is read back through this schema, so a field, a param or a
 * reason this build would not have written is refused, and the verdict is computed again. A reason
 * the run decided (a parse limit, a changed file, a dead worker, a filesystem fault) has no form
 * here: it is never stored. An error's `params` hold only what a message renders
 * (`RENDERED_PARAM_NAMES`). There is no version field.
 */

import { z } from 'zod';

import type { RowSetVerdict } from '../collection-data-validation.js';
import { BYTES_DECIDED_CAUSES, type BytesDecidedCause, PAIR_FAILURE_WORDS, type PairFailureCode } from '../projection/pair-failure-codes.js';
import { RENDERED_PARAM_NAMES } from '../schema-error-message.js';

const PositionSchema = z.object({ line: z.number().int(), column: z.number().int() }).strict();

/** Only the params a message renders, each as Ajv gave it. */
const RenderedParamsSchema = z.object(Object.fromEntries(RENDERED_PARAM_NAMES.map((name) => [name, z.unknown().optional()]))).strict();

const DataSchemaErrorSchema = z.object({
  doc: z.number().int().nonnegative(),
  keyword: z.string(),
  instancePath: z.string(),
  params: RenderedParamsSchema,
  propertyName: z.string().optional(),
  line: z.number().int(),
}).strict();

const PAIR_FAILURE_CODES = Object.keys(PAIR_FAILURE_WORDS) as [PairFailureCode, ...PairFailureCode[]];

/** Every cause the bytes alone decide: the only causes a stored defect may carry. */
const STORED_CAUSES = BYTES_DECIDED_CAUSES as [BytesDecidedCause, ...BytesDecidedCause[]];

/** A reason the bytes alone decide. */
const StoredReasonSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('duplicate-key'), at: PositionSchema }).strict(),
  z.object({ kind: z.literal('indistinct-keys'), at: PositionSchema }).strict(),
  z.object({ kind: z.literal('defective'), code: z.enum(PAIR_FAILURE_CODES), at: PositionSchema.optional(), cause: z.enum(STORED_CAUSES) }).strict(),
]);

/**
 * Without the keys Zod reads as present-but-undefined: Zod types an optional field `T | undefined`,
 * which `exactOptionalPropertyTypes` keeps apart from an absent one.
 */
function withoutUndefined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

const StoredDocumentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('checked'), documents: z.number().int().nonnegative(), errors: z.array(DataSchemaErrorSchema).readonly() }).strict(),
  z.object({ kind: z.literal('unvalidated'), reason: StoredReasonSchema }).strict(),
]);

/** The verdict a stored document holds. Typed `RowSetVerdict`, so a document field no verdict holds, or of another type, does not compile. */
function verdictOf(stored: z.infer<typeof StoredDocumentSchema>): RowSetVerdict {
  if (stored.kind === 'unvalidated') return { kind: 'unvalidated', reason: withoutUndefined(stored.reason) };
  return { ...stored, errors: stored.errors.map((error) => withoutUndefined(error)) };
}

/**
 * What a stored document is written from. `storedFormOf` assigns a verdict to it, so a verdict field
 * whose type no document can hold does not compile; a field the verdict gains is not caught there
 * (an object type admits extra fields) but at run time, where the strict read back refuses it and
 * the verdict is never filed. Every document read back is a verdict (`verdictOf`).
 */
export type StoredDataVerdictInput = z.input<typeof StoredDocumentSchema>;

/** One stored data-schema verdict, read as the verdict it holds. */
export const StoredDataVerdictSchema: z.ZodType<RowSetVerdict, z.ZodTypeDef, unknown> = StoredDocumentSchema.transform(verdictOf);
