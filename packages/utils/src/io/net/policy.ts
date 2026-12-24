/**
 * The pure half of the network primitive (`primitives.ts` makes the calls): what the next hop is
 * and what it may carry, how long a refused request waits, and what a failure is called.
 *
 * Three rules hold every secret in:
 * - {@link NetError}'s text is composed here, from a system error's `code` and `syscall` and a host
 *   and port. A foreign error's message can quote a header, a URL or a proxy's password, so it is never
 *   quoted, attached or rethrown, unless it is one of {@link HANG_UPS} to the letter.
 * - Every caller header and a login in the URL belong to the first URL's origin. A hop to another
 *   scheme, host or port drops them, and nothing gives them back.
 * - A login in a `Location` is the server's text, not the caller's: it is never sent.
 */

import { VatError } from '../../errors/vat-error.js';

/** What failed. `status` answers are not failures: a 404 is an answer. */
export type NetErrorCode =
  /** The caller's `signal` ended it. */
  | 'NET_ABORTED'
  /** Not an absolute http or https URL. */
  | 'NET_BAD_URL'
  /** The body is compressed, though it was asked for as it is: nothing here decodes one. */
  | 'NET_ENCODED'
  /** The connection was refused, reset or never made, or the answer was not HTTP. */
  | 'NET_FAILED'
  /** The proxy setting is unusable, or the proxy failed or refused: nothing is known of the target. */
  | 'NET_PROXY'
  /** Too many redirects, or one to something that is not an http or https URL. */
  | 'NET_REDIRECT'
  /** No connection, no answer or no more body in the time allowed. */
  | 'NET_TIMEOUT'
  /** The target's certificate or TLS handshake was refused. */
  | 'NET_TLS'
  /** The body is larger than the caller allows. */
  | 'NET_TOO_LARGE';

/** How far the last request a call made had got when it failed. */
export interface Progress {
  /**
   * How many bytes of its content were handed over to be sent; `null` when nothing of the request was,
   * its headers included. Never too few: only `null` says the server cannot have acted on it.
   */
  readonly contentSent: number | null;
  /** The status it was answered with, when that came before the failure. */
  readonly status: number | null;
}

/** Of a failure no request came before. Whoever makes one adds how far it got to every failure raised meanwhile. */
export const NO_REQUEST_MADE: Progress = { contentSent: null, status: null };

/** Every failure of a request. Its message names a code, a host and a port, and never a URL, a header or a login. */
export class NetError extends VatError implements Progress {
  override readonly code: NetErrorCode;
  readonly contentSent: number | null;
  readonly status: number | null;

  constructor(code: NetErrorCode, message: string, progress: Progress) {
    super(code, message);
    this.code = code;
    this.contentSent = progress.contentSent;
    this.status = progress.status;
  }
}

/** Which counter a request's host moves: this machine, or anywhere else. */
export type HostClass = 'loopback' | 'remote';

/** As the URL parser spells them: an IPv4 address in four parts, one mapped into IPv6 in hex. */
const LOOPBACK_ADDRESS = /^(?:127\.\d+\.\d+\.\d+|\[::1\]|\[::ffff:7f.*\])$/u;
const LOOPBACK_NAME = /(?:^|\.)localhost\.?$/u;

/** The class of `url`'s host as written: no name is looked up, so a name that resolves to 127.0.0.1 is remote. */
export function hostClassOf(url: URL): HostClass {
  return LOOPBACK_ADDRESS.test(url.hostname) || LOOPBACK_NAME.test(url.hostname) ? 'loopback' : 'remote';
}

/** One request to make, and what the requests before it used up. */
export interface Hop {
  /** Carries no login and no fragment. */
  readonly url: URL;
  /** The caller's headers, names in lower case; none once a hop left their origin. */
  readonly headers: Readonly<Record<string, string>>;
  /** The `Authorization` value the URL's login makes; `null` without one, or once a hop left its origin. */
  readonly login: string | null;
  /** Whether this origin asked for the login, so it is sent. */
  readonly challenged: boolean;
  readonly redirects: number;
  readonly retries: number;
}

/** How often a 429 is asked again, and how long to wait when it does not say. */
export interface Retry429 {
  readonly times: number;
  /** Omitted, a 429 with no usable `Retry-After` is the answer. */
  readonly withoutHeaderMs?: number;
}

/** What bounds the hops one call makes. */
export interface HopLimits {
  readonly maxRedirects: number;
  readonly retry429?: Retry429;
}

