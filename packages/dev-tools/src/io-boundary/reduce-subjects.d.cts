/** One stored reduce: its name, the module that runs it, and the function it records. */
interface ReduceSubject {
  /** The reduce, as `ReduceName` in `store.ts` names it. */
  readonly reduce: string;
  /** The one module that calls `fn`, repo-relative. */
  readonly step: string;
  /** The module that exports `fn`, repo-relative: the entry of the reduce's zone. */
  readonly subject: string;
  readonly fn: string;
}

export declare const REDUCE_SUBJECTS: readonly ReduceSubject[];
