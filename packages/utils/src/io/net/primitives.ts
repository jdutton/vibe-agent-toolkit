/**
 * The network primitive: the one place VAT makes an HTTP request. Every request is counted before it
 * is made and timed on its own ({@link performAtNetwork}): each redirect, each retry of a 429 and
 * the answer to a login challenge. What a hop is and what it may carry is decided in `policy.ts`.
 *
 * Each request has connections of its own, closed before {@link fetch} answers, whatever it answers.
 * One can be left: a connection a SOCKS agent is still opening hears no signal. It is closed once it is
 * made, or fails when the time to connect runs out, and until then keeps the process alive. An unwanted
 * body is not read: its connection is closed once the headers are in.
 *
 * The URL that was checked is the only authority on where a request goes. The proxy library parses the
 * request's path again, against the `Host` header, in three places, and a path such as `//other.test/x`
 * is another host to it. So it is given a whole URL as the path, which reads the same against
 * anything; the path a server is asked for is put in once the route is known, before anything is sent.
 * For https that URL is only the origin: a PAC file's script is shown it, and is no party to the rest.
 * One request keeps the whole URL though no proxy forwards it: a plain http one whose PAC file named a
 * forwarding proxy that failed, then another way. The library wrote it for the first, and nothing public
 * takes that back.
 *
 * `node:http` and `node:https` are looked up at call time on their default objects, so a test's
 * double is seen. They, `node:tls` and the proxy library are loaded by the first request, never with
 * this module, which nearly every command loads: loading TLS makes Node load its root certificates on
 * another thread. `node:https` needs TLS; an `import` of `node:http` loads it too, because a namespace
 * reads every export and `http.WebSocket` is a getter that does. So a relative `NODE_EXTRA_CA_CERTS`
 * is looked for in the directory the process is in at its first request, not where it started.
 *
 * TLS checks are Node's own: VAT has no setting that turns them off, and Node's
 * `NODE_TLS_REJECT_UNAUTHORIZED` still applies.
 */

import type { ClientRequest, IncomingMessage } from 'node:http';
import type nodeHttp from 'node:http';
import type nodeHttps from 'node:https';
import type { Socket } from 'node:net';
import type nodeTls from 'node:tls';

import type * as ProxyLibrary from 'proxy-agent';

import { countIo } from '../../work-counters.js';
import { performAtNetwork } from '../place/primitives.js';
import type { IoPurpose } from '../place/purposes.js';

import {
  type Answer,
  connectionFailure,
  encodedBody,
  endpointOf,
  firstHop,
  headersOf,
  type Hop,
  hostClassOf,
  misread,
  NetError,
  type NextHop,
  nextHop,
  NO_REQUEST_MADE,
  notSent,
  onlyHop,
  type Progress,
  type ProxyRoute,
  proxyRefused,
  proxyRouteOf,
  type Reached,
  type Retry429,
  switchedProtocol,
  timedOut,
  writtenEarly,
} from './policy.js';

/** What a request is made with, loaded by the first one ({@link loadLibraries}). */
interface Libraries {
  readonly proxy: typeof ProxyLibrary;
  readonly http: typeof nodeHttp;
  readonly https: typeof nodeHttps;
  readonly tls: typeof nodeTls;
}

/** The bounds on a body that is read. */
interface BodyBounds {
  readonly maxBytes: number;
  /** The longest wait for the next bytes. */
  readonly idleMs: number;
  /** The longest the whole body may take, from its headers; `null` for one that may take as long as it keeps coming. */
  readonly totalMs: number | null;
}

/** What every request states: there is no default. */
interface RequestBounds {
  readonly userAgent: string;
  /** Sent to the URL's own origin only. Every value is treated as a secret. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Per request: the time to connect, a proxy's tunnel and TLS included. A PAC file's script runs on
   * this thread, so one that never returns is ended by neither this nor any other bound, nor by `signal`.
   */
  readonly connectTimeoutMs: number;
  /** Per request: from the connection to the headers. Each piece of the content that is accepted starts it again. */
  readonly responseTimeoutMs: number;
  /** `discard` closes the connection once the headers are in. */
  readonly body: 'discard' | BodyBounds;
  readonly signal?: AbortSignal;
}