/** An answer's status and headers. */
export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** The hop an answer asks for, after `waitMs`. */
export interface NextHop {
  readonly hop: Hop;
  readonly waitMs: number;
  readonly redirected: boolean;
}

const isHttp = (url: URL): boolean => url.protocol === 'http:' || url.protocol === 'https:';

/** The bytes a login's part stands for, one character each; a `%` that encodes nothing stays (`decodeURIComponent` throws for it). */
function loginBytes(text: string): string {
  return text.replaceAll(/%[\da-f]{2}/giu, (hex) => String.fromCodePoint(Number.parseInt(hex.slice(1), 16)));
}

/** The Basic `Authorization` value of `url`'s login, or `null` when it has none. */
function basicLoginOf(url: URL): string | null {
  if (url.username === '' && url.password === '') return null;
  const login = [url.username, url.password].map((part) => loginBytes(part)).join(':');
  return `Basic ${Buffer.from(login, 'latin1').toString('base64')}`;
}

/** `url` without its login and its fragment, neither of which is ever part of a request. */
function bare(url: URL): URL {
  const target = new URL(url);
  target.username = '';
  target.password = '';
  target.hash = '';
  return target;
}

/**
 * The headers no caller can set. Only the URL says where a request goes, and Node takes the name TLS
 * asks for from `Host`, as a proxy may take the target. `Expect` makes Node write the request before
 * its route is known. `Trailer` announces what follows a body, and no request here has one.
 */
const REFUSED_HEADERS: Readonly<Record<string, string>> = { host: 'a Host', expect: 'an Expect', trailer: 'a Trailer' };

/** Those no caller can set on content either: told another length than it has, a server would take the rest for a second request. */
const REFUSED_WITH_CONTENT: Readonly<Record<string, string>> = { 'content-length': 'a Content-Length', 'transfer-encoding': 'a Transfer-Encoding' };

/** @throws NetError `NET_FAILED` when `headers`, named in lower case, hold one of `refused` */
function refuseHeaders(url: URL, headers: Readonly<Record<string, string>>, refused: Readonly<Record<string, string>>): void {
  const named = Object.entries(refused).find(([name]) => Object.hasOwn(headers, name));
  if (named !== undefined) throw new NetError('NET_FAILED', `request to ${endpointOf(url)} not sent: ${named[1]} header cannot be set`, NO_REQUEST_MADE);
}

/**
 * The first request of a call.
 *
 * @param url - As the caller wrote it
 * @param headers - The caller's; an `Authorization` among them is used instead of a login in the URL
 * @throws NetError `NET_BAD_URL`, or `NET_FAILED` for a `Host`, `Expect` or `Trailer` among the headers
 */
export function firstHop(url: string, headers: Readonly<Record<string, string>>): Hop {
  const written = URL.parse(url);
  if (written === null) throw new NetError('NET_BAD_URL', 'not a valid URL', NO_REQUEST_MADE);
  if (!isHttp(written)) throw new NetError('NET_BAD_URL', 'not an http or https URL', NO_REQUEST_MADE);
  const own = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  refuseHeaders(written, own, REFUSED_HEADERS);
  return {
    url: bare(written),
    headers: own,
    login: Object.hasOwn(own, 'authorization') ? null : basicLoginOf(written),
    challenged: false,
    redirects: 0,
    retries: 0,
  };
}

/** The only request of a write: {@link firstHop}, with the headers refused that say where its content ends. */
export function onlyHop(url: string, headers: Readonly<Record<string, string>>): Hop {
  const hop = firstHop(url, headers);
  refuseHeaders(hop.url, hop.headers, REFUSED_WITH_CONTENT);
  return hop;
}

/**
 * The headers one hop sends.
 *
 * @param reading - Whether the body is wanted: then it is asked for unencoded, as nothing here decodes it
 */
export function headersOf(hop: Hop, userAgent: string, reading: boolean): Record<string, string> {
  return {
    accept: '*/*',
    'user-agent': userAgent,
    ...(reading ? { 'accept-encoding': 'identity' } : {}),
    ...hop.headers,
    ...(hop.challenged && hop.login !== null ? { authorization: hop.login } : {}),
  };
}

/** The least wait before asking again: `Retry-After: 0`, or a date already past, is no leave to hammer. */
const MIN_RETRY_MS = 250;
/** The longest wait: a server that asks for more has given its answer. */
const MAX_RETRY_MS = 60_000;

/**
 * How long a `Retry-After` asks to wait, given as seconds or as a date.
 *
 * @param value - The header
 * @param nowMs - The time a date is read against
 * @returns Milliseconds, never fewer than {@link MIN_RETRY_MS} and with no upper bound; `null` when it says nothing usable
 */
