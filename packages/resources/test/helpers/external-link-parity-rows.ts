/** What each parity row checks: its URL, its proxy settings and what the site answers. */

import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';

import { PROXY_REFUSED_HOST, type ParityAddresses } from './external-link-parity-servers.js';

export interface ParityRow {
  readonly url: (at: ParityAddresses) => string;
  readonly env?: (at: ParityAddresses) => Readonly<Record<string, string>>;
  /**
   * How long the site gets to answer. Only the row about not answering shortens it, and no more than
   * the suite can afford: the request must still reach the log on a busy machine.
   */
  readonly timeoutMs?: number;
  /** The captured check ended or outlived its caller here, so the row needs a process of its own. */
  readonly ownProcess?: true;
  /** Record each request's headers too. One row does: every request is built alike. */
  readonly logHeaders?: true;
}

/** The limit a validation run gives a server. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** Every redirect status that is followed, so a chain walks through all of them. */
const REDIRECT_STATUSES = [301, 302, 303, 307, 308] as const;
const LONG_AGO = 'Sat, 01 Jan 2000 00:00:00 GMT';
const FAR_AHEAD = 'Fri, 01 Jan 2100 00:00:00 GMT';
/** Port 1 is reserved and nothing listens there, so the text of a refusal has no volatile part. */
const CLOSED_PORT = 'http://127.0.0.1:1';

/** A host only the proxy is ever asked for: no resolver can answer for `.invalid`. */
const PAGE_HOST = 'page.invalid';

/** Answers exactly as the path asks: `/status/404` is a 404. */
const STATUS_PATH = /^\/status\/(\d{3})$/;
/** `/hop/3` redirects to `/hop/2`, and `/hop/0` is a 200. */
const HOP_PATH = /^\/hop\/(\d)$/;

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

const reply = (status: number, headers: Record<string, string> = {}): Answer =>
  (_request, response) => {
    response.writeHead(status, headers).end();
  };

/** HEAD is refused, so the GET decides. */
const onGet = (answer: Answer): Answer => (request, response) => {
  (request.method === 'GET' ? answer : reply(405))(request, response);
};

const challenge = (scheme: string): Answer => (request, response) => {
  const answered = request.headers.authorization !== undefined;
  (answered ? reply(200) : reply(401, { 'www-authenticate': scheme }))(request, response);
};

/** Keyed by the target exactly as sent, so `/a%2Fb` and `/a/b` are different answers. */
const ROUTES: Readonly<Record<string, Answer>> = {
  '/head-405-get-200': onGet(reply(200)),
  '/head-200-get-404': (request, response) => reply(request.method === 'HEAD' ? 200 : 404)(request, response),
  '/self-relative': reply(302, { location: '/self-relative' }),
  '/self-absolute': (request, response) => {
    const port = String(request.socket.localPort);
    reply(302, { location: `http://127.0.0.1:${port}/self-absolute` })(request, response);
  },
  '/no-location': reply(302),
  '/to-ftp': reply(302, { location: 'ftp://127.0.0.1/x' }),
  '/to-unparsable': reply(302, { location: 'https://[bad' }),
  '/403-quota-spent': reply(403, { 'x-ratelimit-remaining': '0' }),
  '/403-retry-after': reply(403, { 'retry-after': '60' }),
  '/503-retry-after': reply(503, { 'retry-after': '300' }),
  '/429-zero': reply(429, { 'retry-after': '0' }),
  '/429-past-date': reply(429, { 'retry-after': LONG_AGO }),
  '/429-far-date': reply(429, { 'retry-after': FAR_AHEAD }),
  '/429-long': reply(429, { 'retry-after': '120' }),
  '/429-bare': reply(429),
  '/no-answer': () => {
    // Held open; closing the server destroys it.
  },
  '/hang-up': (request) => {
    request.socket.destroy();
  },
  '/reset': (request) => {
    request.socket.resetAndDestroy();
  },
  '/cut-body': onGet((_request, response) => {
    response.writeHead(200, { 'content-length': '100' });
    response.write('part', () => response.socket?.destroy());
  }),
  '/bad-gzip': onGet((_request, response) => {
    response.writeHead(200, { 'content-encoding': 'gzip' }).end('not gzip');
  }),
  '/basic': challenge('Basic realm="parity"'),
  '/digest': challenge('Digest realm="parity", nonce="n", qop="auth"'),
  '/open': reply(200),
  '/a%2Fb': reply(200),
  '/a%23b': reply(200),
  '/a%3Fb': reply(200),
  '/a%20b': reply(200),
  '/caf%C3%A9': reply(200),
  '/q?x=a%26b': reply(200),
  '/a)b': reply(200),
  '/a(b)c': reply(200),
  '/100%': reply(200),
  '/%E9': reply(200),
};

