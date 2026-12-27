/**
 * What the embedding request makes of an answer: which it asks again and after how long, which vectors
 * it takes, and what a failure says. The answers are given to it and the waits recorded: no server and
 * no clock. The request on the wire, and an answer lost on it, are
 * `integration/openai-embedding-request.integration.test.ts`.
 */

import { randomInt } from 'node:crypto';
import { inspect } from 'node:util';

import { fetch, NetError, type NetResponse } from '@vibe-agent-toolkit/utils/net';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { type OpenAIEmbeddingConfig, OpenAIEmbeddingProvider } from '../../src/embedding-providers/openai-embedding-provider.js';
import { clearOpenAIEnvironment, embedFailure, encoded, recordedWaits } from '../helpers/openai-answers.js';

vi.mock('@vibe-agent-toolkit/utils/net', async (original) => ({ ...(await original<Record<string, unknown>>()), fetch: vi.fn() }));
vi.mock('node:crypto', async (original) => {
  const crypto = await original<{ randomInt: (max: number) => number }>();
  return { ...crypto, randomInt: vi.fn(crypto.randomInt) };
});
vi.mock('node:timers/promises', async () => (await import('../helpers/openai-answers.js')).recordingTimers());

const KEY = 'sk-a/secret+key';
const FAILED = 'EMBEDDING_REQUEST_FAILED';
const asked = vi.mocked(fetch);

type Answer = NetResponse | NetError;
const answered = (status: number, headers: Record<string, string> = {}, body = ''): NetResponse => ({ status, headers, body: Buffer.from(body), forwarded: false }) as unknown as NetResponse;
const vectors = (...embeddings: unknown[]): NetResponse => answered(200, {}, JSON.stringify({ data: embeddings.map((embedding, index) => ({ index, embedding })) }));
const good = vectors(encoded(1, 0.5));
const failedRequest = (code: ConstructorParameters<typeof NetError>[0], status: number | null = null): NetError => new NetError(code, 'the connection was lost', { contentSent: null, status });

/** Give each answer once, and the last one from then on. */
function serve(...answers: Answer[]): void {
  let at = 0;
  asked.mockImplementation(async () => {
    const next = answers[Math.min(at, answers.length - 1)];
    at += 1;
    if (next instanceof Error) throw next;
    return await Promise.resolve(next as NetResponse);
  });
}

const provider = (config: Partial<OpenAIEmbeddingConfig> = {}): OpenAIEmbeddingProvider => new OpenAIEmbeddingProvider({ apiKey: KEY, ...config });
const failure = async (config: Partial<OpenAIEmbeddingConfig> = {}): ReturnType<typeof embedFailure> => await embedFailure(provider(config));

