/**
 * The two module seams the stored-reduce differential's files install with `vi.mock`, and the state
 * they share with the corpus helper.
 *
 * - {@link reduceSeam} wraps `serveReduce`. Before the real call it can (a) list, for each subject,
 *   which call kinds changed their answer between the subject's newest stored calls and the tree
 *   now (the own-kind observation), and (b) replace one kind's answers by the recorded ones, so
 *   that kind can no longer report a change (kind blanking). It reads the store the way the real
 *   call does and writes nothing.
 * - {@link linksSeam} wraps `workspaceLinks`, the one place a run's `RootFacts.links` come from, so
 *   an in-process mutation of the links is applied once, to every run that is made while it is set.
 *
 * Neither seam changes what a run does when its state is unset, which is how a class's prime and its
 * store-off arm see the same code the production run does.
 *
 * This module names no run-time export of `stored-reduce.ts` (the mocked module) so the factory
 * that imports it cannot wait on itself.
 */

import { decodeCalls, type CallAnswer, type CallAnswers, type RecordedCall } from '@vibe-agent-toolkit/utils/recorded-calls';

import { reduceSubjectText, type ReduceCandidate } from '../../src/projection/store.js';
import type { ReduceAnswers, serveReduce } from '../../src/projection/stored-reduce.js';
import type { WorkspaceLinkTable } from '../../src/projection/workspace-links.js';
import type { WorkspaceAnswer } from '../../src/projection/workspace-packages.js';

/** What the seams do now; the corpus helper sets and clears it around a run. */
export interface SeamState {
  /** Record each subject's moved call kinds into {@link SeamState.moved}. */
  observe: boolean;
  /** Replace these kinds' answers of this reduce by the recorded ones. */
  blank: { readonly reduce: string; readonly kinds: readonly string[] } | undefined;
  /** Applied to every link table the run builds. */
  links: ((table: WorkspaceLinkTable) => WorkspaceLinkTable) | undefined;
  /** Applied to the workspace step's answer, which is where the resolve step's members come from. */
  workspace: ((answer: WorkspaceAnswer) => WorkspaceAnswer) | undefined;
  /** Answers `vendoredTypeScriptVersion()` for every caller while set. */
  version: (() => string) | undefined;
  /** Answers the resolve step's `builtin` call (`isBuiltinSpecifier`) while set. */
  builtin: ((specifier: string) => boolean | undefined) | undefined;
  /** `<reduce>:<subject>` to the kinds whose answer moved, as observed. */
  readonly moved: Map<string, readonly string[]>;
}

/** The one state: a test file is one module graph, so one set of seams. */
export const seamState: SeamState = { observe: false, blank: undefined, links: undefined, workspace: undefined, version: undefined, builtin: undefined, moved: new Map() };

/** `serveReduce` as the real module exports it. */
type ServeReduce = typeof serveReduce;

/** @returns The recorded answers of one kind, by question, over a subject's candidates (oldest first, so the newest wins) */
function recordedOf(candidates: readonly ReduceCandidate[], kinds: readonly string[], kind: string): Map<string, CallAnswer> {
  const recorded = new Map<string, CallAnswer>();
  for (const candidate of [...candidates].reverse()) {
    for (const call of decodeCalls(candidate.calls, kinds).calls) {
      if (call.kind === kind) recorded.set(call.question, call.answer);
    }
  }
  return recorded;
}

/** @returns The answers with each blanked kind answered from the recorded answers when they hold the question */
function blanked<Kind extends string>(answers: ReduceAnswers<Kind>, recordedBy: ReadonlyMap<string, ReadonlyMap<string, CallAnswer>>): ReduceAnswers<Kind> {
  const replaced = { ...answers.answers } as Record<string, (question: string) => CallAnswer>;
  for (const [kind, recorded] of recordedBy) {
    const actual = replaced[kind];
    if (actual === undefined) throw new Error(`no answers of kind ${kind}`);
    replaced[kind] = (question) => (recorded.has(question) ? (recorded.get(question) ?? null) : actual(question));
  }
  return { answers: replaced as CallAnswers<Kind>, prepare: (calls) => answers.prepare(calls) };
}

