/**
 * The embedding request as a server sees it, and what each answer comes to. The servers are on
 * 127.0.0.1 and the waits between attempts are recorded, not waited: nothing here reaches OpenAI.
 */

import type { ServerResponse } from 'node:http';
import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type OpenAIEmbeddingConfig, OpenAIEmbeddingProvider } from '../../src/embedding-providers/openai-embedding-provider.js';
import { type Asked, type LocalServer, startServer, stubNoProxy } from '../helpers/local-server.js';
import type { MadeRequest } from '../helpers/recording-net.js';

const state = vi.hoisted(() => ({
  requests: [] as MadeRequest[],
  waits: [] as number[],
  /** The time allowed to the headers of the first request instead of the one asked for. */
  responseTimeoutMs: undefined as number | undefined,
  /** Answers without a request, for a URL no test server can be at. */
  refuse: undefined as Error | undefined,
}));

vi.mock('@vibe-agent-toolkit/utils/net', async (original) => {
  const { recordingNet } = await import('../helpers/recording-net.js');
  return recordingNet(await original(), state.requests, (url, request) => {
    if (state.refuse !== undefined) throw state.refuse;
    const limitMs = state.requests.length === 1 ? state.responseTimeoutMs : undefined;
    return { url, request: { ...request, responseTimeoutMs: limitMs ?? request.responseTimeoutMs } };
  });
});
vi.mock('node:timers/promises', () => {
  const setTimeout = async (ms: number): Promise<void> => {
    state.waits.push(ms);
  };
  return { setTimeout, default: { setTimeout } };
});

const KEY = 'sk-a/secret+key';
const FAILED = 'EMBEDDING_REQUEST_FAILED';
const servers: LocalServer[] = [];

/** 32-bit floats as the service sends them. */
const encoded = (...numbers: number[]): string => {
  const bytes = Buffer.alloc(numbers.length * 4);
  for (const [at, number] of numbers.entries()) bytes.writeFloatLE(number, at * 4);
  return bytes.toString('base64');
};
const answer = (response: ServerResponse, ...embeddings: unknown[]): void => {
  response.end(JSON.stringify({ data: embeddings.map((embedding, index) => ({ index, embedding })) }));
};
type Answer = (response: ServerResponse, asked: Asked) => void;
const good = (response: ServerResponse): void => answer(response, encoded(1, 0.5));

/** A server that gives each answer once, and the last one from then on. */
async function serve(...answers: Answer[]): Promise<LocalServer> {
  let at = 0;
  const server = await startServer((asked, response) => {
    answers[Math.min(at, answers.length - 1)]?.(response, asked);
    at += 1;
  });
  servers.push(server);
  vi.stubEnv('OPENAI_BASE_URL', `${server.origin}/v1`);
  return server;
}

const provider = (config: Partial<OpenAIEmbeddingConfig> = {}): OpenAIEmbeddingProvider => new OpenAIEmbeddingProvider({ apiKey: KEY, ...config });

/** The error of an embed that must fail. */
async function failure(config: Partial<OpenAIEmbeddingConfig> = {}): Promise<Error & { code?: string }> {
  return await provider(config)
    .embed('hello')
    .then(
      () => expect.fail('the embed did not fail'),
      (error: unknown) => error as Error,
    );
}

beforeEach(() => {
  state.requests.length = 0;
  state.waits = [];
  state.responseTimeoutMs = undefined;
  state.refuse = undefined;
  stubNoProxy();
  for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID']) vi.stubEnv(name, '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(async (server) => await server.close()));
});