export function retryAfterMs(value: string | undefined, nowMs: number): number | null {
  const text = value?.trim() ?? '';
  if (/^\d+$/u.test(text)) return Math.max(MIN_RETRY_MS, Number(text) * 1000);
  // `Date.parse` reads `-5` as a year: a real HTTP date names its month.
  const at = /[a-z]/iu.test(text) ? Date.parse(text) : Number.NaN;
  return Number.isNaN(at) ? null : Math.max(MIN_RETRY_MS, at - nowMs);
}

/** How long to wait before asking again after a 429, or `null` when it is the answer. */
function retryWaitMs(hop: Hop, answer: Answer, retry: Retry429 | undefined, nowMs: number): number | null {
  if (answer.status !== 429 || retry === undefined || hop.retries >= retry.times) return null;
  const asked = retryAfterMs(answer.headers['retry-after'], nowMs);
  if (asked === null) return retry.withoutHeaderMs ?? null;
  return asked > MAX_RETRY_MS ? null : asked;
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Whether a `WWW-Authenticate` offers Basic, alone or among others. */
const OFFERS_BASIC = /(?:^|,)\s*basic(?:[\s,]|$)/iu;

/** The hop a redirect asks for; `null` when it names nowhere new. */
function redirectedHop(hop: Hop, answer: Answer, maxRedirects: number): Hop | null {
  const location = answer.headers['location'];
  if (!REDIRECTS.has(answer.status) || location === undefined || location === '' || location === hop.url.href) return null;
  if (hop.redirects >= maxRedirects) throw new NetError('NET_REDIRECT', `too many redirects (more than ${maxRedirects})`, NO_REQUEST_MADE);
  // Node hands header bytes over as one character each. Escaped, they reach the server as it wrote them, in UTF-8 or not.
  const written = location.replaceAll(/[\u0080-\u00FF]/gu, (byte) => `%${Buffer.from(byte, 'latin1').toString('hex').toUpperCase()}`);
  const target = URL.parse(written, hop.url.href);
  if (target === null) throw new NetError('NET_REDIRECT', 'redirected to something that is not a URL', NO_REQUEST_MADE);
  if (!isHttp(target)) throw new NetError('NET_REDIRECT', 'redirected to a URL that is not http or https', NO_REQUEST_MADE);
  const kept = target.origin === hop.url.origin ? hop : { headers: {}, login: null, challenged: false };
  return { url: bare(target), headers: kept.headers, login: kept.login, challenged: kept.challenged, redirects: hop.redirects + 1, retries: hop.retries };
}

/**
 * What an answer asks for next.
 *
 * @param nowMs - The time a `Retry-After` date is read against
 * @returns The next hop, or `null` when this is the answer
 * @throws NetError `NET_REDIRECT`
 */
export function nextHop(hop: Hop, answer: Answer, limits: HopLimits, nowMs: number): NextHop | null {
  if (answer.status === 401 && hop.login !== null && !hop.challenged && OFFERS_BASIC.test(answer.headers['www-authenticate'] ?? '')) {
    return { hop: { ...hop, challenged: true }, waitMs: 0, redirected: false };
  }
  const waitMs = retryWaitMs(hop, answer, limits.retry429, nowMs);
  if (waitMs !== null) return { hop: { ...hop, retries: hop.retries + 1 }, waitMs, redirected: false };
  const redirected = redirectedHop(hop, answer, limits.maxRedirects);
  return redirected === null ? null : { hop: redirected, waitMs: 0, redirected: true };
}

/** `url`'s host and port, the port always named. */
export function endpointOf(url: URL): string {
  const port = url.port === '' ? { 'http:': '80', 'https:': '443' }[url.protocol] : url.port;
  return port === undefined ? url.hostname : `${url.hostname}:${port}`;
}

/** The registered content codings: any other text is the server's own, and is not repeated. */
const CONTENT_CODINGS: ReadonlySet<string> = new Set(
  ['aes128gcm', 'br', 'compress', 'dcb', 'dcz', 'deflate', 'exi', 'gzip', 'pack200-gzip', 'x-compress', 'x-gzip', 'zstd'],
);

/**
 * Why a body from `url` cannot be read as it is: its `content-encoding` is anything but `identity`.
 *
 * @param headers - The answer's
 * @returns The refusal, or `null` when the body is what it seems
 */
export function encodedBody(headers: Answer['headers'], url: URL): NetError | null {
  const codings = (headers['content-encoding'] ?? '')
    .split(',')
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== '' && coding !== 'identity');
  if (codings.length === 0) return null;
  const named = codings.every((coding) => CONTENT_CODINGS.has(coding)) ? ` (${codings.join(', ')})` : '';
  return new NetError('NET_ENCODED', `the body from ${endpointOf(url)} is encoded${named}`, NO_REQUEST_MADE);
}

