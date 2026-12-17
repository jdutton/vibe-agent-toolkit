/**
 * @vibe-agent-toolkit/utils/recorded-calls
 *
 * **What one computation asked, and what it was told.** A subject's computation asks its
 * environment questions (does this path exist, what are these bytes, what is the case rule) through
 * a recorder. The recorded questions and answers are the computation's whole input, so a later run
 * can replay them against the current environment and serve the stored result when every answer
 * still holds, and recompute when one moved.
 *
 * Pure: this entry reaches no `node:fs` and no `node:os`. `node:crypto` is reached for the digest
 * and does no I/O. Content identity for a file outside git content (`contentAnswer`) reads the disk
 * and is on `./fs`.
 *
 * Question spelling belongs to the caller, relative to the subject's root; adopter code may pass
 * absolute questions and the recorder does not interpret them.
 *
 * @example
 * ```ts
 * import { contentAnswer } from '@vibe-agent-toolkit/utils/fs';
 * import {
 *   callsDigest, createCallRecorder, encodeCalls, firstChangedCall, type CallAnswers,
 * } from '@vibe-agent-toolkit/utils/recorded-calls';
 *
 * type Kind = 'file';
 * const answers: CallAnswers<Kind> = { file: (path) => contentAnswer(path) };
 *
 * // Compute: every question goes through the recorder.
 * const recorder = createCallRecorder(answers);
 * const text = recorder.ask('file', '/repo/.env.local');
 * const stored = { result: text === null ? 'absent' : 'present', encoded: encodeCalls(recorder.calls()) };
 *
 * // Later: keep the stored result when no recorded answer moved.
 * const recorded = recorder.calls();
 * const moved = firstChangedCall(recorded, answers);
 * const key = callsDigest(stored.encoded); // a store key for this input state
 * ```
 */

import { createHash } from 'node:crypto';

import { compareCodeUnits } from './compare-code-units.js';

/** An answer: a string (a digest or a name), a boolean, or null for absent. */
export type CallAnswer = string | boolean | null;

export interface RecordedCall<Kind extends string = string> {
  readonly kind: Kind;
  readonly question: string;
  readonly answer: CallAnswer;
}

/** The same functions serve a computation and replay it. Question spelling is the caller's, relative. */
export type CallAnswers<Kind extends string> = { readonly [K in Kind]: (question: string) => CallAnswer };

export interface RecordedCalls<Kind extends string> {
  /** Canonical: kind, then question, by `compareCodeUnits`. */
  readonly calls: readonly RecordedCall<Kind>[];
  /** Whether something outside the root was asked, whatever the spelling or count. */
  readonly outside: boolean;
}

export interface CallRecorder<Kind extends string> {
  /** Ask, record, return. The same question answered two ways throws (a nondeterministic input). */
  ask(kind: Kind, question: string): CallAnswer;
  /** Record that something outside the root was asked: one class, whatever the spelling or count. */
  outside(): void;
  calls(): RecordedCalls<Kind>;
}

function answerFunctionFor<Kind extends string>(answers: CallAnswers<Kind>, kind: Kind): (question: string) => CallAnswer {
  const answer: unknown = Object.hasOwn(answers, kind) ? answers[kind] : undefined;
  if (typeof answer !== 'function') {
    throw new TypeError(`no answer function for recorded call kind ${JSON.stringify(kind)}`);
  }
  return answer as (question: string) => CallAnswer;
}

/**
 * A recorder over the functions that answer each kind.
 *
 * @param answers - One answer function per kind
 * @returns A recorder; ask through it, then read `calls()`
 */
export function createCallRecorder<Kind extends string>(answers: CallAnswers<Kind>): CallRecorder<Kind> {
  const byKind = new Map<Kind, Map<string, CallAnswer>>();
  let outside = false;
  return {
    ask(kind, question) {
      const answer = answerFunctionFor(answers, kind)(question);
      let questions = byKind.get(kind);
      if (questions === undefined) {
        questions = new Map();
        byKind.set(kind, questions);
      }
      if (questions.has(question) && questions.get(question) !== answer) {
        throw new Error(
          `recorded call ${JSON.stringify(kind)} ${JSON.stringify(question)} was answered two ways`
          + ` (${JSON.stringify(questions.get(question))} then ${JSON.stringify(answer)}): a nondeterministic input`,
        );
      }
      questions.set(question, answer);
      return answer;
    },
    outside() {
      outside = true;
    },
    calls() {
      const calls: RecordedCall<Kind>[] = [];
      for (const [kind, questions] of byKind) {
        for (const [question, answer] of questions) calls.push({ kind, question, answer });
      }
      return { calls: canonical(calls), outside };
    },
  };
}

function canonical<Kind extends string>(calls: readonly RecordedCall<Kind>[]): RecordedCall<Kind>[] {
  return calls.toSorted((left, right) => compareCodeUnits(left.kind, right.kind) || compareCodeUnits(left.question, right.question));
}

/** A question's directory prefix (through its last `/`) and the rest. */
function splitQuestion(question: string): [string, string] {
  const cut = question.lastIndexOf('/') + 1;
  return [question.slice(0, cut), question.slice(cut)];
}

type EncodedEntry = [prefix: number, rest: string, answer: CallAnswer];

interface EncodedCalls {
  outside: boolean;
  prefixes: string[];
  kinds: [kind: string, entries: EncodedEntry[]][];
}