describe('what is sent', () => {
  it('is one JSON request with the key, asking for 32-bit floats', async () => {
    const { asked } = await serve(good);
    expect(await provider().embed('hello')).toEqual([1, 0.5]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ method: 'POST', url: '/v1/embeddings', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' } });
    expect(asked[0]?.headers).not.toHaveProperty('openai-organization');
    expect(asked[0]?.headers).not.toHaveProperty('openai-project');
    expect(JSON.parse(asked[0]?.body ?? '')).toEqual({ model: 'text-embedding-3-small', input: 'hello', encoding_format: 'base64' });
    expect(state.requests[0]).toMatchObject({
      purpose: 'embeddings',
      request: { connectTimeoutMs: 10_000, responseTimeoutMs: 120_000, body: { maxBytes: 67_108_864, idleMs: 30_000, totalMs: 300_000 } },
    });
  });

  it('holds a batch as a list, and the size of a vector only when it was configured', async () => {
    const { asked } = await serve((response) => answer(response, encoded(1), encoded(2)));
    expect(await provider({ model: 'm', dimensions: 1 }).embedBatch(['a', 'b'])).toEqual([[1], [2]]);
    expect(JSON.parse(asked[0]?.body ?? '')).toEqual({ model: 'm', input: ['a', 'b'], encoding_format: 'base64', dimensions: 1 });
  });

  it('names the organization and the project of the environment, and leaves the space around a value out', async () => {
    const { asked, origin } = await serve(good);
    vi.stubEnv('OPENAI_BASE_URL', ` ${origin}/v1/ `);
    vi.stubEnv('OPENAI_ORG_ID', ' org-1 ');
    vi.stubEnv('OPENAI_PROJECT_ID', 'proj_1');
    await provider({ apiKey: `${KEY}\n` }).embed('hello');
    expect(asked[0]).toMatchObject({
      url: '/v1/embeddings',
      headers: { authorization: `Bearer ${KEY}`, 'openai-organization': 'org-1', 'openai-project': 'proj_1' },
    });
  });
});

describe('the key', () => {
  it.each([
    ['of the environment, when none is given', undefined, ' sk-environment ', 'sk-environment'],
    ['that is given, whatever the environment has', KEY, 'sk-environment', KEY],
    // A server of the operator's own takes whatever key it was given.
    ['with a space in it', 'not needed', '', 'not needed'],
    ['with other punctuation', 'sk-a!b', '', 'sk-a!b'],
    ['that is a login', 'user:pass', '', 'user:pass'],
    ['with an accent', 'sk-\u00E9', '', 'sk-\u00E9'],
    ['with a tab inside', 'sk-a\tb', '', 'sk-a\tb'],
  ])('is the one %s', async (_what, apiKey, inEnvironment, sent) => {
    const { asked } = await serve(good);
    vi.stubEnv('OPENAI_API_KEY', inEnvironment);
    await provider({ apiKey }).embed('hello');
    expect(asked[0]?.headers.authorization).toBe(`Bearer ${sent}`);
  });
});

it('the key is not in a provider that is printed', () => {
  expect(`${inspect(provider(), { depth: null, showHidden: true })}${JSON.stringify(provider())}`).not.toContain(KEY);
});

describe('the way it goes', () => {
  it('is never through a proxy over plain http, which would be sent the key', async () => {
    const proxy = await serve(good);
    const { asked } = await serve(good);
    for (const name of ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) vi.stubEnv(name, proxy.origin);
    await provider().embed('hello');
    expect(asked).toHaveLength(1);
    expect(proxy.asked).toEqual([]);
  });

  it('is as the environment says over https, to OpenAI when no other base is named', async () => {
    state.refuse = new Error('not sent');
    expect(await failure()).toBe(state.refuse);
    expect(state.requests).toMatchObject([{ url: 'https://api.openai.com/v1/embeddings', request: { route: 'environment' } }]);
  });
});

describe('what is not sent at all', () => {
  // Were one sent after all, it still would not leave this machine.
  beforeEach(() => {
    state.refuse = new Error('not sent');
  });

  it.each([
    ['a key that no header can hold', { apiKey: 'sk-one\nsk-two' }, {}, 'sk-two'],
    ['a key of characters past Latin-1', { apiKey: 'sk-\u4E2D' }, {}, '\u4E2D'],
    ['an empty key', { apiKey: ' ' }, {}, undefined],
    ['a base URL with a login', {}, { OPENAI_BASE_URL: 'https://someone:hidden@example.test/v1' }, 'hidden'],
    ['a base that is no URL', {}, { OPENAI_BASE_URL: 'hidden.example.test' }, 'hidden'],
    ['a base of another protocol', {}, { OPENAI_BASE_URL: 'ftp://hidden.example.test' }, 'hidden'],
    ['an organization that no header can hold', {}, { OPENAI_ORG_ID: 'org\nhidden' }, 'hidden'],
  ])('%s', async (_label, config, environment, hidden) => {
    for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
    const error = await failure(config);
    expect(error.code).toBe(FAILED);
    if (hidden !== undefined) expect(inspect(error)).not.toContain(hidden);
    expect(state.requests).toEqual([]);
  });

  it('a missing key, when the environment has none either', async () => {
    expect(await failure({ apiKey: undefined })).toMatchObject({ code: FAILED });
    expect(state.requests).toEqual([]);
  });

  it('an empty key, whatever the environment has', async () => {
    vi.stubEnv('OPENAI_API_KEY', KEY);
    expect(await failure({ apiKey: '' })).toMatchObject({ code: FAILED });
    expect(state.requests).toEqual([]);
  });
});

const status =
  (code: number, headers: Record<string, string> = {}, body = ''): Answer =>
  (response) =>
    response.writeHead(code, headers).end(body);

/** An answer whose connection is lost part way through its body. */
const cutOff =
  (code: number): Answer =>
  (response) => {
    response.writeHead(code, { 'content-length': '9' });
    response.write('{', () => response.destroy());
  };

describe('asking again', () => {
  it.each([
    ['408', status(408)],
    ['409', status(409)],
    ['429', status(429)],
    ['500', status(500)],
    ['503', status(503)],
    ['a refusal that says to ask again', status(400, { 'x-should-retry': 'true' })],
    ['a lost connection', ((response) => response.destroy()) satisfies Answer],
    ['an answer cut off', cutOff(200)],
    ['a 500 cut off', cutOff(500)],
  ])('happens after %s', async (_label, first) => {
    const { asked } = await serve(first, good);
    expect(await provider().embed('hello')).toEqual([1, 0.5]);
    expect(asked).toHaveLength(2);
    expect(state.waits).toHaveLength(1);
  });

  it('happens after an answer that does not come in time', async () => {
    state.responseTimeoutMs = 50;
    // Told apart by the number made: the first may be given up before the server has seen it.
    await serve((response) => {
      if (state.requests.length > 1) good(response);
    });
    expect(await provider().embed('hello')).toEqual([1, 0.5]);
    expect(state.requests).toHaveLength(2);
  });

  it.each([
    ['400', status(400)],
    ['401', status(401)],
    ['a 401 cut off', cutOff(401)],
    ['404', status(404)],
    ['a redirect', status(307, { location: '/elsewhere' })],
    ['a failure that says not to', status(500, { 'x-should-retry': 'false' })],
  ])('does not happen after %s', async (_label, first) => {
    const { asked } = await serve(first, good);
    expect(await failure()).toMatchObject({ code: FAILED });
    expect(asked).toHaveLength(1);
  });

  it('happens twice at most, after half a second and then a second, each up to a quarter shorter', async () => {
    const { asked } = await serve(status(500));
    expect((await failure()).message).toContain('500');
    expect(asked).toHaveLength(3);
    const [first = 0, second = 0] = state.waits;
    expect(state.waits).toHaveLength(2);
    expect(first).toBeGreaterThanOrEqual(375);
    expect(first).toBeLessThanOrEqual(500);
    expect(second).toBeGreaterThanOrEqual(750);
    expect(second).toBeLessThanOrEqual(1000);
  });

  it.each([
    ['milliseconds', { 'retry-after-ms': '1500', 'retry-after': '9' }, 1500, 1500],
    ['seconds', { 'retry-after': '3' }, 3000, 3000],
    ['a date', { 'retry-after': new Date(Date.now() + 30_000).toUTCString() }, 1, 30_000],
    ['nothing usable', { 'retry-after': 'soon' }, 375, 500],
  ])('waits as long as the server asks in %s', async (_label, headers, least, most) => {
    await serve(status(429, headers), good);
    await provider().embed('hello');
    expect(state.waits).toHaveLength(1);
    expect(state.waits[0]).toBeGreaterThanOrEqual(least);
    expect(state.waits[0]).toBeLessThanOrEqual(most);
  });

  it('does not wait more than a minute, and says how long was asked', async () => {
    const { asked } = await serve(status(429, { 'retry-after': '61' }), good);
    expect((await failure()).message).toMatch(/429.*61 s/u);
    expect(asked).toHaveLength(1);
    expect(state.waits).toEqual([]);
  });
});

describe('what a failure says', () => {
  it("is the status, the service's own code and the request's id, and none of its text", async () => {
    await serve(status(401, { 'x-request-id': 'req_1' }, JSON.stringify({ error: { code: 'invalid_api_key', message: `Incorrect key: ${KEY}` } })));
    const error = await failure();
    expect(error).toMatchObject({ code: FAILED, message: 'The embedding request failed: status 401, code invalid_api_key, request req_1' });
    expect(inspect(error)).not.toContain('Incorrect key');
  });

  it('is never the key, wherever the server puts it', async () => {
    const word = 'secretkey';
    await serve(status(400, { 'x-request-id': word }, JSON.stringify({ error: { code: word } })));
    const error = await failure({ apiKey: word });
    expect(error.code).toBe(FAILED);
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain(word);
  });

  it('leaves out a code or an id that is text', async () => {
    await serve(status(400, { 'x-request-id': 'two words' }, JSON.stringify({ error: { code: 'some text' } })));
    expect((await failure()).message).toBe('The embedding request failed: status 400');
  });

  it('is the connection, when that was lost each time', async () => {
    const { asked } = await serve((response) => response.destroy());
    expect(await failure()).toMatchObject({ code: FAILED, cause: { code: 'NET_FAILED' } });
    expect(asked).toHaveLength(3);
  });
});

it.each([1, 2, 3])('takes a vector of %i numbers whose base64 has no padding', async (count) => {
  const numbers = Array.from({ length: count }, (_, at) => at + 0.5);
  await serve((response) => answer(response, encoded(...numbers).replaceAll('=', '')));
  expect(await provider().embed('hello')).toEqual(numbers);
});

describe('an answer that is not the vectors asked for', () => {
  it.each([
    ['is plain numbers', (response) => answer(response, [1, 0.5])],
    ['is not base64', (response) => answer(response, `!${encoded(1)}`)],
    ['is padded too much', (response) => answer(response, `${encoded(1)}=`)],
    ['is compressed', status(200, { 'content-encoding': 'gzip' }, 'packed')],
    ['says it is over 64 MiB', status(200, { 'content-length': '67108865' })],
    ['ends inside a number', (response) => answer(response, Buffer.alloc(6).toString('base64'))],
    ['holds an empty vector', (response) => answer(response, '')],
    ['is not JSON', (response) => response.end('<html>')],
    ['holds no list', (response) => response.end('{}')],
    ['holds none', (response) => answer(response)],
    ['holds one too many', (response) => answer(response, encoded(1), encoded(1))],
  ] satisfies [string, Answer][])('is refused when it %s', async (_label, wrong) => {
    const { asked } = await serve(wrong);
    expect(await failure()).toMatchObject({ code: FAILED });
    expect(asked).toHaveLength(1);
  });

  it('is refused when its vectors differ in length', async () => {
    await serve((response) => answer(response, encoded(1), encoded(1, 2)));
    await expect(provider().embedBatch(['a', 'b'])).rejects.toMatchObject({ code: FAILED });
  });
});
