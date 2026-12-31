/**
 * The handles a stored-reduce subject computes through, and the types that cross between the steps
 * and the tier. Type-only: nothing here runs, and nothing here loads TypeScript.
 *
 * A subject is one demanded config. Its computation is a function of the answers it was told, and
 * the handle is how it is told: every question a subject asks goes through the handle, which records
 * it, so the same record serves a computed answer and validates a stored one. A module that fills
 * one of the two per-subject functions imports a crossing name from here and re-declares none.
 */

import type { WorkCounter } from '@vibe-agent-toolkit/utils';

import type { TsFileRow, TsImportsRow, TsRouteRow, TsVariant } from '../schemas/projection-ts.js';
import type { TsconfigClosureRow } from '../schemas/projection-tsconfig.js';
import type { RootDependence } from '../schemas/reduce-outcomes.js';
import type { ResolveOutcome, TsconfigDocument } from '../schemas/stored-reduce.js';
import type { TsFacade } from '../ts-facade.js';
import type ts from '../vendor/typescript.cjs';

import type { DeclaredReads } from './declared-reads.js';
import type { RootTree, TreeCall } from './root-answers.js';
import type { SubjectOutcomes } from './stored-reduce.js';
import type { RunOutputMap } from './ts-output-map.js';
import type { TsconfigAskedPath } from './tsconfig-parse.js';
import type { WorkspaceAnswer } from './workspace-packages.js';

/** What one subject's computation counted; the caller counts it (a worker may not, and a subject module imports no counter state). */
export type SubjectCounts = Readonly<Partial<Record<WorkCounter, number>>>;

/**
 * What a subject is given. `_Kind` names the recorded calls the handle that extends this makes.
 */
interface SubjectHandle<_Kind extends string> {
  /** The demanded config, root-relative. */
  readonly subject: string;
  /** A capability, not a call: its identity is the cache namespace. */
  readonly ts: TsFacade;
  /** Mark the subject root-dependent. Sticky. */
  dependsOnRoot(reason: RootDependence): void;
}

/**
 * The tsconfig subject's recorded calls: the tree's, plus the row-set id text of a config text (or
 * its absence code), the job's four document limits as text (`HeldTexts` gates on them) and the
 * vendored TypeScript's version (a dev checkout that changes the vendored copy recomputes).
 */
export type TsconfigCall = TreeCall | 'text' | 'limits' | 'tsVersion';

/** TypeScript's config-parse host over recorded calls. Questions are synthetic paths. */
export interface TsconfigSubjectHost extends ts.ParseConfigHost {
  realpath(path: string): string;
}

/** The tsconfig subject's handle. */
export interface TsconfigHandle extends SubjectHandle<TsconfigCall> {
  /** `ParseConfigHost` over recorded calls. */
  readonly host: TsconfigSubjectHost;
  /** A held config text, recorded: replaces the direct read of the job. @param path - Root-relative @returns The text, or undefined when absent or past a limit */
  configText(path: string): string | undefined;
  /** Whether a path is git content, recorded (a listed file, or a directory holding one): replaces `literalsOutsideGit`'s direct read. @param path - Root-relative @returns Whether it is listed */
  listed(path: string): boolean;
  /** A path's listed spelling (through a link, the member's; under a folding case rule, the listed case), recorded. @param path - Root-relative @returns The spelling, or undefined when it is not git content */
  contentPath(path: string): string | undefined;
  /**
   * Every path the host was asked about that lies outside the root, in first-asked order, root-relative
   * (`..`-prefixed, or rooted for another root), with the call and the phase (`chain` while the config and its
   * bases resolve, `inputs` while its files are walked). In-root asks are not kept: nothing reads them.
   */
  askedOutside(): readonly TsconfigAskedPath[];
}

/**
 * TypeScript's resolution host over recorded calls, with the members TypeScript reads beyond
 * `ModuleResolutionHost`.
 */
export interface ResolveSubjectHost extends ts.ModuleResolutionHost {
  readonly useCaseSensitiveFileNames: boolean;
  directoryExists(directoryName: string): boolean;
  realpath(path: string): string;
  /**
   * Throws `ResolveHostUnasked` naming itself: TypeScript calls it only from
   * `getAutomaticTypeDirectiveNames`, which the resolve step never calls.
   */
  getDirectories(path: string): string[];
  /** `SYNTHETIC_ROOT`. */
  getCurrentDirectory(): string;
}

/**
 * One reached file's facts as the walk reads them: today's `FileFacts`, moved here. A file with no
 * facts is absent from the map, and its absence code is recorded.
 */