/**
 * Run `work` over `items` one at a time, in order: the seams are process-wide state, so no two runs overlap.
 *
 * @returns Each item's result, in order
 */
export async function sequence<Item, Result>(items: readonly Item[], work: (item: Item) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = [];
  await items.reduce(async (previous, item) => {
    await previous;
    results.push(await work(item));
  }, Promise.resolve());
  return results;
}

/** @returns The kinds of the calls whose answer is not the recorded one, in call order, each once */
function movedKinds<Kind extends string>(calls: readonly RecordedCall<Kind>[], answers: CallAnswers<Kind>): string[] {
  const moved = new Set<string>();
  for (const call of calls) if (answers[call.kind](call.question) !== call.answer) moved.add(call.kind);
  return [...moved];
}

/**
 * `serveReduce` with the seams in front of it.
 *
 * @param serve - The real `serveReduce`
 * @returns The wrapped one
 */
export function reduceServing(serve: ServeReduce): ServeReduce {
  return async (input) => {
    const { reads } = input;
    if (reads === undefined || (!seamState.observe && seamState.blank?.reduce !== input.reduce) || input.subjects.length === 0) return serve(input);
    const found = await reads.reduces(input.subjects, 8);
    const byName = new Map<string, ReduceAnswers<string>>();
    await sequence(input.subjects, async (id) => {
      const candidates = found.get(reduceSubjectText(id)) ?? [];
      const own = typeof input.answers === 'function' ? input.answers(id.subject) : input.answers;
      const [newest] = candidates;
      if (seamState.observe && newest !== undefined) {
        const calls = decodeCalls(newest.calls, input.kinds).calls;
        await own.prepare(calls);
        seamState.moved.set(`${input.reduce}:${id.subject}`, movedKinds(calls, own.answers));
      }
      const { blank } = seamState;
      byName.set(id.subject, blank?.reduce === input.reduce ? blanked(own, new Map(blank.kinds.map((kind) => [kind, recordedOf(candidates, input.kinds, kind)] as const))) : own);
    });
    const answersOf = (subject: string): ReduceAnswers<string> => byName.get(subject) ?? (typeof input.answers === 'function' ? input.answers(subject) : input.answers);
    return serve({ ...input, answers: answersOf } as typeof input);
  };
}

/**
 * `workspaceLinks` with the link mutation after it.
 *
 * @param build - The real `workspaceLinks`
 * @returns The wrapped one
 */
export function linksMutating<Args extends unknown[]>(build: (...args: Args) => WorkspaceLinkTable): (...args: Args) => WorkspaceLinkTable {
  return (...args) => {
    const table = build(...args);
    return seamState.links === undefined ? table : seamState.links(table);
  };
}

/**
 * `resolveWorkspace` with the member mutation after it.
 *
 * @param resolve - The real `resolveWorkspace`
 * @returns The wrapped one
 */
export function workspaceMutating<Args extends unknown[]>(resolve: (...args: Args) => Promise<WorkspaceAnswer>): (...args: Args) => Promise<WorkspaceAnswer> {
  return async (...args) => {
    const answer = await resolve(...args);
    return seamState.workspace === undefined ? answer : seamState.workspace(answer);
  };
}

/**
 * `vendoredTypeScriptVersion` with the version mutation in front of it.
 *
 * @param version - The real `vendoredTypeScriptVersion`
 * @returns The wrapped one
 */
export function versionMutating(version: () => string): () => string {
  return () => seamState.version?.() ?? version();
}

/**
 * `isBuiltinSpecifier` with the built-in mutation in front of it.
 *
 * @param isBuiltin - The real `isBuiltinSpecifier`
 * @returns The wrapped one
 */
export function builtinMutating(isBuiltin: (specifier: string) => boolean): (specifier: string) => boolean {
  return (specifier) => seamState.builtin?.(specifier) ?? isBuiltin(specifier);
}
