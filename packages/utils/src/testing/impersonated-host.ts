/**
 * A local server that a client under test takes for a host on the internet, reached as a real one is
 * behind a proxy: the client is told of the proxy by `HTTPS_PROXY`, and to trust the certificate. The
 * proxy opens a tunnel to nothing else, so a test that uses it reaches no real host whatever it does.
 */

import nodeHttp, { type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import nodeHttps from 'node:https';
import nodeNet, { type AddressInfo, type Server, type Socket } from 'node:net';

import { selfSignedCert } from './self-signed-cert.js';

const LOOPBACK = '127.0.0.1';

/** One request the host received, read whole. */
export interface HostRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export interface ImpersonatedHost {
  /** What `HTTPS_PROXY` must be. */
  readonly proxy: string;
  /** The certificate the client must trust. */
  readonly cert: string;
  readonly received: HostRequest[];
  /** What the proxy was asked, for this host and for any other: each request line and its headers. */
  readonly asked: { readonly target: string | undefined; readonly headers: IncomingHttpHeaders }[];
  readonly close: () => Promise<void>;
}

/** Start one that stands for `name` on port 443 and gives each request to `answer`. */
export async function impersonateHost(name: string, answer: (request: HostRequest, response: ServerResponse) => void): Promise<ImpersonatedHost> {
  const { key, cert } = selfSignedCert(name);
  const received: HostRequest[] = [];
  const asked: ImpersonatedHost['asked'] = [];
  const open = new Set<Socket>();
  const target = nodeHttps.createServer({ key, cert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { method, url, headers } = request;
      const whole = { method, url, headers, body: Buffer.concat(chunks) };
      received.push(whole);
      answer(whole, response);
    });
  });
  const targetPort = await listen(target, open);
  const proxy = nodeHttp.createServer((_request, response) => response.writeHead(403).end());
  proxy.on('connect', ({ url, headers }, client: Socket) => {
    asked.push({ target: url, headers });
    client.on('error', () => undefined);
    if (url !== `${name}:443`) {
      client.end('HTTP/1.1 403 Not Here\r\n\r\n');
      return;
    }
    const upstream = nodeNet.connect({ host: LOOPBACK, port: targetPort }, () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });
  const proxyPort = await listen(proxy, open);
  return {
    proxy: `http://${LOOPBACK}:${proxyPort}`,
    cert,
    received,
    asked,
    close: async () => {
      for (const socket of open) socket.destroy();
      await Promise.all([target, proxy].map(async (server) => await closed(server)));
    },
  };
}

async function listen(server: Server, open: Set<Socket>): Promise<number> {
  server.on('connection', (socket: Socket) => {
    open.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => open.delete(socket));
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(0, LOOPBACK, resolve);
  await promise;
  return (server.address() as AddressInfo).port;
}

async function closed(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  await promise;
}
