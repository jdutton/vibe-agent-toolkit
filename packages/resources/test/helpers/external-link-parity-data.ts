/**
 * What the external-link check did for each parity row while it still ran on markdown-link-check,
 * captured from a local server on Node 22.16.0, 24.21.0 and 26.7.0, twice on each, with the same
 * result except where `rowPerNode` says otherwise.
 *
 * A row's first argument is that capture, and it never changes. Each later argument names one field
 * the check now answers differently, with its new value and why:
 *
 *   row(failed('socket hang up', headGet('/no-answer')),
 *     { field: 'code', now: 'EXTERNAL_URL_TIMEOUT', because: 'V1' }),
 *
 * A server's own `host:port` is written as its name (`<site>`, `<tls-site>`, `<proxy>`); no other
 * text is altered.
 */

import type { CapturedRow, NamedDifference, Observation } from './external-link-parity.js';

const FINDING = 'External URL failed: ';
const STATUS_ONLY = 'Link status: dead';
const DATE_REFUSED =
  "Server returned a non standard 'retry-after' header. Non standard 'retry-after' header will not work after " +
  'link-check 4.7.0 release. See https://github.com/tcort/link-check/releases/tag/v4.5.2 release note for details.';
/** Node 24 and later add advice to this error; Node 22 does not. */
const SELF_SIGNED = 'self-signed certificate';
const SELF_SIGNED_WITH_ADVICE = `${FINDING}${SELF_SIGNED}; if the root CA is installed locally, try running Node.js with --use-system-ca`;

const row = (captured: Observation, ...differences: NamedDifference[]): CapturedRow => ({
  captured,
  otherNodeMessage: null,
  differences,
});
const rowPerNode = (captured: Observation, otherNodeMessage: string, ...differences: NamedDifference[]): CapturedRow => ({
  captured,
  otherNodeMessage,
  differences,
});

const headGet = (target: string): string[] => [`HEAD ${target}`, `GET ${target}`];
const times = (count: number, requests: readonly string[]): string[] => Array.from({ length: count }, () => requests).flat();
const hops = (method: string, from: number, to: number): string[] =>
  Array.from({ length: from - to + 1 }, (_, index) => `${method} /hop/${String(from - index)}`);

/** A working link: no finding, and the answer is stored. */
const alive = (status: number, requests: string[]): Observation => ({
  outcome: 'answered', alive: true, status, code: null, message: null, requests, waitsMs: [], cached: true,
});
/** A dead link the server answered for, stored. */
const dead = (status: number, requests: string[]): Observation => ({
  ...alive(status, requests), alive: false, code: 'EXTERNAL_URL_DEAD', message: `${FINDING}${STATUS_ONLY}`,
});
/** Still 429 after the retries: a dead link, not stored. */
const throttled = (text: string, waitsMs: number[], requests: string[]): Observation => ({
  ...dead(429, requests), message: `${FINDING}${text}`, waitsMs, cached: false,
});
/** No usable answer: an error, not stored. */
const failed = (text: string, requests: string[]): Observation => ({
  ...dead(0, requests), code: 'EXTERNAL_URL_ERROR', message: `${FINDING}${text}`, cached: false,
});
/** The check itself broke, so a validation run reports no finding at all. */
const broken = (outcome: 'rejected' | 'crashed' | 'never settled', message: string | null, requests: string[]): Observation => ({
  outcome, alive: null, status: null, code: null, message, requests, waitsMs: [], cached: null,
});