/** The proxy one hop goes through. */
export interface ProxyRoute {
  /** What a failure calls it. */
  readonly name: string;
  /** Whether the target's name is looked up on this machine before the proxy is reached (`socks4`, `socks5`). */
  readonly looksUpTarget: boolean;
  /** Whether its agent opens connections no abort signal reaches (SOCKS, and a PAC file naming one). */
  readonly needsTimeout: boolean;
}

/** What a proxy is called when its setting cannot be trusted to hold a host where a host belongs. */
const UNNAMED_PROXY = 'the configured proxy';

/**
 * The route a proxy setting names. An unencoded `/`, `?` or `#` in the password moves the end of the
 * host, so the text before it (the user, and digits of the password) reads as host and port: only a
 * setting with nothing after its port has its host named. A PAC setting's host serves the file and is
 * not the proxy.
 *
 * @param setting - The proxy setting, not empty
 * @param schemes - The schemes the proxy library supports
 * @throws NetError `NET_PROXY`, quoting nothing of the setting
 */
export function proxyRouteOf(setting: string, schemes: readonly string[]): ProxyRoute {
  const proxy = URL.parse(setting);
  if (proxy === null) throw new NetError('NET_PROXY', 'proxy failed: the proxy setting is not a URL', NO_REQUEST_MADE);
  const scheme = proxy.protocol.slice(0, -1);
  if (!schemes.includes(scheme)) throw new NetError('NET_PROXY', "proxy failed: the proxy setting's scheme is not supported", NO_REQUEST_MADE);
  const ends = !scheme.startsWith('pac+') && ['', '/'].includes(proxy.pathname) && proxy.search === '' && proxy.hash === '' && !setting.includes('#') && !setting.includes('?');
  return {
    name: ends && proxy.hostname !== '' ? endpointOf(proxy) : UNNAMED_PROXY,
    looksUpTarget: scheme === 'socks4' || scheme === 'socks5',
    needsTimeout: !isHttp(proxy),
  };
}

/** The refusal of a proxy that answered `status` for itself; what is no status came from a server that does not speak HTTP. */
export function proxyRefused(proxy: ProxyRoute, status: number): NetError {
  if (!(status >= 100 && status <= 999)) return new NetError('NET_PROXY', `proxy failed: ${proxy.name} did not answer with HTTP`, NO_REQUEST_MADE);
  return new NetError('NET_PROXY', `proxy failed: ${proxy.name} refused with status ${status}`, NO_REQUEST_MADE);
}

/** How far a hop had got when it failed. */
export interface Reached {
  readonly target: URL;
  /** The proxy the failing connection was to; `null` when it was to the target, directly or through a tunnel. */
  readonly proxy: ProxyRoute | null;
  /** Whether the connection was ready for a request, its TLS handshake included. */
  readonly connected: boolean;
}

/** The failure of a wait that ran out. */
export function timedOut(waitedFor: 'connection' | 'answer' | 'body' | 'whole body', ms: number, { target, proxy }: Reached): NetError {
  if (waitedFor === 'whole body') return new NetError('NET_TIMEOUT', `the whole body did not come within ${ms} ms from ${endpointOf(target)}`, NO_REQUEST_MADE);
  const wait = `no ${waitedFor} within ${ms} ms`;
  // A proxy that connected and then went quiet is waiting for the target.
  if (proxy !== null && waitedFor === 'connection') return new NetError('NET_PROXY', `proxy failed: ${wait} from ${proxy.name}`, NO_REQUEST_MADE);
  return new NetError('NET_TIMEOUT', `${wait} from ${endpointOf(target)}`, NO_REQUEST_MADE);
}

/** A system error's name (`ECONNREFUSED`) or a Node one (`ERR_TLS_CERT_ALTNAME_INVALID`). */
const CODE = /^[A-Z][A-Z\d_]+$/u;
const SYSCALL = /^[a-z]+$/u;
/** libuv's names have no underscore; OpenSSL's and Node's do. */
const ERRNO = /^E[A-Z\d]+$/u;
/** The system's own timeout, and Node's when every address of a name ran out of time. */
const TIMED_OUT = /(?:TIMEDOUT|_TIMEOUT)$/u;