/**
 * The canonical text of a set of calls: a JSON text holding a sorted dictionary of directory
 * prefixes, then per kind the questions as (prefix index, rest) with their answers. Equal calls
 * give equal text whatever order they were asked in; `outside` is part of it.
 *
 * @param calls - The recorded calls
 * @returns The encoded text
 */
export function encodeCalls<Kind extends string>(calls: RecordedCalls<Kind>): string {
  const sorted = canonical(calls.calls);
  const prefixes = [...new Set(sorted.map((call) => splitQuestion(call.question)[0]))].toSorted(compareCodeUnits);
  const index = new Map(prefixes.map((prefix, at) => [prefix, at]));
  const kinds: EncodedCalls['kinds'] = [];
  for (const call of sorted) {
    if (kinds.at(-1)?.[0] !== call.kind) kinds.push([call.kind, []]);
    const [prefix, rest] = splitQuestion(call.question);
    kinds.at(-1)?.[1].push([index.get(prefix) ?? -1, rest, call.answer]);
  }
  const encoded: EncodedCalls = { outside: calls.outside, prefixes, kinds };
  return JSON.stringify(encoded);
}

function isAnswer(value: unknown): value is CallAnswer {
  return value === null || typeof value === 'string' || typeof value === 'boolean';
}

function refuse(why: string): never {
  throw new Error(`recorded calls refused: ${why}`);
}

function objectWithKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse('not an object');
  const record = value as Record<string, unknown>;
  const own = Object.keys(record);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) {
    refuse(`keys are ${JSON.stringify(own)}, not ${JSON.stringify(keys)}`);
  }
  return record;
}

function decodeEntries(entries: unknown, prefixes: readonly string[], used: Set<number>, kind: string): RecordedCall[] {
  if (!Array.isArray(entries) || entries.length === 0) refuse(`kind ${JSON.stringify(kind)} has no entries`);
  const calls: RecordedCall[] = [];
  for (const entry of entries as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 3) refuse('an entry is not [prefix, rest, answer]');
    const [prefix, rest, answer] = entry as unknown[];
    if (typeof prefix !== 'number' || !Number.isInteger(prefix) || prefix < 0 || prefix >= prefixes.length) {
      refuse('an entry names a prefix outside the dictionary');
    }
    if (typeof rest !== 'string' || !isAnswer(answer)) refuse('an entry has a malformed question or answer');
    used.add(prefix);
    calls.push({ kind, question: (prefixes[prefix] ?? '') + rest, answer });
  }
  return calls;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return refuse('not JSON');
    throw error;
  }
}

/** The envelope of an encoded text: validated, its entries not yet read. */
function readEnvelope(parsed: unknown): { outside: boolean; dictionary: string[]; groups: unknown[] } {
  const { outside, prefixes, kinds } = objectWithKeys(parsed, ['outside', 'prefixes', 'kinds']);
  if (typeof outside !== 'boolean') refuse('outside is not a boolean');
  if (!Array.isArray(prefixes) || !prefixes.every((prefix) => typeof prefix === 'string')) refuse('prefixes are not strings');
  const dictionary = prefixes as string[];
  if (!dictionary.every((prefix, at) => at === 0 || compareCodeUnits(dictionary[at - 1] ?? '', prefix) < 0)) {
    refuse('prefixes are not sorted and distinct');
  }
  if (!Array.isArray(kinds)) refuse('kinds is not a list');
  return { outside: outside as boolean, dictionary, groups: kinds as unknown[] };
}

/**
 * Read the text {@link encodeCalls} wrote. Strict: an unknown kind, an unknown or missing key, a
 * malformed or non-canonical entry, or text that is not JSON throws.
 *
 * @param text - The encoded text
 * @param kinds - The kinds this reader knows
 * @returns The calls
 */
export function decodeCalls<Kind extends string>(text: string, kinds: readonly Kind[]): RecordedCalls<Kind> {
  const { outside, dictionary, groups } = readEnvelope(parseJson(text));
  const used = new Set<number>();
  const calls: RecordedCall<Kind>[] = [];
  for (const group of groups) {
    if (!Array.isArray(group) || group.length !== 2 || typeof group[0] !== 'string') refuse('a kind group is not [kind, entries]');
    const kind = group[0] as string;
    if (!(kinds as readonly string[]).includes(kind)) refuse(`unknown kind ${JSON.stringify(kind)}`);
    for (const call of decodeEntries(group[1], dictionary, used, kind)) calls.push(call as RecordedCall<Kind>);
  }
  if (used.size !== dictionary.length) refuse('a prefix in the dictionary is unused');
  const decoded: RecordedCalls<Kind> = { calls, outside };
  if (encodeCalls(decoded) !== text) refuse('not in canonical form');
  return decoded;
}

/**
 * The digest of an encoded set of calls: sha256, base64url, the first 128 bits.
 *
 * @param encoded - The text from {@link encodeCalls}
 * @returns A 22-character key
 */
export function callsDigest(encoded: string): string {
  return createHash('sha256').update(encoded).digest().subarray(0, 16).toString('base64url');
}

/**
 * Replay recorded calls against the current environment.
 *
 * @param calls - The recorded calls
 * @param answers - The current answer functions
 * @returns The first call, in canonical order, whose answer is no longer the recorded one (strict
 * equality: null, false and the empty string are three different answers), or undefined
 */
export function firstChangedCall<Kind extends string>(
  calls: RecordedCalls<Kind>,
  answers: CallAnswers<Kind>,
): RecordedCall<Kind> | undefined {
  return calls.calls.find((call) => answerFunctionFor(answers, call.kind)(call.question) !== call.answer);
}