export const PARITY_DATA: Readonly<Record<string, CapturedRow>> = {
  'status 200': row(alive(200, ['HEAD /status/200'])),
  'status 201': row(dead(201, headGet('/status/201'))),
  'status 204': row(dead(204, headGet('/status/204'))),
  'status 206': row(alive(206, headGet('/status/206'))),
  'status 300': row(dead(300, headGet('/status/300'))),
  'status 303': row(dead(303, headGet('/status/303'))),
  'status 304': row(dead(304, headGet('/status/304'))),
  'status 404': row(dead(404, headGet('/status/404'))),
  'status 410': row(dead(410, headGet('/status/410'))),
  'status 500': row(dead(500, headGet('/status/500'))),
  'status 503': row(dead(503, headGet('/status/503'))),
  'HEAD 405 then GET 200': row(alive(200, headGet('/head-405-get-200'))),
  'HEAD 200 with GET 404': row(alive(200, ['HEAD /head-200-get-404'])),
  '8 redirects': row(alive(200, hops('HEAD', 8, 0))),
  '9 redirects': row(failed('Max redirects reached. Possible loop in: /hop/0', [...hops('HEAD', 9, 1), ...hops('GET', 9, 1)])),
  'redirect to itself, relative': row(failed('Max redirects reached. Possible loop in: /self-relative', [...times(9, ['HEAD /self-relative']), ...times(9, ['GET /self-relative'])])),
  'redirect to itself, absolute': row(alive(302, headGet('/self-absolute'))),
  'redirect with no Location': row(alive(302, headGet('/no-location'))),
  'redirect to ftp': row(broken('crashed', 'Protocol "ftp:" not supported. Expected "http:"', ['HEAD /to-ftp'])),
  'redirect to an unparsable Location': row(broken('crashed', 'Invalid URL', ['HEAD /to-unparsable'])),
  '429 with Retry-After 0': row(throttled(STATUS_ONLY, [], times(3, headGet('/429-zero')))),
  '429 with a past date': row(throttled(DATE_REFUSED, [], times(3, headGet('/429-past-date')))),
  '429 with a far date': row(throttled(DATE_REFUSED, [], times(3, headGet('/429-far-date')))),
  '429 with Retry-After 120': row(throttled(STATUS_ONLY, [120_000, 120_000], times(3, headGet('/429-long')))),
  '429 with no Retry-After': row(throttled(STATUS_ONLY, [60_000, 60_000], times(3, headGet('/429-bare')))),
  'no answer': row(failed('socket hang up', headGet('/no-answer'))),
  'connection closed': row(failed('socket hang up', headGet('/hang-up'))),
  'connection reset': row(failed('read ECONNRESET', headGet('/reset'))),
  'connection refused': row(failed('connect ECONNREFUSED 127.0.0.1:1', [])),
  'bad certificate': rowPerNode(failed(SELF_SIGNED, []), SELF_SIGNED_WITH_ADVICE),
  'cut body': row(broken('never settled', null, headGet('/cut-body'))),
  'bad gzip': row(failed('incorrect header check', headGet('/bad-gzip'))),
  'proxy, http link': row(alive(200, ['proxy HEAD http://page.invalid/x'])),
  'proxy, https link': rowPerNode(failed(SELF_SIGNED, times(2, ['proxy CONNECT page.invalid:443'])), SELF_SIGNED_WITH_ADVICE),
  'proxy refuses CONNECT with 403': row(dead(403, times(2, ['proxy CONNECT refused.invalid:443']))),
  'proxy is down': row(failed('connect ECONNREFUSED 127.0.0.1:1', [])),
  'proxy setting is malformed': row(failed('Unsupported protocol for proxy URL: bogus://reader:proxy-pw@127.0.0.1:1', [])),
  'NO_PROXY names the host': row(alive(200, ['HEAD /open'])),
  'login, never asked for': row(alive(200, ['HEAD /open'])),
  'login, Basic challenge': row(alive(200, ['HEAD /basic', 'HEAD /basic [Basic login]'])),
  'login, Digest challenge': row(alive(200, ['HEAD /digest', 'HEAD /digest [Digest login]'])),
  'encoded slash': row(dead(404, headGet('/a/b'))),
  'encoded hash': row(dead(404, headGet('/a'))),
  'encoded question mark': row(dead(404, headGet('/a?b'))),
  'encoded space': row(alive(200, ['HEAD /a%20b'])),
  'encoded accent': row(alive(200, ['HEAD /caf%C3%A9'])),
  'encoded ampersand in the query': row(dead(404, headGet('/q?x=a&b'))),
  'closing parenthesis': row(dead(404, headGet('/a'))),
  'balanced parentheses': row(alive(200, ['HEAD /a(b)c'])),
  'bare space': row(dead(404, headGet('/a'))),
  'bare percent': row(broken('rejected', 'URI malformed', [])),
  'escape that is not UTF-8': row(broken('rejected', 'URI malformed', [])),
  'host that does not parse': row(broken('rejected', 'Invalid URL', [])),
  'no scheme': row(broken('rejected', 'Invalid URL', [])),
  fragment: row(alive(200, ['HEAD /open'])),
};