export const siteAnswers: RequestListener = (request, response) => {
  const target = request.url ?? '';
  const status = STATUS_PATH.exec(target)?.[1];
  const hop = HOP_PATH.exec(target)?.[1];
  let answer = ROUTES[target] ?? reply(404);
  if (status !== undefined) answer = reply(Number(status));
  if (hop !== undefined) {
    const left = Number(hop);
    const code = REDIRECT_STATUSES[left % REDIRECT_STATUSES.length] ?? 302;
    answer = left === 0 ? reply(200) : reply(code, { location: `/hop/${String(left - 1)}` });
  }
  answer(request, response);
};

const onSite = (target: string): ParityRow => ({ url: (at) => `${at.site}${target}` });
const withLogin = (target: string): ParityRow => ({ url: (at) => `${at.site.replace('//', '//reader:pw@')}${target}` });
const ownProcess = (row: ParityRow): ParityRow => ({ ...row, ownProcess: true });
const pageLink = (scheme: 'http' | 'https', host: string) => (): string => `${scheme}://${host}/x`;
const viaProxy = (url: ParityRow['url']): ParityRow => ({
  url,
  env: (at) => ({ HTTP_PROXY: at.proxy, HTTPS_PROXY: at.proxy }),
});

const STATUSES = [200, 201, 204, 206, 300, 303, 304, 403, 404, 408, 410, 500, 501, 503] as const;

export const PARITY_ROWS: Readonly<Record<string, ParityRow>> = {
  ...Object.fromEntries(STATUSES.map((status) => [`status ${String(status)}`, onSite(`/status/${String(status)}`)])),
  'request headers': { ...onSite('/head-405-get-200'), logHeaders: true },
  'HEAD 405 then GET 200': onSite('/head-405-get-200'),
  'HEAD 200 with GET 404': onSite('/head-200-get-404'),
  '8 redirects': onSite('/hop/8'),
  '9 redirects': onSite('/hop/9'),
  'redirect to itself, relative': onSite('/self-relative'),
  'redirect to itself, absolute': onSite('/self-absolute'),
  'redirect with no Location': onSite('/no-location'),
  'redirect to ftp': ownProcess(onSite('/to-ftp')),
  'redirect to an unparsable Location': ownProcess(onSite('/to-unparsable')),
  '403 with no quota left': onSite('/403-quota-spent'),
  '403 with Retry-After': onSite('/403-retry-after'),
  '503 with Retry-After': onSite('/503-retry-after'),
  '429 with Retry-After 0': onSite('/429-zero'),
  '429 with a past date': onSite('/429-past-date'),
  '429 with a far date': onSite('/429-far-date'),
  '429 with Retry-After 120': onSite('/429-long'),
  '429 with no Retry-After': onSite('/429-bare'),
  'no answer': { ...onSite('/no-answer'), timeoutMs: 250 },
  'connection closed': onSite('/hang-up'),
  'connection reset': onSite('/reset'),
  'connection refused': { url: () => `${CLOSED_PORT}/x` },
  'bad certificate': { url: (at) => `${at.tlsSite}/x` },
  'cut body': ownProcess(onSite('/cut-body')),
  'bad gzip': onSite('/bad-gzip'),
  'proxy, http link': viaProxy(pageLink('http', PAGE_HOST)),
  'proxy, https link': viaProxy(pageLink('https', PAGE_HOST)),
  'proxy refuses CONNECT with 403': viaProxy(pageLink('https', PROXY_REFUSED_HOST)),
  'proxy refuses an http link with 403': viaProxy(pageLink('http', PROXY_REFUSED_HOST)),
  'proxy is down': {
    url: pageLink('http', PAGE_HOST),
    env: () => ({ HTTP_PROXY: CLOSED_PORT }),
  },
  'proxy setting is malformed': {
    url: pageLink('http', PAGE_HOST),
    env: () => ({ HTTP_PROXY: 'bogus://reader:proxy-pw@127.0.0.1:1' }),
  },
  'NO_PROXY names the host': {
    ...onSite('/open'),
    env: (at) => ({ HTTP_PROXY: at.proxy, NO_PROXY: '127.0.0.1' }),
  },
  'login, never asked for': withLogin('/open'),
  'login, Basic challenge': withLogin('/basic'),
  'login, Digest challenge': withLogin('/digest'),
  'encoded slash': onSite('/a%2Fb'),
  'encoded hash': onSite('/a%23b'),
  'encoded question mark': onSite('/a%3Fb'),
  'encoded space': onSite('/a%20b'),
  'encoded accent': onSite('/caf%C3%A9'),
  'encoded ampersand in the query': onSite('/q?x=a%26b'),
  'closing parenthesis': onSite('/a)b'),
  'balanced parentheses': onSite('/a(b)c'),
  'bare space': onSite('/a b'),
  'bare percent': onSite('/100%'),
  'escape that is not UTF-8': onSite('/%E9'),
  'host that does not parse': { url: () => 'https://[bad' },
  'no scheme': { url: (at) => `${at.tlsSite.replace('https:', '')}/x` },
  fragment: onSite('/open#part'),
};
