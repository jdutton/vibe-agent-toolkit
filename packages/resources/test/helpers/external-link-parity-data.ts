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
 * `differs` writes several fields with one reason, and `reworded` a message whose verdict stands.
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

/** Every field of a finding that `because` changed, with its new value. */
const differs = (because: Exclude<NamedDifference['because'], 'text only'>, now: Partial<Observation>): NamedDifference[] =>
  Object.entries(now).map(([field, value]) => ({ field, now: value, because }) as NamedDifference);
/** The same verdict in other words. */
const reworded = (text: string): NamedDifference => ({ field: 'message', now: `${FINDING}${text}`, because: 'text only' });

/** A dead link's new text. */
const saysStatus = (status: number): NamedDifference => ({ field: 'message', now: `${FINDING}HTTP ${String(status)}`, because: 'V12' });

/** What every working link answers, whatever it answered before. */
const nowAlive = { alive: true, status: 200, code: null, message: null } as const;
/** What a check that used to break the run answers when nothing usable came back. */
const nowFailed = (text: string): Partial<Observation> => ({
  outcome: 'answered', alive: false, status: 0, code: 'EXTERNAL_URL_ERROR', message: `${FINDING}${text}`, cached: false,
});
const TOO_MANY_REDIRECTS = 'too many redirects (more than 8)';
const TLS_REFUSED = 'TLS failed (DEPTH_ZERO_SELF_SIGNED_CERT)';
/** The HEAD and the GET of the row that records headers. */
const headGetSaying = (connection: string): string[] => ['HEAD', 'GET'].map((method) =>
  `${method} /head-405-get-200 {accept: */*; connection: ${connection}; host: <site>; ` +
  'user-agent: Mozilla/5.0 (compatible; VAT-LinkChecker/1.0; +https://github.com/jdutton/vibe-agent-toolkit)}');
/** One HEAD, then the GET and its two retries. */
const headThenRetries = (target: string): string[] => [`HEAD ${target}`, ...times(3, [`GET ${target}`])];

