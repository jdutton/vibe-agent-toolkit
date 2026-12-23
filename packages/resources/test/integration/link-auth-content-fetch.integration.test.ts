/**
 * `fetchAuthenticated` against servers on 127.0.0.1: which server is given the provider's headers,
 * what a failure says, and what a call costs in requests and processes. A port is part of an origin,
 * so two servers are two origins.
 */

import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { inspect } from 'node:util';
import { gzipSync } from 'node:zlib';

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { ARCHIVE_DOWNLOAD_MAX_BYTES } from '@vibe-agent-toolkit/utils/archive';
import { NetError } from '@vibe-agent-toolkit/utils/net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TokenSource } from '../../src/link-auth/resolve-token.js';
import { type ContentFetchResult, fetchAuthenticated } from '../../src/link-auth-content-fetch.js';
import { type LinkTestRoute, type LinkTestServer, startLinkTestServer } from '../test-helpers.js';

const DOCUMENT_URL = 'https://docs.example/page';
const TOKEN = 'canary-token';
const LOGIN = 'canary-login';
const QUERY = 'canary-query';
const SECRETS = [TOKEN, LOGIN, QUERY];
const KEY_HEADER = 'private-token';

const servers: LinkTestServer[] = [];

async function serve(routes: Readonly<Record<string, LinkTestRoute>>): Promise<LinkTestServer> {
  const server = await startLinkTestServer(routes);
  servers.push(server);
  return server;
}

beforeEach(() => {
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    vi.stubEnv(name, '');
    vi.stubEnv(name.toLowerCase(), '');
  }
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

interface Asked {
  readonly headers?: Record<string, string>;
  readonly token?: readonly TokenSource[];
  readonly value?: string;
}

/** Fetch the document through a provider that rewrites it to `target`. */
async function fetchFrom(target: string, { headers, token, value = TOKEN }: Asked = {}): Promise<ContentFetchResult> {
  return await fetchAuthenticated(
    DOCUMENT_URL,
    {
      providers: [
        {
          match: { host: 'docs.example' },
          rewrite: [{ when: '.*', to: target }],
          auth: { headers: headers ?? { Authorization: 'Bearer ${token}', [KEY_HEADER]: '${token}' } },
          token: token ?? [{ env: 'DOCS_TOKEN' }],
          check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'dead' },
        },
      ],
    },
    token === undefined ? { deps: { env: { DOCS_TOKEN: value } } } : {},
  );
}

/** Keeps the headers of each request, then answers as `answer` does. */
function keeping(kept: IncomingHttpHeaders[], answer: (response: ServerResponse) => void): LinkTestRoute {
  return (request: IncomingMessage, response: ServerResponse) => {
    kept.push(request.headers);
    answer(response);
  };
}

const redirectTo = (location: string) => (response: ServerResponse): void => {
  response.writeHead(302, { location }).end();
};
const done = (response: ServerResponse): void => {
  response.end('content');
};

const textOf = (result: ContentFetchResult): string => ('bytes' in result ? Buffer.from(result.bytes ?? []).toString() : inspect(result));

/** The failure of `call`, held to showing none of the secrets however it is printed. */
async function failureOf(call: Promise<unknown>): Promise<NetError> {
  const thrown: unknown = await call.then(() => null, (error: unknown) => error);
  if (!(thrown instanceof NetError)) throw new Error(`expected a NetError, got ${inspect(thrown)}`);
  const shown = `${inspect(thrown, { depth: Infinity, showHidden: true })} ${JSON.stringify(thrown)}`;
  for (const secret of SECRETS) expect(shown).not.toContain(secret);
  return thrown;
}

describe("a provider's headers", () => {
  it('follow a redirect that stays on their origin', async () => {
    const kept: IncomingHttpHeaders[] = [];
    const origin = await serve({ '/a': keeping(kept, redirectTo('/b')), '/b': keeping(kept, done) });
    expect(textOf(await fetchFrom(origin.url('/a')))).toBe('content');
    expect(kept.map((headers) => [headers.authorization, headers[KEY_HEADER]])).toEqual([
      [`Bearer ${TOKEN}`, TOKEN],
      [`Bearer ${TOKEN}`, TOKEN],
    ]);
  });

  it('are left behind, whatever their names, by a redirect to another origin, and are not given back', async () => {
    const atOrigin: IncomingHttpHeaders[] = [];
    const elsewhere: IncomingHttpHeaders[] = [];
    let originUrl = '';
    const other = await serve({ '/b': keeping(elsewhere, (response) => redirectTo(originUrl)(response)) });
    const origin = await serve({ '/a': keeping(atOrigin, redirectTo(other.url('/b'))), '/c': keeping(atOrigin, done) });
    originUrl = origin.url('/c');
    expect(textOf(await fetchFrom(origin.url('/a')))).toBe('content');
    expect(atOrigin[0]).toMatchObject({ authorization: `Bearer ${TOKEN}`, [KEY_HEADER]: TOKEN });
    for (const headers of [...elsewhere, ...atOrigin.slice(1)]) {
      expect(Object.keys(headers)).not.toContain('authorization');
      expect(Object.keys(headers)).not.toContain(KEY_HEADER);
      expect(JSON.stringify(headers)).not.toContain(TOKEN);
    }
    expect([elsewhere.length, atOrigin.length]).toEqual([1, 2]);
  });
});

