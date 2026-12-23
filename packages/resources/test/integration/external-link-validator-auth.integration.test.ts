/**
 * An authenticated link check over real requests: which server gets the provider's headers, what a
 * throttled or failing server is reported as, and that no secret reaches a result or the cache.
 *
 * Every server is on 127.0.0.1; a `.invalid` host is only ever named to the local proxy.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalLinkValidator, type LinkValidationResult } from '../../src/external-link-validator.js';
import type { LinkAuthConfig } from '../../src/link-auth/resolve.js';
import { setupTempDirTestSuite, startLinkTestServer, type LinkTestServer } from '../test-helpers.js';

const TOKEN = 'marker-token-0123456789';
const OTHER_HEADER = 'not-to-be-said';
const QUERY = 'marker-query-0123456789';
const NUL = String.fromCodePoint(0);

/** The host the provider claims. Nothing asks for it: every link on it is rewritten. */
const CLAIMED = 'https://docs.example';

/** A request's secrets, as the server that got it saw them. */
interface Seen {
  readonly server: 'home' | 'other' | 'proxy';
  readonly target: string;
  readonly authorization: string | undefined;
  readonly key: string | undefined;
}

let home: LinkTestServer;
let other: LinkTestServer;
let proxy: LinkTestServer;
let seen: Seen[] = [];

type Answer = (request: IncomingMessage, response: ServerResponse, earlier: number) => void;

/** Log the request, then answer it. */
const logged = (server: Seen['server'], answer: Answer): Answer => (request, response, earlier) => {
  const { authorization, 'x-api-key': key } = request.headers;
  seen.push({ server, target: request.url ?? '', authorization, key: key?.toString() });
  answer(request, response, earlier);
};
const status = (code: number, headers: Record<string, string> = {}): Answer => (_request, response) => {
  response.writeHead(code, headers).end();
};
const redirectTo = (location: () => string): Answer => (_request, response) => {
  response.writeHead(302, { location: location() }).end();
};

beforeAll(async () => {
  home = await startLinkTestServer({
    '/ok': logged('home', status(200)),
    '/moved-here': logged('home', redirectTo(() => '/ok')),
    '/moved-away': logged('home', redirectTo(() => other.url('/ok'))),
    '/moved-away-and-back': logged('home', redirectTo(() => other.url('/back'))),
    '/busy-once': logged('home', (request, response, earlier) => {
      status(earlier === 0 ? 429 : 200, { 'retry-after': '0' })(request, response, earlier);
    }),
    '/busy': logged('home', status(429)),
    '/hang-up': logged('home', (request) => {
      request.socket.destroy();
    }),
    '/loop': logged('home', redirectTo(() => '/loop')),
  });
  other = await startLinkTestServer({
    '/ok': logged('other', status(200)),
    '/back': logged('other', redirectTo(() => home.url('/ok'))),
  });
  proxy = await startLinkTestServer({ '/x': logged('proxy', status(200)) });
});
afterAll(async () => {
  await Promise.all([home, other, proxy].map((server) => server.close()));
});

/** A provider that sends every link on the claimed host to `origin`, with two secret headers. */
function providerFor(origin: string): LinkAuthConfig {
  return {
    providers: [
      {
        match: { host: 'docs.example' },
        rewrite: [{ when: String.raw`^https://docs\.example/(?<path>.+)$`, to: `${origin}/\${path}` }],
        auth: { headers: { Authorization: 'Bearer ${token}', 'X-Api-Key': OTHER_HEADER } },
        token: [{ env: 'TEST_TOKEN' }],
        check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'dead' },
      },
    ],
  };
}

function validatorFor(cacheDir: string, origin = home.origin, token = TOKEN): ExternalLinkValidator {
  return new ExternalLinkValidator(cacheDir, {
    timeout: 15_000,
    osUser: 'tester',
    linkAuthConfig: providerFor(origin),
    linkAuthDeps: { env: { TEST_TOKEN: token } },
  });
}

/** Everything the validator left on disk. */
function filesWritten(cacheDir: string): string {
  return readdirSync(cacheDir, { recursive: true, encoding: 'utf-8' })
    .map((name) => safePath.join(cacheDir, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, 'utf-8'))
    .join('\n');
}

