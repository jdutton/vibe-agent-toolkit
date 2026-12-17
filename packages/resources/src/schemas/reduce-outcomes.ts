/**
 * The dump of a process's stored-reduce outcomes, written at exit while `VAT_REDUCE_OUTCOMES` names
 * a directory: per staged run, per step and root, every demanded subject with how it was answered.
 *
 * Strict, and carrying no version label: the schema's own shape is the contract.
 */

import { ROOT_DEPENDENCE_ORDER, SUBJECT_OUTCOMES } from '@vibe-agent-toolkit/utils/reduce-outcomes';
import { z } from 'zod';

/** The one declaration of the reasons; the step modules' types and the dump's shape both read it. */
const RootDependenceSchema = z.enum(ROOT_DEPENDENCE_ORDER);

export type RootDependence = z.infer<typeof RootDependenceSchema>;

/** How one demanded subject was answered: served, or why it was computed. The one declaration; the step modules' types read it. */
const OutcomeSchema = z.enum(SUBJECT_OUTCOMES);

export type SubjectOutcome = z.infer<typeof OutcomeSchema>;

/** One demanded subject of one root's step. */
const SubjectSchema = z.object({
  subject: z.string(),
  outcome: OutcomeSchema,
  /** The first reason a computed subject depends on the root; null when it does not (or was served). */
  rootDependence: RootDependenceSchema.nullable(),
  /** How many recorded calls its validation replayed. */
  callsValidated: z.number().int().nonnegative(),
  /** How many files a computed resolve subject walked; null for a served or tsconfig subject. */
  walkedFiles: z.number().int().nonnegative().nullable(),
  /** The outside paths a computed resolve subject asked: how many distinct, and the first 20; null for a served or tsconfig subject. */
  outsideAsked: z.object({ total: z.number().int().nonnegative(), first: z.array(z.string()) }).strict().nullable(),
}).strict();

const RootSchema = z.object({
  root: z.string(),
  subjects: z.array(SubjectSchema),
}).strict();

/** One staged run: each step's roots. */
const RunSchema = z.object({
  tsconfig: z.array(RootSchema),
  tsResolve: z.array(RootSchema),
}).strict();

/** One process's dump. */
export const ReduceOutcomesDumpSchema = z.object({
  pid: z.number().int(),
  runs: z.array(RunSchema),
}).strict();

export type ReduceOutcomesDump = z.infer<typeof ReduceOutcomesDumpSchema>;