describe('a login in the rewritten URL', () => {
  it('answers its own origin and never reaches another one', async () => {
    const atOrigin: IncomingHttpHeaders[] = [];
    const elsewhere: IncomingHttpHeaders[] = [];
    const challenge = (response: ServerResponse): void => {
      response.writeHead(401, { 'www-authenticate': 'Basic realm="docs"' }).end();
    };
    const other = await serve({ '/b': keeping(elsewhere, challenge) });
    const origin = await serve({
      '/a': (request, response) => {
        atOrigin.push(request.headers);
        if (request.headers.authorization === undefined) challenge(response);
        else redirectTo(other.url('/b'))(response);
      },
    });
    const basicLogin = `Basic ${Buffer.from('reader:' + LOGIN).toString('base64')}`;
    const withLogin = origin.url('/a').replace('://', `://reader:${LOGIN}@`);
    const result = await fetchFrom(withLogin, { headers: { [KEY_HEADER]: '${token}' } });
    expect(result).toMatchObject({ metadata: { status: 401 } });
    expect(atOrigin.map((headers) => headers.authorization)).toEqual([undefined, basicLogin]);
    // Asked once: with no login to answer with, the other origin's 401 is the answer.
    expect(elsewhere.map((headers) => [headers.authorization, headers[KEY_HEADER]])).toEqual([[undefined, undefined]]);
  });
});

describe('an answer whose body was not read', () => {
  it('has its status and no bytes, which is not an empty document', async () => {
    const origin = await serve({
      '/gone': (_request, response) => {
        response.writeHead(404, { 'content-encoding': 'gzip' }).end(gzipSync('no such page'));
      },
    });
    expect(await fetchFrom(origin.url('/gone'))).toMatchObject({ bytes: null, metadata: { status: 404 } });
  });
});

describe('a failure', () => {
  it('for a body over the limit has a code of its own, before the body is sent', async () => {
    const origin = await serve({
      '/large': (_request, response) => {
        response.writeHead(200, { 'content-length': String(ARCHIVE_DOWNLOAD_MAX_BYTES + 1) }).flushHeaders();
      },
    });
    expect((await failureOf(fetchFrom(origin.url(`/large?key=${QUERY}`)))).code).toBe('NET_TOO_LARGE');
  });

  it('for a header value HTTP cannot carry does not quote it', async () => {
    const origin = await serve({});
    const failure = await failureOf(fetchFrom(origin.url(`/a?key=${QUERY}`), { value: `${TOKEN}\nsecond line` }));
    expect([failure.code, failure.message]).toEqual(['NET_FAILED', expect.stringContaining('ERR_INVALID_CHAR')]);
    expect(origin.requests('/a')).toEqual([]);
  });

  it('for a redirect to something that is not a URL does not quote what the server echoed', async () => {
    const origin = await serve({
      '/a': (request, response) => redirectTo(`http://[${String(request.headers[KEY_HEADER])}`)(response),
    });
    expect((await failureOf(fetchFrom(origin.url(`/a?key=${QUERY}`)))).code).toBe('NET_REDIRECT');
  });

  it('for one redirect too many names no address', async () => {
    const origin = await serve({ '/a': (_request, response, seen) => redirectTo(`/a?key=${QUERY}${String(seen)}`)(response) });
    expect((await failureOf(fetchFrom(origin.url('/a')))).code).toBe('NET_REDIRECT');
    expect(origin.requests('/a')).toHaveLength(6);
  });
});

describe('the cost of a call', () => {
  it('whose token comes from a command is one process start and one request', async () => {
    const kept: IncomingHttpHeaders[] = [];
    const origin = await serve({ '/a': keeping(kept, done) });
    const before = readWorkCounters();
    await fetchFrom(origin.url('/a'), { token: [{ command: [process.execPath, '-e', `process.stdout.write('${TOKEN}')`] }] });
    const after = readWorkCounters();
    const spent = (['io.process.spawns', 'io.net.requests', 'io.net.requests.remote'] as const).map((name) => after[name] - before[name]);
    expect(spent).toEqual([1, 1, 0]);
    expect(kept[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });
});