beforeEach(() => {
  recordedWaits.length = 0;
  clearOpenAIEnvironment();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it('the key is not in a provider that is printed', () => {
  expect(`${inspect(provider(), { depth: null, showHidden: true })}${JSON.stringify(provider())}`).not.toContain(KEY);
});

describe('what is not sent at all', () => {
  it.each([
    ['a key that no header can hold', { apiKey: 'sk-one\nsk-two' }, {}, 'sk-two'],
    ['a key of characters past Latin-1', { apiKey: 'sk-\u4E2D' }, {}, '\u4E2D'],
    ['an empty key', { apiKey: ' ' }, {}, undefined],
    ['a base URL with a login', {}, { OPENAI_BASE_URL: 'https://someone:hidden@example.test/v1' }, 'hidden'],
    ['a base URL with only a password', {}, { OPENAI_BASE_URL: 'https://:hidden@example.test/v1' }, 'hidden'],
    ['a base that is no URL', {}, { OPENAI_BASE_URL: 'hidden.example.test' }, 'hidden'],
    ['a base of another protocol', {}, { OPENAI_BASE_URL: 'ftp://hidden.example.test' }, 'hidden'],
    ['an organization that no header can hold', {}, { OPENAI_ORG_ID: 'org\nhidden' }, 'hidden'],
  ])('%s', async (_label, config, environment, hidden) => {
    for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
    const error = await failure(config);
    expect(error.code).toBe(FAILED);
    if (hidden !== undefined) expect(inspect(error)).not.toContain(hidden);
    expect(asked).not.toHaveBeenCalled();
  });

  it('a missing key, when the environment has none either', async () => {
    expect(await failure({ apiKey: undefined })).toMatchObject({ code: FAILED });
    expect(asked).not.toHaveBeenCalled();
  });

  it('an empty key, whatever the environment has', async () => {
    vi.stubEnv('OPENAI_API_KEY', KEY);
    expect(await failure({ apiKey: '' })).toMatchObject({ code: FAILED });
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('asking again', () => {
  it.each([
    ['408', answered(408)],
    ['409', answered(409)],
    ['429', answered(429)],
    ['503', answered(503)],
    ['a refusal that says to ask again', answered(400, { 'x-should-retry': 'true' })],
    ['a lost connection', failedRequest('NET_FAILED')],
    ['an answer too late', failedRequest('NET_TIMEOUT')],
    ['a 500 cut off', failedRequest('NET_FAILED', 500)],
  ])('happens after %s', async (_label, first) => {
    serve(first, good);
    expect(await provider().embed('hello')).toEqual([1, 0.5]);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(recordedWaits).toHaveLength(1);
  });

  it.each([
    ['400', answered(400)],
    ['401', answered(401)],
    ['404', answered(404)],
    ['a 401 cut off', failedRequest('NET_FAILED', 401)],
    ['a failure that says not to', answered(500, { 'x-should-retry': 'false' })],
  ])('does not happen after %s', async (_label, first) => {
    serve(first, good);
    expect(await failure()).toMatchObject({ code: FAILED });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('happens twice at most, after half a second and then a second, each up to a quarter shorter', async () => {
    serve(answered(500));
    expect((await failure()).message).toContain('500');
    expect(asked).toHaveBeenCalledTimes(3);
    expect(recordedWaits).toHaveLength(2);
    // `randomInt` gives less than its bound: 0 to 125, and 0 to 250.
    expect(vi.mocked(randomInt).mock.calls).toEqual([[126], [251]]);
  });

  it.each([
    ['nothing', 0, 0, [500, 1000]],
    ['the most it may', 125, 250, [375, 750]],
  ])('waits less by what chance gives: %s', async (_label, first, second, waits) => {
    (vi.mocked(randomInt) as unknown as Mock<(max: number) => number>).mockReturnValueOnce(first).mockReturnValueOnce(second);
    serve(answered(500));
    await failure();
    expect(recordedWaits).toEqual(waits);
  });

  it.each([
    ['milliseconds', { 'retry-after-ms': '1500', 'retry-after': '9' }, 1500, 1500],
    ['seconds', { 'retry-after': '3' }, 3000, 3000],
    ['a date', { 'retry-after': new Date(Date.now() + 30_000).toUTCString() }, 1, 30_000],
    ['nothing usable', { 'retry-after': 'soon' }, 375, 500],
  ])('waits as long as the server asks in %s', async (_label, headers, least, most) => {
    serve(answered(429, headers), good);
    await provider().embed('hello');
    expect(recordedWaits).toHaveLength(1);
    expect(recordedWaits[0]).toBeGreaterThanOrEqual(least);
    expect(recordedWaits[0]).toBeLessThanOrEqual(most);
  });

  it('does not wait more than a minute, and says how long was asked', async () => {
    serve(answered(429, { 'retry-after': '61' }), good);
    expect((await failure()).message).toMatch(/429.*61 s/u);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(recordedWaits).toEqual([]);
  });
});

describe('what a failure says', () => {
  it("is the status, the service's own code and the request's id, and none of its text", async () => {
    serve(answered(401, { 'x-request-id': 'req_1' }, JSON.stringify({ error: { code: 'invalid_api_key', message: `Incorrect key: ${KEY}` } })));
    const error = await failure();
    expect(error).toMatchObject({ code: FAILED, message: 'The embedding request failed: status 401, code invalid_api_key, request req_1' });
    expect(inspect(error)).not.toContain('Incorrect key');
  });

  it('is never the key, wherever the server puts it', async () => {
    const word = 'secretkey';
    serve(answered(400, { 'x-request-id': word }, JSON.stringify({ error: { code: word } })));
    const error = await failure({ apiKey: word });
    expect(error.code).toBe(FAILED);
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain(word);
  });

  it('leaves out a code or an id that is text', async () => {
    serve(answered(400, { 'x-request-id': 'two words' }, JSON.stringify({ error: { code: 'some text' } })));
    expect((await failure()).message).toBe('The embedding request failed: status 400');
  });
});

it.each([1, 2, 3])('takes a vector of %i numbers whose base64 has no padding', async (count) => {
  const numbers = Array.from({ length: count }, (_, at) => at + 0.5);
  serve(vectors(encoded(...numbers).replaceAll('=', '')));
  expect(await provider().embed('hello')).toEqual(numbers);
});

describe('an answer that is not the vectors asked for', () => {
  it.each([
    ['is plain numbers', vectors([1, 0.5])],
    ['is not base64', vectors(`!${encoded(1)}`)],
    ['is padded too much', vectors(`${encoded(1)}=`)],
    ['ends inside a number', vectors(Buffer.alloc(6).toString('base64'))],
    ['holds an empty vector', vectors('')],
    ['is not JSON', answered(200, {}, '<html>')],
    ['holds no list', answered(200, {}, '{}')],
    ['holds none', vectors()],
    ['holds one too many', vectors(encoded(1), encoded(1))],
  ] satisfies [string, Answer][])('is refused when it %s', async (_label, wrong) => {
    serve(wrong);
    expect(await failure()).toMatchObject({ code: FAILED });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('is refused when its vectors differ in length', async () => {
    serve(vectors(encoded(1), encoded(1, 2)));
    await expect(provider().embedBatch(['a', 'b'])).rejects.toMatchObject({ code: FAILED });
  });
});
