/**
 * The embedding request as a server sees it, and an answer lost on the wire or not readable off it.
 * What is made of an answer that arrived whole is `../embedding-providers/openai-request.test.ts`. The
 * servers are on 127.0.0.1 and the waits are recorded, not waited: nothing here reaches OpenAI.
 */

import type { ServerResponse } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type OpenAIEmbeddingConfig, OpenAIEmbeddingProvider } from '../../src/embedding-providers/openai-embedding-provider.js';
import { type Asked, type LocalServer, startServer, stubNoProxy } from '../helpers/local-server.js';
import { clearOpenAIEnvironment, embedFailure, encoded, recordedWaits } from '../helpers/openai-answers.js';
import type { MadeRequest } from '../helpers/recording-net.js';

const state = vi.hoisted(() => ({
  requests: [] as MadeRequest[],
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
vi.mock('node:timers/promises', async () => (await import('../helpers/openai-answers.js')).recordingTimers());

const KEY = 'sk-a/secret+key';
const FAILED = 'EMBEDDING_REQUEST_FAILED';
const servers: LocalServer[] = [];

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
const failure = async (): ReturnType<typeof embedFailure> => await embedFailure(provider());

beforeEach(() => {
  state.requests.length = 0;
  recordedWaits.length = 0;
  state.responseTimeoutMs = undefined;
  state.refuse = undefined;
  stubNoProxy();
  clearOpenAIEnvironment();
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
    ['500', status(500)],
    ['a lost connection', ((response) => response.destroy()) satisfies Answer],
    ['an answer cut off', cutOff(200)],
    ['a 500 cut off', cutOff(500)],
  ])('happens after %s', async (_label, first) => {
    const { asked } = await serve(first, good);
    expect(await provider().embed('hello')).toEqual([1, 0.5]);
    expect(asked).toHaveLength(2);
    expect(recordedWaits).toHaveLength(1);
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
    ['401', status(401)],
    ['a 401 cut off', cutOff(401)],
    ['a redirect', status(307, { location: '/elsewhere' })],
  ])('does not happen after %s', async (_label, first) => {
    const { asked } = await serve(first, good);
    expect(await failure()).toMatchObject({ code: FAILED });
    expect(asked).toHaveLength(1);
  });

});

describe('what a failure says', () => {
  it('is the connection, when that was lost each time', async () => {
    const { asked } = await serve((response) => response.destroy());
    expect(await failure()).toMatchObject({ code: FAILED, cause: { code: 'NET_FAILED' } });
    expect(asked).toHaveLength(3);
  });
});

describe('an answer that cannot be read', () => {
  it.each([
    ['is compressed', status(200, { 'content-encoding': 'gzip' }, 'packed')],
    ['says it is over 64 MiB', status(200, { 'content-length': '67108865' })],
  ] satisfies [string, Answer][])('is refused when it %s', async (_label, wrong) => {
    const { asked } = await serve(wrong);
    expect(await failure()).toMatchObject({ code: FAILED });
    expect(asked).toHaveLength(1);
  });
});
