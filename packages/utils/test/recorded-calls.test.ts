/**
 * The call recorder: what one computation asked and what it was told.
 *
 * Planted reds, each seeded once, seen to fail, then reverted. For each: the assertion that goes
 * red, and why a correct build stays green on it.
 *
 * - Count the `outside()` calls (encode a counter, or push one entry per call): the `toBe` on two
 *   digests, one from one call and one from fifty. A correct build records a flag, so the count
 *   cannot reach the text.
 * - Drop the canonical sort in `encodeCalls`: the `toBe` on the encodings of one set asked in two
 *   orders. A correct build sorts by kind then question, so asking order is not in the text.
 * - Compare answers with `==` in `firstChangedCall`: the `toEqual` on the changed call for a
 *   recorded `''` that is now `false`, and a recorded `false` that is now `0`-like `'0'`. A correct
 *   build compares strictly, so null, false and the empty string stay three answers.
 */

import { describe, expect, it } from 'vitest';

import {
  type CallAnswer,
  type CallAnswers,
  callsDigest,
  createCallRecorder,
  decodeCalls,
  encodeCalls,
  firstChangedCall,
  type RecordedCalls,
} from '../src/recorded-calls.js';

type Kind = 'file' | 'dir' | 'caseRule';
const KINDS: readonly Kind[] = ['file', 'dir', 'caseRule'];

const constant = (answer: CallAnswer): ((question: string) => CallAnswer) => () => answer;
const answersOf = (overrides: Partial<CallAnswers<Kind>> = {}): CallAnswers<Kind> => ({
  file: constant('h'),
  dir: constant(true),
  caseRule: constant(false),
  ...overrides,
});

function askedIn(order: readonly [Kind, string][], outside = 0): RecordedCalls<Kind> {
  const recorder = createCallRecorder(answersOf());
  for (const [kind, question] of order) recorder.ask(kind, question);
  for (let n = 0; n < outside; n += 1) recorder.outside();
  return recorder.calls();
}

describe('createCallRecorder', () => {
  it('gives one digest for one outside() call or fifty', () => {
    const once = callsDigest(encodeCalls(askedIn([['file', 'a.ts']], 1)));
    const many = callsDigest(encodeCalls(askedIn([['file', 'a.ts']], 50)));
    expect(many).toBe(once);
    expect(once).not.toBe(callsDigest(encodeCalls(askedIn([['file', 'a.ts']], 0))));
  });

  it('encodes one set asked in two orders as one text', () => {
    const forward = askedIn([['file', 'z/b.ts'], ['dir', 'z'], ['file', 'a/c.ts']]);
    const backward = askedIn([['file', 'a/c.ts'], ['dir', 'z'], ['file', 'z/b.ts']]);
    expect(encodeCalls(backward)).toBe(encodeCalls(forward));
    expect(forward.calls.map((call) => `${call.kind}:${call.question}`)).toEqual(['dir:z', 'file:a/c.ts', 'file:z/b.ts']);
  });

  it('throws, naming kind and question, when one question is answered two ways', () => {
    let calls = 0;
    const recorder = createCallRecorder(answersOf({ dir: () => (calls += 1) === 1 }));
    recorder.ask('dir', 'src');
    expect(() => recorder.ask('dir', 'src')).toThrow(/"dir" "src".*two ways/u);
  });

  it('records a repeated, stable question once', () => {
    const recorder = createCallRecorder(answersOf());
    recorder.ask('file', 'a');
    recorder.ask('file', 'a');
    expect(recorder.calls().calls).toHaveLength(1);
  });

  it('throws for a kind it has no answer function for', () => {
    const recorder = createCallRecorder(answersOf());
    expect(() => recorder.ask('toString' as Kind, 'a')).toThrow(/no answer function/u);
  });
});

