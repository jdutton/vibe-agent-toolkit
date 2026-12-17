/**
 * The documents the stored-reduce tier keeps beside a subject's rows.
 *
 * One tsconfig subject stores a {@link TsconfigDocument}: everything the step reads of the parsed
 * config that is not a derived relation's row. One resolve subject stores a
 * {@link ResolveDocumentSchema} outcome: its rows go to the tier's row tables, so a resolved
 * outcome's stored document names no rows.
 *
 * Every schema is strict but one: a stored document is read back through its schema, so a field this
 * build does not know is refused rather than ignored, and the schema's own shape is what moves with a
 * change to it. The exception is the compiler options record, which is open because TypeScript's option
 * set is its own (a schema that listed it would load TypeScript to serve a stored answer); what it holds
 * is kept honest by the recorded `tsVersion` call, which no answer of another version passes. There is no
 * version field anywhere in them.
 */

import { z } from 'zod';

import type {
  TsconfigAskedPath,
  TsconfigDiagnostic,
  TsconfigOptions,
  TsconfigProjectReference,
  TsconfigReachOutsideGit,
} from '../projection/tsconfig-parse.js';

import { TsVariantSchema, type TsVariant } from './projection-ts.js';

/**
 * One derived row as a step holds it, minus the `root` the tier never stores. Values are the row
 * schema's own (a boolean is a boolean, a JSON column its value): the backend encodes and decodes
 * them by the relation's column kinds.
 */
export type RootlessRow = Readonly<Record<string, unknown>>;

/** Some derived relations' rows without their `root` column, by relation name. */
export type RootlessRows<Name extends string> = { readonly [N in Name]: readonly RootlessRow[] };

/** One parsed tsconfig subject, as stored. */
export interface TsconfigDocument {
  readonly path: string;
  /** Root-relative, as `rootRelativeOptions` writes them. */
  readonly options: TsconfigOptions;
  readonly fileNames: readonly string[];
  readonly projectReferences: readonly TsconfigProjectReference[];
  readonly extends: readonly string[];
  readonly errors: readonly TsconfigDiagnostic[];
  readonly reachesOutsideGit: readonly TsconfigReachOutsideGit[];
  /**
   * Exactly what the step's final refusal reads: chain-phase asks outside the root that are not
   * resolution probes, and every inputs-phase ask outside it. Non-empty means root-dependent.
   */
  readonly outsideAsks: readonly TsconfigAskedPath[];
  /** Root-relative: each output and the inputs it comes from. */
  readonly outputs: readonly (readonly [output: string, inputs: readonly string[]])[];
  /** The `fileNames` for which `hasReferenceOutput` holds. */
  readonly referenceOutputs: readonly string[];
}

/** What a resolve subject came to: its rows, a stuck config, or a package that has no rows. */
export type ResolveOutcome =
  | { readonly outcome: 'resolved'; readonly rows: RootlessRows<'ts_import_targets' | 'ts_program_files' | 'ts_import_conditions'> }
  | { readonly outcome: 'stuck'; readonly path: string; readonly variant: TsVariant }
  | { readonly outcome: 'packageNoRows'; readonly path: string };

const PathListSchema = z.array(z.string());

/** Compiler options after `rootRelativeOptions`: a JSON object, with `configFile` reduced to its name. */
const TsconfigOptionsSchema = z.record(z.string(), z.unknown()).refine(
  (options) => {
    const { configFile } = options;
    return configFile === undefined || (typeof configFile === 'object' && configFile !== null && typeof (configFile as { fileName?: unknown }).fileName === 'string');
  },
  { message: 'configFile must be an object carrying a fileName' },
) as unknown as z.ZodType<TsconfigOptions>;

const TsconfigAskedPathSchema: z.ZodType<TsconfigAskedPath> = z.object({
  path: z.string(),
  call: z.enum(['fileExists', 'directoryExists', 'getFileSystemEntries', 'readFile', 'realpath', 'files']),
  phase: z.enum(['chain', 'inputs']),
}).strict();

const TsconfigDiagnosticSchema: z.ZodType<TsconfigDiagnostic> = z.object({
  code: z.number().int(),
  category: z.number().int(),
}).strict();

const TsconfigReachOutsideGitSchema: z.ZodType<TsconfigReachOutsideGit> = z.object({
  kind: z.enum(['files-entry', 'include-entry']),
  entry: z.string(),
  path: z.string(),
}).strict();

const TsconfigProjectReferenceSchema: z.ZodType<TsconfigProjectReference> = z.object({
  path: z.string(),
  originalPath: z.string(),
  circular: z.boolean(),
}).strict();

/** A parsed tsconfig subject's stored document. */
export const TsconfigDocumentSchema: z.ZodType<TsconfigDocument> = z.object({
  path: z.string(),
  options: TsconfigOptionsSchema,
  fileNames: PathListSchema,
  projectReferences: z.array(TsconfigProjectReferenceSchema),
  extends: PathListSchema,
  errors: z.array(TsconfigDiagnosticSchema),
  reachesOutsideGit: z.array(TsconfigReachOutsideGitSchema),
  outsideAsks: z.array(TsconfigAskedPathSchema),
  outputs: z.array(z.tuple([z.string(), PathListSchema])),
  referenceOutputs: PathListSchema,
}).strict();

/**
 * A resolve subject's stored document: the outcome without its rows, which the tier keeps in its
 * row tables. An outcome whose live absence is `retryable` is never stored.
 */
export const ResolveDocumentSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('resolved') }).strict(),
  z.object({ outcome: z.literal('stuck'), path: z.string(), variant: TsVariantSchema }).strict(),
  z.object({ outcome: z.literal('packageNoRows'), path: z.string() }).strict(),
]);

/** A resolve subject's stored document. */
export type ResolveDocument = z.infer<typeof ResolveDocumentSchema>;
