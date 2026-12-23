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
 * anything; the path a server is asked for is put in once the route is known, just before sending.
 * For https that URL is only the origin: a PAC file's script is shown it, and is no party to the rest.
 * One request keeps the whole URL though no proxy forwards it: a plain http one whose PAC file named a
 * forwarding proxy that failed, then another way. The library wrote it for the first, and nothing public
 * takes that back.
 *
 * `node:http` and `node:https` are looked up at call time on their default objects, so a test's
 * double is seen. TLS checks are Node's own: VAT has no setting that turns them off, and Node's
 * `NODE_TLS_REJECT_UNAUTHORIZED` still applies.
 */

import type { ClientRequest, IncomingMessage } from 'node:http';
import nodeHttp from 'node:http';
import nodeHttps from 'node:https';
import type { Socket } from 'node:net';
import nodeTls from 'node:tls';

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
  notSent,
  type ProxyRoute,
  proxyRefused,
  proxyRouteOf,
  type Reached,
  type Retry429,
  switchedProtocol,
  timedOut,
  writtenEarly,
} from './policy.js';

/** The bounds on a body that is read. */
interface BodyBounds {
  readonly maxBytes: number;
  /** The longest wait for the next bytes. */
  readonly idleMs: number;
  /** The longest the whole body may take, from its headers. */
  readonly totalMs: number;
}

/** One request, redirects and retries included. Every bound is stated: there is no default. */
export interface NetRequest {
  readonly method: 'HEAD' | 'GET';
  readonly userAgent: string;
  /** Sent to the URL's own origin only. Every value is treated as a secret. */
  readonly headers?: Readonly<Record<string, string>>;
  /** One redirect more fails. */
  readonly maxRedirects: number;
  /**
   * Per request: the time to connect, a proxy's tunnel and TLS included. A PAC file's script runs on
   * this thread, so one that never returns is ended by neither this nor any other bound, nor by `signal`.
   */
  readonly connectTimeoutMs: number;
  /** Per request: from the connection to the headers. */
  readonly responseTimeoutMs: number;
  /** Omitted, a 429 is an answer like any other. */
  readonly retry429?: Retry429;
  /** `discard` closes the connection once the headers are in. */
  readonly body: 'discard' | BodyBounds;
  readonly signal?: AbortSignal;
}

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
type Exchanged = { readonly next: NextHop; readonly forwarded: boolean } | { readonly next: null; readonly response: NetResponse };

const aborted = (): NetError => new NetError('NET_ABORTED', 'the request was aborted');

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

/** One request and its answer, on connections of its own. */
class Exchange {
  readonly #hop: Hop;
  readonly #request: NetRequest;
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

  constructor(hop: Hop, request: NetRequest) {
    this.#hop = hop;
    this.#request = request;
    this.#shown = hop.url.protocol === 'https:' ? `${hop.url.origin}/` : hop.url.href;
  }