/** One that changes nothing at the server: redirects and retries are followed. */
export interface NetReadRequest extends RequestBounds {
  readonly method: 'HEAD' | 'GET';
  /** One redirect more fails. */
  readonly maxRedirects: number;
  /** Omitted, a 429 is an answer like any other. */
  readonly retry429?: Retry429;
}

/**
 * One that may change something there: it is made exactly once. A redirect, a 429 and a login
 * challenge are answers like any other, so its headers and content reach the URL's own origin alone,
 * and a login in the URL is not sent.
 */
interface WriteRequest extends RequestBounds {
  readonly method: 'POST' | 'DELETE';
  /** Sent as it is, and not to be changed until the call ends; `null` sends none. */
  readonly content: Uint8Array | null;
  /**
   * Through the proxy the environment names, or to the server itself whatever it names. A proxy is sent
   * all of a plain http request, headers too: one that carries a key over it goes `direct`.
   */
  readonly route: 'environment' | 'direct';
}

export type NetRequest = NetReadRequest | WriteRequest;

const isWrite = (request: NetRequest): request is WriteRequest => request.method === 'POST' || request.method === 'DELETE';

/** How much content is handed over at a time: what {@link NetError.contentSent} counts by. */
const PIECE_BYTES = 65_536;

/** The last answer: any status, a 404 or a 500 included. */
export interface NetResponse extends Answer {
  /**
   * Whether any request of the call was answered by a proxy that answers in the target's place, as one
   * does for plain http, whether the environment or a PAC file named it. Then a refusal may be the
   * proxy's own, or that of a page the proxy redirected to, and nothing here can tell.
   */
  readonly forwarded: boolean;
  /**
   * `null` when it was discarded, or when an answer outside 2xx has an encoded one: its status is what
   * it says, and nothing here decodes a `content-encoding`. Empty for `HEAD`.
   */
  readonly body: Uint8Array | null;
}

/** One request's end: what to ask next, or the answer. */
type Exchanged = { readonly next: NextHop; readonly status: number; readonly forwarded: boolean } | { readonly next: null; readonly response: NetResponse };

const aborted = (progress: Progress): NetError => new NetError('NET_ABORTED', 'the request was aborted', progress);

const isSuccess = (status: number): boolean => status >= 200 && status < 300;

/** One timer: setting it again replaces what it waits for. */
class Deadline {
  #timer: NodeJS.Timeout | undefined;

  set(ms: number, expired: () => void): void {
    this.clear();
    this.#timer = setTimeout(expired, ms);
  }

  clear(): void {
    clearTimeout(this.#timer);
  }
}

/** A message's headers, a repeated one joined as HTTP joins it. */
function plainHeaders(message: IncomingMessage): Record<string, string> {
  return Object.fromEntries(
    Object.entries(message.headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, Array.isArray(value) ? value.join(', ') : value]])),
  );
}

/**
 * Let a request take `socket` though bytes wait on it unread. Node 22.24.0, 24.24.0 and 26.15.0 began to ask
 * that of every open connection a request takes, and to end the request with "socket hang up" when there are
 * some (https://github.com/nodejs/node/issues/68144). It is meant for a connection used before, which none here
 * is. On one just opened they are the server's half of the TLS handshake, or its session tickets, so waiting for
 * the handshake to end is not enough. On plain http they can be an answer sent early, by a peer that could
 * give the same answer a moment later. The question is put to a Node internal, also for TLS over `socket`, and
 * nothing public changes the answer short of wrapping every connection the proxy library makes in a stream.
 *
 * Delete it once no supported Node asks this of a new connection: the test of every route says so.
 */
function allowUnreadBytes(socket: Socket): void {
  const { _handle: handle } = socket as Socket & { readonly _handle?: { hasPendingRead?: () => boolean } | null };
  if (typeof handle?.hasPendingRead === 'function') handle.hasPendingRead = () => false;
}