export interface ReachedFacts {
  readonly variant: TsVariant;
  readonly file: TsFileRow;
  /** Its `ts_imports` rows, in ordinal order. */
  readonly imports: readonly TsImportsRow[];
}

/** A reached file on the credentials list: it is there and part of the program, and what it imports is not known. */
export type ReachedWithheld = 'withheld';

/** A document with the exact text it is stored under; every digest reads `text`, never a re-encoding of `document`. */
export interface StoredDocument<Doc> {
  readonly document: Doc;
  readonly text: string;
}

/** What the tsconfig step hands the resolve step, through the data stage, per root. */
export interface TsconfigStepAnswer {
  /** Served: the stored text verbatim; computed: the text it will be written as. */
  readonly documents: ReadonlyMap<string, StoredDocument<TsconfigDocument>>;
  /** Combined over this root's emitting documents. */
  readonly outputs: RunOutputMap;
  readonly outcomes: SubjectOutcomes;
}

/** The workspace step's rows, as the resolve step reads them (its answer when it did not refuse). */
export type WorkspaceRows = Extract<WorkspaceAnswer, { readonly outcome: 'rows' }>;

/** One root's resolve inputs, TypeScript-free. */
export interface ResolveRun {
  /** The root's id: the `root` of every pair the subjects declare. */
  readonly root: string;
  readonly tree: RootTree;
  readonly tsconfig: TsconfigStepAnswer;
  readonly closure: readonly TsconfigClosureRow[];
  readonly workspace: WorkspaceRows | undefined;
  readonly declaredReads: DeclaredReads;
  readonly tsRoutes: readonly TsRouteRow[];
  /** The vendored TypeScript's version, recorded by every subject. */
  readonly typescriptVersion: string;
}

/**
 * The resolve subject's recorded calls. `fileExists` and `directoryExists` are answered by
 * `resolveTreeAnswers`; there is no `entries`, as resolution never lists a directory.
 */
export type ResolveCall = Exclude<TreeCall, 'entries'>
  /** Row-set id text (`facts`: plus route state), or the absence code. */
  | 'packageText' | 'facts'
  /** Every emitter of an output path; whether a path lies in an output place. */
  | 'output' | 'underOutput'
  /** A workspace member's name; a link's visibility. */
  | 'member' | 'linkVisible'
  /** A digest of the subject's `TsconfigDocument`; tsc takes the source from a reference's output. */
  | 'config' | 'referencedSource'
  /** Whether a specifier is a Node built-in per the running Node; the vendored TypeScript's version. */
  | 'builtin' | 'tsVersion';

/** The resolve subject's handle. */
export interface ResolveHandle extends SubjectHandle<ResolveCall> {
  readonly config: TsconfigDocument;
  /** `ts.ModuleResolutionHost` over recorded calls. */
  readonly host: ResolveSubjectHost;
  /** One breadth-first frontier's facts, decoded rows shared behind the handle, each file recorded. @param paths - Root-relative @returns Each reached path's facts, or that its text is withheld; a path with none is absent */
  facts(paths: readonly string[]): Promise<ReadonlyMap<string, ReachedFacts | ReachedWithheld>>;
  /** @param path - A path TypeScript asked @returns Every config source that emits it, recorded */
  outputSources(path: string): readonly string[];
  /** @param path - A path @returns Whether it lies in an output place, recorded */
  isUnderOutput(path: string): boolean;
  /** @param name - A package name @returns The workspace member's root-relative directory, recorded */
  memberNamed(name: string): string | undefined;
  /** @param from - A directory @param name - A package name @returns Whether the link is visible from there, recorded */
  linkVisible(from: string, name: string): boolean;
  /** @param kind - The reference's kind @param specifier - Its specifier @returns Whether it imports a module the running Node says is a built-in; asked (recorded) only for a kind that imports by name */
  isBuiltin(kind: TsImportsRow['kind'], specifier: string): boolean;
  /** @param path - A path @returns Whether tsc takes it as a referenced project's source, recorded */
  isReferencedSource(path: string): boolean;
  /** @param path - A SYNTHETIC path as TypeScript spelled it @returns Its root-relative listed spelling when it is git content; null for an output key, an absent path or one outside the root. Recorded */
  contentPath(path: string): string | null;
  /** @returns The `package.json` paths (root-relative) TypeScript read that have no rows, in the order it asked; each refuses the subject */
  missedPackages(): readonly string[];
}

/** The outcome a resolve subject computes, with what it counted. */
export interface ResolveSubjectResult {
  readonly outcome: ResolveOutcome;
  readonly counts: SubjectCounts;
}