describe('firstChangedCall', () => {
  const recordedAs = (answer: CallAnswer): RecordedCalls<Kind> => ({
    calls: [{ kind: 'file', question: 'a', answer }],
    outside: false,
  });

  it.each<[string, CallAnswer, CallAnswer]>([
    ['a string moving to another string', 'h1', 'h2'],
    ['a boolean moving to the other', true, false],
    ['null (absent) moving to a boolean', null, false],
    ['the empty string moving to false', '', false],
    ['false moving to the empty string', false, ''],
    ['a digit string moving to a boolean', '0', false],
    ['a string moving to null', 'h', null],
  ])('returns the call whose answer moved: %s', (_name, recorded, now) => {
    const calls = recordedAs(recorded);
    expect(firstChangedCall(calls, answersOf({ file: constant(now) }))).toEqual(calls.calls[0]);
  });

  it('returns undefined when every answer holds', () => {
    expect(firstChangedCall(recordedAs(null), answersOf({ file: constant(null) }))).toBeUndefined();
  });

  it('returns the one call that moved among several, in canonical order', () => {
    const recorded = askedIn([['file', 'a'], ['file', 'b'], ['dir', 'd']]);
    const moved = firstChangedCall(recorded, answersOf({ file: (question) => (question === 'b' ? 'other' : 'h') }));
    expect(moved).toEqual({ kind: 'file', question: 'b', answer: 'h' });
  });
});

describe('encodeCalls and decodeCalls', () => {
  it('round-trips a quote, a newline, a non-BMP character and an empty question', () => {
    const questions = ['a"b/c.ts', 'dir/line\nbreak.ts', 'x/\u{1F600}.ts', '', '/', 'trailing/'];
    const calls: RecordedCalls<Kind> = {
      calls: questions.map((question, at) => ({
        kind: 'file' as const,
        question,
        answer: [null, true, false, '', 'h', 'a"b\n'][at] ?? null,
      })).toSorted((left, right) => (left.question < right.question ? -1 : 1)),
      outside: true,
    };
    const decoded = decodeCalls(encodeCalls(calls), KINDS);
    expect(decoded).toEqual(calls);
    expect(encodeCalls(decoded)).toBe(encodeCalls(calls));
  });

  it('refuses an unknown kind, malformed text, extra keys and non-canonical text', () => {
    const text = encodeCalls(askedIn([['file', 'a/b'], ['dir', 'a']]));
    expect(() => decodeCalls(text, ['file'])).toThrow(/unknown kind "dir"/u);
    expect(() => decodeCalls('{', KINDS)).toThrow(/not JSON/u);
    expect(() => decodeCalls('[]', KINDS)).toThrow(/not an object/u);
    expect(() => decodeCalls(text.replace('"outside"', '"extra":1,"outside"'), KINDS)).toThrow(/keys are/u);
    expect(() => decodeCalls(JSON.stringify({ ...JSON.parse(text) as object, prefixes: ['b/', 'a/'] }), KINDS)).toThrow(/refused/u);
    expect(() => decodeCalls(text.replace('true', '1'), KINDS)).toThrow(/malformed/u);
    expect(() => decodeCalls(`${text} `, KINDS)).toThrow(/canonical/u);
  });

  it('encodes 1,000 questions sharing 10 directories in under half the plain JSON', () => {
    const dirs = Array.from({ length: 10 }, (_, at) => `packages/some-long-package-name-${at}/src/deeply/nested`);
    const recorder = createCallRecorder(answersOf());
    for (let at = 0; at < 1000; at += 1) recorder.ask('file', `${dirs[at % 10] ?? ''}/file-${at}.ts`);
    const calls = recorder.calls();
    expect(encodeCalls(calls).length).toBeLessThan(JSON.stringify(calls.calls).length / 2);
  });
});

describe('callsDigest', () => {
  it('is 128 bits of base64url and moves with an answer', () => {
    const one = callsDigest(encodeCalls(askedIn([['file', 'a']])));
    expect(one).toMatch(/^[\w-]{22}$/u);
    const recorder = createCallRecorder(answersOf({ file: constant('other') }));
    recorder.ask('file', 'a');
    expect(callsDigest(encodeCalls(recorder.calls()))).not.toBe(one);
  });
});