/** One request and its answer, on connections of its own. */
class Exchange {
  readonly #hop: Hop;
  readonly #request: NetRequest;
  readonly #libraries: Libraries;
  /** The URL the proxy library is given to read: all of it for plain http, which a proxy is asked for; the origin alone for https. */
  readonly #shown: string;
  /** Closes every connection opened for this request, one a proxy agent has not handed over yet included, unless it is a SOCKS agent's. */
  readonly #connections = new AbortController();
  /** Settled by whichever comes first, the answer or a failure: what follows is only what closing causes. */
  readonly #ended = Promise.withResolvers<Exchanged>();
  readonly #waiting = new Deadline();
  readonly #wholeBody = new Deadline();
  #proxy: ProxyRoute | null = null;
  /** Whether the connection is made to a proxy that asks the target itself, rather than through one. */
  #forwarding = false;
  /** Whether there is a connection to send the request on, a proxy's tunnel included. */
  #routed = false;
  /** Why the target could not be reached, when the last thing a PAC file said to try was to go there directly. */
  #direct: { readonly error: unknown } | null = null;
  #connected = false;
  /** See {@link NetError.contentSent}. */
  #contentSent: number | null = null;
  /** The answer's status, once there is one. */
  #status: number | null = null;

  constructor(hop: Hop, request: NetRequest, libraries: Libraries) {
    this.#hop = hop;
    this.#libraries = libraries;
    this.#request = request;
    this.#shown = hop.url.protocol === 'https:' ? `${hop.url.origin}/` : hop.url.href;
  }