  async run(library: typeof ProxyLibrary): Promise<Exchanged> {
    const { signal } = this.#request;
    const cancel = (): void => this.#ended.reject(aborted());
    signal?.addEventListener('abort', cancel, { once: true });
    const agent = this.#agent(library);
    let sent: ClientRequest | undefined;
    try {
      sent = this.#send(agent);
      return await this.#ended.promise;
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
  #agent(library: typeof ProxyLibrary): ProxyLibrary.ProxyAgent {
    const { url } = this.#hop;
    const options = { signal: this.#connections.signal };
    const agent = new library.ProxyAgent(options);
    // Said, not left to the library, which otherwise reads it off a stack trace.
    agent.protocol = url.protocol;
    const settingFor = agent.getProxyForUrl;
    agent.getProxyForUrl = async (read, request) => {
      if (read !== this.#shown) throw misread(url);
      const setting = await settingFor(read, request);
      if (setting === '') return setting;
      this.#proxy = proxyRouteOf(setting, Object.keys(library.proxies));
      if (this.#proxy.needsTimeout) agent.connectOpts = { ...options, timeout: this.#request.connectTimeoutMs };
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
      const sent = (secure ? nodeHttps : nodeHttp).request({
        method: this.#request.method,
        protocol: url.protocol,
        host,
        port: url.port === '' ? defaultPort : Number(url.port),
        defaultPort,
        // For the proxy library to read; {@link Exchange.#dispatch} puts in what the server is asked.
        path: this.#shown,
        headers: headersOf(this.#hop, this.#request.userAgent, this.#request.body !== 'discard'),
        agent,
        // Node's own check, told the host: through a tunnel to an address it is otherwise given the proxy's.
        checkServerIdentity: (_name: string, certificate: nodeTls.PeerCertificate) => nodeTls.checkServerIdentity(host, certificate),
      });
      this.#allow(this.#waiting, 'connection', this.#request.connectTimeoutMs);
      sent.on('error', this.#fail);
      this.#watchProxy(sent);
      sent.once('socket', (socket) => {
        this.#watchConnection(socket, secure);
        this.#dispatch(sent);
      });
      sent.once('response', (message) => this.#take(message));
      // Without a listener Node closes the connection and says nothing.
      sent.once('upgrade', (_message, socket: Socket) => {
        socket.destroy();
        this.#ended.reject(switchedProtocol(url));
      });
      return sent;
    } catch (error: unknown) {
      throw notSent(error, url);
    }
  }

  /** Send the request, now that its route is known: a proxy that forwards is asked for the whole URL, any other server for its path. */
  #dispatch(sent: ClientRequest): void {
    const { url } = this.#hop;
    const secure = url.protocol === 'https:';
    try {
      // Only plain http is ever forwarded: an https request sent this way would show the proxy its headers.
      if (this.#forwarding && (secure || sent.path !== url.href)) throw misread(url);
      // Its request line can no longer change. Plain http's is right as it is, with the whole URL.
      if (secure && sent.headersSent) throw writtenEarly(url);
      if (!this.#forwarding) sent.path = url.href.slice(url.origin.length);
      sent.end();
    } catch (error: unknown) {
      this.#ended.reject(error instanceof NetError ? error : notSent(error, url));
      // At once: Node sends what is already written as soon as this returns.
      sent.destroy();
    }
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
      if (error !== undefined && this.#connections.signal.aborted) throw aborted();
      // Without a connection, it is one of a PAC file's answers that failed, and the next is tried.
      this.#direct = socket === undefined && proxy === 'DIRECT' ? { error } : null;
      if (socket === undefined) return;
      this.#routed = true;
      // The library leaves this one with no error listener, and closing it raises one.
      socket.on('error', this.#fail);
      // The bound on opening the tunnel is not one on what then goes through it.
      sent.once('socket', () => socket.setTimeout(0));
    });
  }

  #watchConnection(socket: Socket, secure: boolean): void {
    // Heard here first: a SOCKS agent answers a failed handshake by destroying the request, which hides why.
    socket.on('error', this.#fail);
    const connected = (): void => {
      this.#connected = true;
      this.#allow(this.#waiting, 'answer', this.#request.responseTimeoutMs);
    };
    if (secure) socket.once('secureConnect', connected);
    else if (socket.connecting) socket.once('connect', connected);
    else connected();
  }

  /** Take an answer, in the same step as its headers: a body nobody reads can be malformed, and must not be heard first. */
  #take(message: IncomingMessage): void {
    this.#waiting.clear();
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
    const next = nextHop(this.#hop, answer, this.#request, Date.now());
    if (next !== null) {
      this.#ended.resolve({ next, forwarded: this.#forwarding });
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
    const encoded = method === 'HEAD' ? null : encodedBody(answer.headers, this.#hop.url);
    if (encoded === null) return body;
    // A failure's status matters more than its text, so it is not lost to the refusal.
    if (answer.status >= 200 && answer.status < 300) throw encoded;
    return null;
  }

  #read(message: IncomingMessage, { maxBytes, idleMs, totalMs }: BodyBounds, end: (body: Uint8Array) => void): void {
    const tooLarge = (): NetError => new NetError('NET_TOO_LARGE', `the body from ${endpointOf(this.#hop.url)} is larger than ${maxBytes} bytes`);
    // An answer to HEAD declares the length of the body it leaves out.
    if (this.#request.method === 'GET' && Number(message.headers['content-length']) > maxBytes) throw tooLarge();
    const chunks: Uint8Array[] = [];
    let size = 0;
    this.#allow(this.#wholeBody, 'whole body', totalMs);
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

/** Wait `ms`, or until `signal` aborts. */
async function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  // A signal that has already aborted raises no event.
  if (signal?.aborted === true) throw aborted();
  if (ms === 0) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const cancel = (): void => reject(aborted());
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/**
 * Make `hop`, then what its answer asks for. Each hop uses up a redirect, a retry or the one login, so it ends.
 *
 * @param forwarded - Whether a proxy answered a hop before this one in its target's place
 */
async function follow(purpose: IoPurpose, hop: Hop, request: NetRequest, library: typeof ProxyLibrary, forwarded: boolean): Promise<NetResponse> {
  if (request.signal?.aborted === true) throw aborted();
  const exchanged = await performAtNetwork('fetch', purpose, hostClassOf(hop.url), async () => await new Exchange(hop, request).run(library));
  if (exchanged.next === null) return { ...exchanged.response, forwarded: forwarded || exchanged.response.forwarded };
  if (exchanged.next.redirected) countIo('io.net.redirects', 1);
  await pause(exchanged.next.waitMs, request.signal);
  return await follow(purpose, exchanged.next.hop, request, library, forwarded || exchanged.forwarded);
}

/**
 * Make one HTTP request, through the proxy the environment names (`HTTP_PROXY`, `HTTPS_PROXY`,
 * `ALL_PROXY`, `NO_PROXY`), following redirects. The method is kept across them; caller headers and
 * a login in the URL are not kept across origins. A login is sent only once its origin answers 401
 * asking for Basic. A redirect with no `Location`, or to the same URL, is the answer.
 *
 * @param purpose - Why the request is made
 * @param url - An absolute http or https URL; its fragment is not sent
 * @returns The last answer, whatever its status
 * @throws NetError for everything else, by `code`; it carries no URL, header, login or foreign error
 */
export async function fetch(purpose: IoPurpose, url: string, request: NetRequest): Promise<NetResponse> {
  const hop = firstHop(url, request.headers ?? {});
  return await follow(purpose, hop, request, await import('proxy-agent'), false);
}