/** What Node says of a connection that closed too soon. A reset by the system has a syscall instead (`read ECONNRESET`). */
const HANG_UPS: ReadonlySet<unknown> = new Set(['socket hang up', 'Client network socket disconnected before secure TLS connection was established']);

/** What is read off a foreign error: two fields, each only in the shape Node gives it, and a message that is one of {@link HANG_UPS}. */
function systemFieldsOf(error: unknown): { readonly code: string | null; readonly syscall: string | null; readonly hangUp: string | null } {
  // Node tries each address of a name in turn and then throws an AggregateError with an empty message: the first try says why.
  const inner: unknown = error instanceof AggregateError ? error.errors[0] : undefined;
  const { code, syscall, message } = Object(inner ?? error) as { readonly code?: unknown; readonly syscall?: unknown; readonly message?: unknown };
  return {
    code: typeof code === 'string' && CODE.test(code) ? code : null,
    syscall: typeof syscall === 'string' && SYSCALL.test(syscall) ? syscall : null,
    hangUp: typeof message === 'string' && HANG_UPS.has(message) ? message : null,
  };
}

/** Whether `code` is TLS's: by name, or any code of OpenSSL's (`CERT_HAS_EXPIRED`) before the handshake ended. */
function isTlsCode(code: string, { target, connected }: Reached): boolean {
  if (/^(?:EPROTO$|ERR_SSL_|ERR_TLS_)/u.test(code)) return true;
  return target.protocol === 'https:' && !connected && !ERRNO.test(code) && !code.startsWith('ERR_') && !code.startsWith('HPE_');
}

/**
 * The failure of a connection, named from what {@link systemFieldsOf} reads off the foreign error.
 *
 * @param error - What Node or the proxy library raised; one of ours is returned as it is
 * @param reached - How far the hop had got
 */
export function connectionFailure(error: unknown, reached: Reached): NetError {
  if (error instanceof NetError) return error;
  const { code, syscall, hangUp } = systemFieldsOf(error);
  const why = hangUp === null ? null : `(${hangUp})`;
  const said = (name: string): string => (code === null ? `connection to ${name} failed` : [syscall, code, name, why].filter((part) => part !== null).join(' '));
  // A SOCKS agent gives its proxy's own failures no code: a lookup that failed is the target's.
  const lookedUp = reached.proxy?.looksUpTarget === true && syscall === 'getaddrinfo';
  if (reached.proxy !== null && !lookedUp) return new NetError('NET_PROXY', `proxy failed: ${said(reached.proxy.name)}`, NO_REQUEST_MADE);
  if (code !== null && TIMED_OUT.test(code)) return new NetError('NET_TIMEOUT', said(endpointOf(reached.target)), NO_REQUEST_MADE);
  if (code !== null && isTlsCode(code, reached)) return new NetError('NET_TLS', `TLS failed (${code})`, NO_REQUEST_MADE);
  return new NetError('NET_FAILED', said(endpointOf(reached.target)), NO_REQUEST_MADE);
}

/** What Node says of a header whose name or value HTTP cannot carry. */
const BAD_HEADER = /^ERR_(?:INVALID_CHAR|INVALID_HTTP_TOKEN|HTTP_INVALID_HEADER_VALUE)$/u;

/** The failure of a request Node refused to send. A header it refused is not named: the name too is the caller's text. */
export function notSent(error: unknown, target: URL): NetError {
  const { code } = systemFieldsOf(error);
  const which = code !== null && BAD_HEADER.test(code) ? ': a header could not be sent' : '';
  const why = code === null ? '' : `${which} (${code})`;
  return new NetError('NET_FAILED', `request to ${endpointOf(target)} not sent${why}`, NO_REQUEST_MADE);
}

/** The failure of a request whose text was fixed while it still asked for something other than the page. */
export function writtenEarly(target: URL): NetError {
  return new NetError('NET_FAILED', `request to ${endpointOf(target)} not sent: it was written before its route was known`, NO_REQUEST_MADE);
}

/** The failure of a request answered with 101: what follows on the connection is not HTTP, and no answer comes. */
export function switchedProtocol(target: URL): NetError {
  return new NetError('NET_FAILED', `${endpointOf(target)} switched to another protocol (status 101)`, NO_REQUEST_MADE);
}

/** The failure of a request the proxy library was about to send somewhere other than `target`. */
export function misread(target: URL): NetError {
  return new NetError('NET_FAILED', `request to ${endpointOf(target)} not sent: the proxy library read another address from it`, NO_REQUEST_MADE);
}