  async run(): Promise<Exchanged> {
    const { signal } = this.#request;
    const cancel = (): void => this.#ended.reject(aborted(NO_REQUEST_MADE));
    signal?.addEventListener('abort', cancel, { once: true });
    const agent = this.#agent();
    let sent: ClientRequest | undefined;
    try {
      sent = this.#send(agent);
      return await this.#ended.promise;
    } catch (error: unknown) {
      if (!(error instanceof NetError)) throw error;
      throw new NetError(error.code, error.message, { contentSent: this.#contentSent, status: this.#status });
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.#waiting.clear();
      this.#wholeBody.clear();
      sent?.destroy();
      this.#connections.abort();
      agent.destroy();
    }
  }

  #reached(): Reached {
    const atProxy = this.#direct === null && (this.#forwarding || !this.#routed);
    return { target: this.#hop.url, proxy: atProxy ? this.#proxy : null, connected: this.#connected };
  }

  readonly #fail = (error: unknown): void => this.#ended.reject(connectionFailure(this.#direct === null ? error : this.#direct.error, this.#reached()));

  #allow(timer: Deadline, waitedFor: Parameters<typeof timedOut>[0], ms: number): void {
    timer.set(ms, () => this.#ended.reject(timedOut(waitedFor, ms, this.#reached())));
  }

  /** The agent that picks a proxy from the environment, or none, as the library does, and says which it picked. */
  #agent(): ProxyLibrary.ProxyAgent {
    const { url } = this.#hop;
    const { proxy: library } = this.#libraries;
    const request = this.#request;
    const direct = isWrite(request) && request.route === 'direct';
    // Without `keepAlive` the request says `Connection: close`, and some servers then cut a long body short.
    const options = { signal: this.#connections.signal, keepAlive: true };
    const agent = new library.ProxyAgent(options);
    // Said, not left to the library, which otherwise reads it off a stack trace.
    agent.protocol = url.protocol;
    const settingFor = agent.getProxyForUrl;
    agent.getProxyForUrl = async (read, sent) => {
      if (read !== this.#shown) throw misread(url);
      const setting = direct ? '' : await settingFor(read, sent);
      if (setting === '') return setting;
      this.#proxy = proxyRouteOf(setting, Object.keys(library.proxies));
      if (this.#proxy.needsTimeout) agent.connectOpts = { ...options, timeout: request.connectTimeoutMs };
      return setting;
    };
    return agent;
  }

  #send(agent: ProxyLibrary.ProxyAgent): ClientRequest {
    const { url } = this.#hop;
    const secure = url.protocol === 'https:';
    const defaultPort = secure ? 443 : 80;
    // An IPv6 address is bracketed in a URL and bare in a connection.
    const host = url.hostname.replaceAll(/[[\]]/gu, '');
    try {
      const sent = (secure ? this.#libraries.https : this.#libraries.http).request({
        method: this.#request.method,
        protocol: url.protocol,
        host,
        port: url.port === '' ? defaultPort : Number(url.port),
        defaultPort,
        // For the proxy library to read; {@link Exchange.#dispatch} puts in what the server is asked.
        path: this.#shown,
        headers: this.#headers(),
        agent,
        // Node's own check, told the host: through a tunnel to an address it is otherwise given the proxy's.
        checkServerIdentity: (_name: string, certificate: nodeTls.PeerCertificate) => this.#libraries.tls.checkServerIdentity(host, certificate),
      });
      this.#allow(this.#waiting, 'connection', this.#request.connectTimeoutMs);
      sent.on('error', this.#fail);
      this.#watchProxy(sent);
      sent.once('socket', (socket) => {
        this.#aim(sent);
        this.#watchConnection(socket, secure, () => this.#dispatch(sent));
      });
      sent.once('response', (message) => this.#take(message));
      // Without a listener Node closes the connection and says nothing.
      sent.once('upgrade', (message, socket: Socket) => {
        this.#status = message.statusCode ?? null;
        socket.destroy();
        this.#ended.reject(switchedProtocol(url));
      });
      return sent;
    } catch (error: unknown) {
      throw notSent(error, url);
    }
  }

  #headers(): Record<string, string> {
    const request = this.#request;
    const headers = headersOf(this.#hop, request.userAgent, request.body !== 'discard');
    return isWrite(request) && request.content !== null ? { ...headers, 'content-length': String(request.content.byteLength) } : headers;
  }

  /** Name what is asked for, now that the route is known: a proxy that forwards is asked for the whole URL, any other server for its path. */
  #aim(sent: ClientRequest): void {
    const { url } = this.#hop;
    const secure = url.protocol === 'https:';
    try {
      // Only plain http is ever forwarded: an https request sent this way would show the proxy its headers.
      if (this.#forwarding && (secure || sent.path !== url.href)) throw misread(url);
      // Its request line can no longer change. Plain http's is right as it is, with the whole URL.
      if (secure && sent.headersSent) throw writtenEarly(url);
      if (!this.#forwarding) sent.path = url.href.slice(url.origin.length);
    } catch (error: unknown) {
      this.#abandon(sent, error);
    }
  }

  /** End a request that could not be sent. At once: Node sends what is already written as soon as its event returns. */
  #abandon(sent: ClientRequest, error: unknown): void {
    this.#ended.reject(error instanceof NetError ? error : notSent(error, this.#hop.url));
    sent.destroy();
  }

  /** Send the request, now that there is a connection to its server: until here, nothing of it can have been. */
  #dispatch(sent: ClientRequest): void {
    if (sent.destroyed) return;
    const request = this.#request;
    this.#contentSent = 0;
    try {
      if (isWrite(request) && request.content !== null) this.#upload(sent, request.content);
      else sent.end();
    } catch (error: unknown) {
      if (!sent.headersSent) this.#contentSent = null;
      this.#abandon(sent, error);
    }
  }

  /** Hand over what is left of `content`, a piece at a time, each once the one before was accepted. */
  #upload(sent: ClientRequest, content: Uint8Array): void {
    const from = this.#contentSent ?? 0;
    if (from === content.byteLength) {
      sent.end();
      return;
    }
    const piece = content.subarray(from, from + PIECE_BYTES);
    // Before it is written: a failure must never count too few.
    this.#contentSent = from + piece.byteLength;
    sent.write(piece, (error) => {
      // A server that has refused does not want the rest. The answer's own bounds hold once it has come.
      if (error || (this.#status !== null && !isSuccess(this.#status))) return;
      if (this.#status === null) this.#allow(this.#waiting, 'answer', this.#request.responseTimeoutMs);
      this.#upload(sent, content);
    });
  }

  /** Follow what the proxy library says on the request. Its events carry the proxy's URL, password included: nothing of it is kept. */
  #watchProxy(sent: ClientRequest): void {
    sent.on('proxyConnect', ({ statusCode }: { readonly statusCode?: number }) => {
      // Only a tunnel's answer has a status. The library would replay a refused one as the target's.
      if (statusCode === undefined) this.#forwarding = true;
      else if (this.#proxy !== null && statusCode !== 200) this.#ended.reject(proxyRefused(this.#proxy, statusCode));
    });
    sent.on('proxy', ({ proxy, socket, error }: { readonly proxy: string; readonly socket?: Socket; readonly error?: unknown }) => {
      // Thrown into the library's walk through a PAC file's answers, which would otherwise go on to the next.
      if (error !== undefined && this.#connections.signal.aborted) throw aborted(NO_REQUEST_MADE);
      // Without a connection, it is one of a PAC file's answers that failed, and the next is tried.
      this.#direct = socket === undefined && proxy === 'DIRECT' ? { error } : null;
      if (socket === undefined) return;
      this.#routed = true;
      allowUnreadBytes(socket);
      // The library leaves this one with no error listener, and closing it raises one.
      socket.on('error', this.#fail);
      // A SOCKS agent hands it over however late, and the pool would keep it.
      if (this.#connections.signal.aborted) socket.destroy();
      // The bound on opening the tunnel is not one on what then goes through it.
      sent.once('socket', () => socket.setTimeout(0));
    });
  }

  #watchConnection(socket: Socket, secure: boolean, ready: () => void): void {
    // Heard here first: a SOCKS agent answers a failed handshake by destroying the request, which hides why.
    socket.on('error', this.#fail);
    const connected = (): void => {
      this.#connected = true;
      this.#allow(this.#waiting, 'answer', this.#request.responseTimeoutMs);
      ready();
    };
    if (secure) socket.once('secureConnect', connected);
    else if (socket.connecting) socket.once('connect', connected);
    else connected();
  }

  /** Take an answer, in the same step as its headers: a body nobody reads can be malformed, and must not be heard first. */
  #take(message: IncomingMessage): void {
    this.#waiting.clear();
    this.#status = message.statusCode ?? null;
    message.on('error', this.#fail);
    try {
      this.#settle(message);
    } catch (error: unknown) {
      this.#ended.reject(error);
    }
  }

  /** Decide what the answer asks for, and read its body when it is the last one and wanted. */
  #settle(message: IncomingMessage): void {
    const answer: Answer = { status: message.statusCode ?? 0, headers: plainHeaders(message) };
    // One that names no protocol is an answer like any other to Node.
    if (answer.status === 101) throw switchedProtocol(this.#hop.url);
    // A 407 from a proxy that forwards can only be its own.
    if (this.#proxy !== null && this.#forwarding && answer.status === 407) throw proxyRefused(this.#proxy, answer.status);
    const next = isWrite(this.#request) ? null : nextHop(this.#hop, answer, this.#request, Date.now());
    if (next !== null) {
      this.#ended.resolve({ next, status: answer.status, forwarded: this.#forwarding });
      return;
    }
    const end = (body: Uint8Array | null): void => this.#ended.resolve({ next, response: { ...answer, forwarded: this.#forwarding, body } });
    const bounds = this.#boundsFor(answer);
    if (bounds === null) end(null);
    else this.#read(message, bounds, end);
  }

  /** The bounds to read `answer`'s body under; `null` leaves it unread. An encoded one is never handed over as if it were plain. */
  #boundsFor(answer: Answer): BodyBounds | null {
    const { body, method } = this.#request;
    if (body === 'discard') return null;
    // Nothing is encoded in a body that is not there.
    const bodyless = method === 'HEAD' || answer.status === 204 || answer.headers['content-length'] === '0';
    const encoded = bodyless ? null : encodedBody(answer.headers, this.#hop.url);
    if (encoded === null) return body;
    // A failure's status matters more than its text, so it is not lost to the refusal.
    if (isSuccess(answer.status)) throw encoded;
    return null;
  }

  #read(message: IncomingMessage, { maxBytes, idleMs, totalMs }: BodyBounds, end: (body: Uint8Array) => void): void {
    const tooLarge = (): NetError => new NetError('NET_TOO_LARGE', `the body from ${endpointOf(this.#hop.url)} is larger than ${maxBytes} bytes`, NO_REQUEST_MADE);
    // An answer to HEAD declares the length of the body it leaves out.
    if (this.#request.method !== 'HEAD' && Number(message.headers['content-length']) > maxBytes) throw tooLarge();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (totalMs !== null) this.#allow(this.#wholeBody, 'whole body', totalMs);
    this.#allow(this.#waiting, 'body', idleMs);
    message.on('data', (chunk: Uint8Array) => {
      countIo('io.net.bytes', chunk.byteLength);
      size += chunk.byteLength;
      if (size > maxBytes) {
        message.pause();
        this.#ended.reject(tooLarge());
        return;
      }
      chunks.push(chunk);
      this.#allow(this.#waiting, 'body', idleMs);
    });
    message.once('end', () => end(new Uint8Array(Buffer.concat(chunks, size))));
  }
}

/** Wait `ms`, or until `signal` aborts: then the request before the wait is the last one, and `progress` is how far it got. */
async function pause(ms: number, signal: AbortSignal | undefined, progress: Progress): Promise<void> {
  // A signal that has already aborted raises no event.
  if (signal?.aborted === true) throw aborted(progress);
  if (ms === 0) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const cancel = (): void => reject(aborted(progress));
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** What the hops before one leave behind. */
interface Before {
  /** Whether a proxy answered one of them in its target's place. */
  readonly forwarded: boolean;
  /** How far the last of them got: what an abort before the next one says. */
  readonly progress: Progress;
}

/** Load what a request is made with: the first request of a process pays for it, and one that makes none does not. */
async function loadLibraries(): Promise<Libraries> {
  const [proxy, http, https, tls] = await Promise.all([import('proxy-agent'), import('node:http'), import('node:https'), import('node:tls')]);
  return { proxy, http: http.default, https: https.default, tls: tls.default };
}

/** Make `hop`, then what its answer asks for. Each hop uses up a redirect, a retry or the one login, so it ends. */
async function follow(purpose: IoPurpose, hop: Hop, request: NetRequest, libraries: Libraries, before: Before): Promise<NetResponse> {
  if (request.signal?.aborted === true) throw aborted(before.progress);
  const exchanged = await performAtNetwork('fetch', purpose, hostClassOf(hop.url), async () => await new Exchange(hop, request, libraries).run());
  if (exchanged.next === null) return { ...exchanged.response, forwarded: before.forwarded || exchanged.response.forwarded };
  if (exchanged.next.redirected) countIo('io.net.redirects', 1);
  // Only a read is asked again, and it has no content.
  const progress = { contentSent: 0, status: exchanged.status };
  await pause(exchanged.next.waitMs, request.signal, progress);
  return await follow(purpose, exchanged.next.hop, request, libraries, { forwarded: before.forwarded || exchanged.forwarded, progress });
}

/**
 * Make one HTTP request, through the proxy the environment names (`HTTP_PROXY`, `HTTPS_PROXY`,
 * `ALL_PROXY`, `NO_PROXY`), unless a write states `direct`. A `GET` or `HEAD` follows redirects. The method is kept across them; caller
 * headers and a login in the URL are not kept across origins. A login is sent only once its origin
 * answers 401 asking for Basic. A redirect with no `Location`, or to the same URL, is the answer.
 *
 * A `POST` or `DELETE` is one request, whatever it is answered. When it fails, the error's `contentSent`
 * is `null` only if the server cannot have acted on it, and `status` is what it had answered by then.
 *
 * @param purpose - Why the request is made
 * @param url - An absolute http or https URL; its fragment is not sent
 * @returns The last answer, whatever its status
 * @throws NetError for everything else, by `code`; it carries no URL, header, login, content or foreign error
 */
export async function fetch(purpose: IoPurpose, url: string, request: NetRequest): Promise<NetResponse> {
  const hop = (isWrite(request) ? onlyHop : firstHop)(url, request.headers ?? {});
  return await follow(purpose, hop, request, await loadLibraries(), { forwarded: false, progress: NO_REQUEST_MADE });
}