export const PARITY_DATA: Readonly<Record<string, CapturedRow>> = {
  'status 200': row(alive(200, ['HEAD /status/200'])),
  'status 201': row(dead(201, headGet('/status/201')), saysStatus(201)),
  'status 204': row(dead(204, headGet('/status/204')), saysStatus(204)),
  'status 206': row(alive(206, headGet('/status/206'))),
  'status 300': row(dead(300, headGet('/status/300')), saysStatus(300)),
  'status 303': row(dead(303, headGet('/status/303')), saysStatus(303)),
  'status 304': row(dead(304, headGet('/status/304')), saysStatus(304)),
  'status 403': row(dead(403, headGet('/status/403')), saysStatus(403)),
  'status 404': row(dead(404, headGet('/status/404')), saysStatus(404)),
  'status 408': row(dead(408, headGet('/status/408')), saysStatus(408),
    ...differs('V11', { cached: false })),
  'status 410': row(dead(410, headGet('/status/410')), saysStatus(410)),
  'status 500': row(dead(500, headGet('/status/500')), saysStatus(500),
    ...differs('V11', { cached: false })),
  'status 501': row(dead(501, headGet('/status/501')), saysStatus(501)),
  'status 503': row(dead(503, headGet('/status/503')), saysStatus(503),
    ...differs('V11', { cached: false })),
  'request headers': row(alive(200, headGetSaying('close')),
    ...differs('V13', { requests: headGetSaying('keep-alive') })),
  'HEAD 405 then GET 200': row(alive(200, headGet('/head-405-get-200'))),
  'HEAD 200 with GET 404': row(alive(200, ['HEAD /head-200-get-404'])),
  '8 redirects': row(alive(200, hops('HEAD', 8, 0))),
  '9 redirects': row(failed('Max redirects reached. Possible loop in: /hop/0', [...hops('HEAD', 9, 1), ...hops('GET', 9, 1)]),
    reworded(TOO_MANY_REDIRECTS)),
  'redirect to itself, relative': row(failed('Max redirects reached. Possible loop in: /self-relative', [...times(9, ['HEAD /self-relative']), ...times(9, ['GET /self-relative'])]),
    reworded(TOO_MANY_REDIRECTS)),
  'redirect to itself, absolute': row(alive(302, headGet('/self-absolute'))),
  'redirect with no Location': row(alive(302, headGet('/no-location'))),
  'redirect to ftp': row(broken('crashed', 'Protocol "ftp:" not supported. Expected "http:"', ['HEAD /to-ftp']),
    ...differs('V4', { ...nowFailed('redirected to a URL that is not http or https'), requests: headGet('/to-ftp') })),
  'redirect to an unparsable Location': row(broken('crashed', 'Invalid URL', ['HEAD /to-unparsable']),
    ...differs('V4', { ...nowFailed('redirected to something that is not a URL'), requests: headGet('/to-unparsable') })),
  '403 with no quota left': row(dead(403, headGet('/403-quota-spent')), saysStatus(403),
    ...differs('V11', { cached: false })),
  '403 with Retry-After': row(dead(403, headGet('/403-retry-after')), saysStatus(403),
    ...differs('V11', { cached: false })),
  '503 with Retry-After': row(dead(503, headGet('/503-retry-after')), saysStatus(503),
    ...differs('V11', { cached: false })),
  '429 with Retry-After 0': row(throttled(STATUS_ONLY, [0, 0], times(3, headGet('/429-zero'))), saysStatus(429),
    ...differs('V6', { requests: headThenRetries('/429-zero'), waitsMs: [250, 250] })),
  '429 with a past date': row(throttled(DATE_REFUSED, [0, 0], times(3, headGet('/429-past-date'))), saysStatus(429),
    ...differs('V6', { requests: headThenRetries('/429-past-date'), waitsMs: [250, 250] })),
  '429 with a far date': row(throttled(DATE_REFUSED, [0, 0], times(3, headGet('/429-far-date'))), saysStatus(429),
    ...differs('V6', { requests: headGet('/429-far-date'), waitsMs: [] })),
  '429 with Retry-After 120': row(throttled(STATUS_ONLY, [120_000, 120_000], times(3, headGet('/429-long'))), saysStatus(429),
    ...differs('V6', { requests: headGet('/429-long'), waitsMs: [] })),
  '429 with no Retry-After': row(throttled(STATUS_ONLY, [60_000, 60_000], times(3, headGet('/429-bare'))), saysStatus(429),
    ...differs('V6', { requests: headThenRetries('/429-bare') })),
  'no answer': row(failed('socket hang up', headGet('/no-answer')),
    ...differs('V1', { code: 'EXTERNAL_URL_TIMEOUT', message: `${FINDING}no answer within 250 ms from <site>` })),
  'connection closed': row(failed('socket hang up', headGet('/hang-up')),
    reworded('ECONNRESET <site> (socket hang up)')),
  'connection reset': row(failed('read ECONNRESET', headGet('/reset')),
    reworded('read ECONNRESET <site>')),
  'connection refused': row(failed('connect ECONNREFUSED 127.0.0.1:1', [])),
  'bad certificate': rowPerNode(failed(SELF_SIGNED, []), SELF_SIGNED_WITH_ADVICE,
    reworded(TLS_REFUSED)),
  'cut body': row(broken('never settled', null, headGet('/cut-body')),
    ...differs('V5', { outcome: 'answered', alive: true, status: 200, cached: true })),
  'bad gzip': row(failed('incorrect header check', headGet('/bad-gzip')),
    ...differs('V5', { ...nowAlive, cached: true })),
  'proxy, http link': row(alive(200, ['proxy HEAD http://page.invalid/x'])),
  'proxy, https link': rowPerNode(failed(SELF_SIGNED, times(2, ['proxy CONNECT page.invalid:443'])), SELF_SIGNED_WITH_ADVICE,
    reworded(TLS_REFUSED)),
  'proxy refuses CONNECT with 403': row(dead(403, times(2, ['proxy CONNECT refused.invalid:443'])),
    ...differs('V10', { status: 0, code: 'EXTERNAL_URL_ERROR', message: `${FINDING}proxy failed: <proxy> refused with status 403`, cached: false })),
  'proxy refuses an http link with 403': row(dead(403, ['proxy HEAD http://refused.invalid/x', 'proxy GET http://refused.invalid/x']), saysStatus(403),
    ...differs('V11', { cached: false })),
  'proxy is down': row(failed('connect ECONNREFUSED 127.0.0.1:1', []),
    reworded('proxy failed: connect ECONNREFUSED 127.0.0.1:1')),
  'proxy setting is malformed': row(failed('Unsupported protocol for proxy URL: bogus://reader:proxy-pw@127.0.0.1:1', []),
    reworded("proxy failed: the proxy setting's scheme is not supported")),
  'NO_PROXY names the host': row(alive(200, ['HEAD /open'])),
  'login, never asked for': row(alive(200, ['HEAD /open'])),
  'login, Basic challenge': row(alive(200, ['HEAD /basic', 'HEAD /basic [Basic login]'])),
  'login, Digest challenge': row(alive(200, ['HEAD /digest', 'HEAD /digest [Digest login]']), saysStatus(401),
    ...differs('V9', { alive: false, status: 401, code: 'EXTERNAL_URL_DEAD', requests: headGet('/digest') }),
    ...differs('V11', { cached: false })),
  'encoded slash': row(dead(404, headGet('/a/b')),
    ...differs('V2', { ...nowAlive, requests: ['HEAD /a%2Fb'] })),
  'encoded hash': row(dead(404, headGet('/a')),
    ...differs('V2', { ...nowAlive, requests: ['HEAD /a%23b'] })),
  'encoded question mark': row(dead(404, headGet('/a?b')),
    ...differs('V2', { ...nowAlive, requests: ['HEAD /a%3Fb'] })),
  'encoded space': row(alive(200, ['HEAD /a%20b'])),
  'encoded accent': row(alive(200, ['HEAD /caf%C3%A9'])),
  'encoded ampersand in the query': row(dead(404, headGet('/q?x=a&b')),
    ...differs('V2', { ...nowAlive, requests: ['HEAD /q?x=a%26b'] })),
  'closing parenthesis': row(dead(404, headGet('/a')),
    ...differs('V2', { ...nowAlive, requests: ['HEAD /a)b'] })),
  'balanced parentheses': row(alive(200, ['HEAD /a(b)c'])),
  'bare space': row(dead(404, headGet('/a')),
    ...differs('V2', { ...nowAlive, requests: ['HEAD /a%20b'] })),
  'bare percent': row(broken('rejected', 'URI malformed', []),
    ...differs('V3', { outcome: 'answered', alive: true, status: 200, message: null, requests: ['HEAD /100%'], cached: true })),
  'escape that is not UTF-8': row(broken('rejected', 'URI malformed', []),
    ...differs('V3', { outcome: 'answered', alive: true, status: 200, message: null, requests: ['HEAD /%E9'], cached: true })),
  'host that does not parse': row(broken('rejected', 'Invalid URL', []),
    ...differs('V3', nowFailed('not a valid URL'))),
  'no scheme': row(broken('rejected', 'Invalid URL', []),
    ...differs('V3', nowFailed(TLS_REFUSED))),
  fragment: row(alive(200, ['HEAD /open'])),
};