describe('an authenticated link check', () => {
  const suite = setupTempDirTestSuite('link-auth-check-');
  const requestsOffThisMachine = (): number => readWorkCounters()['io.net.requests.remote'];
  let before: number;
  beforeEach(async () => {
    seen = [];
    before = requestsOffThisMachine();
    // A proxy in the shell running the tests is not this suite's.
    for (const name of ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) vi.stubEnv(name, '');
    await suite.beforeEach();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await suite.afterEach();
    // Only the proxy is ever asked for a host that is not this machine.
    expect(requestsOffThisMachine() - before).toBe(seen.filter(({ server }) => server === 'proxy').length);
  });

  const SECRETS = { authorization: `Bearer ${TOKEN}`, key: OTHER_HEADER };
  const NO_SECRETS = { authorization: undefined, key: undefined };

  it("sends the provider's headers to the rewritten URL, and again to a redirect within its origin", async () => {
    const result = await validatorFor(suite.tempDir).validateLink(`${CLAIMED}/moved-here`);

    expect(result).toEqual({ url: `${CLAIMED}/moved-here`, status: 'ok', statusCode: 200, failure: null, cached: false });
    expect(seen).toEqual([
      { server: 'home', target: '/moved-here', ...SECRETS },
      { server: 'home', target: '/ok', ...SECRETS },
    ]);
  });

  it('sends no header to another origin', async () => {
    const result = await validatorFor(suite.tempDir).validateLink(`${CLAIMED}/moved-away`);

    expect(result.status).toBe('ok');
    expect(seen).toEqual([
      { server: 'home', target: '/moved-away', ...SECRETS },
      { server: 'other', target: '/ok', ...NO_SECRETS },
    ]);
  });

  it('does not give the headers back when another origin redirects home', async () => {
    await validatorFor(suite.tempDir).validateLink(`${CLAIMED}/moved-away-and-back`);

    expect(seen).toEqual([
      { server: 'home', target: '/moved-away-and-back', ...SECRETS },
      { server: 'other', target: '/back', ...NO_SECRETS },
      { server: 'home', target: '/ok', ...NO_SECRETS },
    ]);
  });

  it('goes through the proxy the environment names', async () => {
    vi.stubEnv('HTTP_PROXY', proxy.origin);

    const remote = home.origin.replace('127.0.0.1', 'api.invalid');

    const result = await validatorFor(suite.tempDir, remote).validateLink(`${CLAIMED}/x`);

    expect(result).toMatchObject({ status: 'ok', statusCode: 200 });
    expect(seen).toEqual([{ server: 'proxy', target: `${remote}/x`, ...SECRETS }]);
  });

  it('waits out a 429 that says how long, and reports one that does not', async () => {
    const validator = validatorFor(suite.tempDir);

    expect(await validator.validateLink(`${CLAIMED}/busy-once`)).toMatchObject({ status: 'ok', statusCode: 200 });
    expect(await validator.validateLink(`${CLAIMED}/busy`)).toMatchObject({ status: 'error', statusCode: 429, cached: false });

    expect(seen.map(({ target }) => target)).toEqual(['/busy-once', '/busy-once', '/busy']);
  });

  it('follows five redirects and no more', async () => {
    const result = await validatorFor(suite.tempDir).validateLink(`${CLAIMED}/loop`);

    expect(result).toMatchObject({ status: 'error', statusCode: 0, failure: 'NET_REDIRECT', cached: false });
    expect(seen).toHaveLength(6);
  });

  it.each<[string, string, string, Partial<LinkValidationResult>]>([
    ['is dead', '/missing', TOKEN, { statusCode: 404, code: 'LINK_AUTH_DEAD' }],
    ['hangs up', '/hang-up', TOKEN, { statusCode: 0, failure: 'NET_FAILED' }],
    // A credential helper can print a character no header may hold.
    ['cannot be asked for', '/ok', `${TOKEN}${NUL}`, { statusCode: 0, failure: 'NET_FAILED' }],
  ])('says no secret and no URL when the link %s', async (_label, target, token, expected) => {
    const result = await validatorFor(suite.tempDir, home.origin, token).validateLink(`${CLAIMED}${target}?key=${QUERY}`);

    expect(result).toMatchObject({ status: 'error', ...expected });
    const said = `${result.error ?? ''}\n${filesWritten(suite.tempDir)}`;
    expect(result.error).toBeDefined();
    for (const secret of [TOKEN, OTHER_HEADER, QUERY, '://']) expect(said).not.toContain(secret);
  });
});
