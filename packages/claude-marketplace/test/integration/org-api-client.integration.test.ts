/**
 * The org client against a server that stands for the API, reached through a proxy as any host is: what
 * goes over the wire, where the key goes, and what a lost answer is reported as. No request can leave
 * the machine: the proxy opens no tunnel but to that server.
 */

import nodeHttp from 'node:http';
import nodeHttps from 'node:https';
import { inspect } from 'node:util';

import { type HostRequest, impersonateHost, type ImpersonatedHost } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiRequestError, ApiTransportError, buildMultipartFormData, OrgApiClient } from '../../src/org/org-api-client.js';

/** The waits between attempts, none of which is waited. */
const seam = vi.hoisted(() => ({ slept: [] as number[] }));
vi.mock('node:timers/promises', () => {
  const setTimeout = async (ms: number): Promise<void> => {
    seam.slept.push(ms);
  };
  return { default: { setTimeout }, setTimeout };
});

const HOST = 'api.anthropic.com';
/** Made up, and unlike anything else here. */
const API_KEY = 'MARKmade-up-api-key';
const ADMIN_KEY = 'MARKmade-up-admin-key';

type Answer = Parameters<typeof impersonateHost>[1];
const sayJson = (body: unknown): Answer => (_request, response) => response.end(JSON.stringify(body));
const redirect = (location: string): Answer => (_request, response) => response.writeHead(307, { location }).end();
const leave: Answer = (_request, response) => response.destroy();

let host: ImpersonatedHost;
/** How each request is answered, in turn; the last one stays. */
let answers: Answer[] = [];
const closing: (() => Promise<void>)[] = [];

function client(...answering: Answer[]): OrgApiClient {
  answers = answering;
  return new OrgApiClient({ apiKey: API_KEY, adminApiKey: ADMIN_KEY });
}

beforeEach(async () => {
  host = await impersonateHost(HOST, (request, response) => (answers.length > 1 ? answers.shift() : answers[0])?.(request, response));
  closing.push(host.close);
  for (const name of ['HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'all_proxy', 'no_proxy', 'https_proxy', 'ANTHROPIC_API_KEY', 'ANTHROPIC_ADMIN_API_KEY']) vi.stubEnv(name, '');
  vi.stubEnv('HTTPS_PROXY', host.proxy);
  const request = nodeHttps.request.bind(nodeHttps) as (options: nodeHttps.RequestOptions) => nodeHttp.ClientRequest;
  vi.spyOn(nodeHttps, 'request').mockImplementation(((options: nodeHttps.RequestOptions) => request({ ...options, ca: host.cert })) as typeof nodeHttps.request);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(closing.splice(0).map(async (close) => await close()));
});

const failure = async (work: Promise<unknown>): Promise<ApiRequestError | ApiTransportError> =>
  await work.then(
    () => expect.fail('it resolved'),
    (error: unknown) => error as ApiRequestError,
  );
const UPLOAD = buildMultipartFormData({ display_title: 'a "title"' }, [
  { fieldName: 'files[]', filename: 'skill/SKILL.md', content: Buffer.from('---\nname: skill\n---\n') },
  { fieldName: 'files[]', filename: 'skill/a"b.bin', content: Buffer.from([0, 13, 10, 255]) },
]);
const seen = (request: HostRequest | undefined): string => `${String(request?.method)} ${String(request?.url)}`;

describe('what the API is sent', () => {
  it('for an upload is exactly these bytes, with the key of its surface', async () => {
    await expect(client(sayJson({ id: 'skill_1' })).uploadSkillVersion('skill_1', UPLOAD)).resolves.toEqual({ id: 'skill_1' });
    const [request] = host.received;
    expect(seen(request)).toBe('POST /v1/skills/skill_1/versions');
    expect(request?.headers).toEqual({
      accept: '*/*',
      'accept-encoding': 'identity',
      'anthropic-beta': 'skills-2025-10-02',
      'anthropic-version': '2023-06-01',
      connection: 'keep-alive',
      'content-length': String(UPLOAD.body.length),
      'content-type': `multipart/form-data; boundary=${UPLOAD.boundary}`,
      host: HOST,
      'user-agent': 'vibe-agent-toolkit (+https://github.com/jdutton/vibe-agent-toolkit)',
      'x-api-key': API_KEY,
    });
    const B = UPLOAD.boundary;
    expect(request?.body.toString('latin1')).toBe(
      [
        `--${B}`,
        'Content-Disposition: form-data; name="display_title"',
        '',
        'a "title"',
        `--${B}`,
        'Content-Disposition: form-data; name="files[]"; filename="skill/SKILL.md"',
        'Content-Type: application/octet-stream',
        '',
        '---\nname: skill\n---\n',
        `--${B}`,
        'Content-Disposition: form-data; name="files[]"; filename="skill/a%22b.bin"',
        'Content-Type: application/octet-stream',
        '',
        '\u0000\r\n\u00ff',
        `--${B}--`,
        '',
      ].join('\r\n'),
    );
  });

  it('for a read is the admin key, and never the other', async () => {
    await client(sayJson({ data: [] })).get('/v1/organizations/users', { limit: 2 });
    expect(host.received.map((request) => [seen(request), request.headers['x-api-key'], request.body.length])).toEqual([['GET /v1/organizations/users?limit=2', ADMIN_KEY, 0]]);
  });

  it('is not shown to the proxy, which is told only the host', async () => {
    await client(sayJson({})).uploadSkill(UPLOAD);
    expect(host.asked).toEqual([{ target: `${HOST}:443`, headers: { host: `${HOST}:443`, 'proxy-connection': 'Keep-Alive' } }]);
  });
});

describe('a redirect', () => {
  it.each([
    ['an upload', (api: OrgApiClient) => api.uploadSkill(UPLOAD)],
    ['a delete', (api: OrgApiClient) => api.deleteSkill('skill_1')],
    ['a read', (api: OrgApiClient) => api.getSkills('/v1/skills')],
    ['an admin read', (api: OrgApiClient) => api.get('/v1/organizations/users')],
  ])('of %s to another host is refused, and that host hears nothing', async (_what, ask) => {
    let heard = 0;
    const away = nodeHttp.createServer((_request, response) => response.end('{}'));
    away.on('connection', () => (heard += 1));
    await new Promise<void>((resolve) => {
      away.listen(0, '127.0.0.1', resolve);
    });
    closing.push(async () => {
      await new Promise<void>((resolve) => {
        away.close(() => resolve());
      });
    });
    const { port } = away.address() as { port: number };
    const error = await failure(ask(client(redirect(`http://127.0.0.1:${port}/`))));
    expect(error).toBeInstanceOf(ApiRequestError);
    expect(error).toMatchObject({ statusCode: 307, message: 'API error 307: a redirect, and a request that carries an API key follows none' });
    expect([host.received.length, heard]).toEqual([1, 0]);
  });

  it('to a path of the same host is refused too', async () => {
    expect(await failure(client(redirect('/v1/elsewhere')).deleteSkill('skill_1'))).toMatchObject({ statusCode: 307 });
    expect(host.received).toHaveLength(1);
  });
});

describe('a lost answer', () => {
  it('to an upload is one request, and is not called a failure to send', async () => {
    const error = await failure(client(leave).uploadSkill(UPLOAD));
    expect(error).toBeInstanceOf(ApiTransportError);
    expect(error).toMatchObject({ outcome: 'unknown', contentSent: UPLOAD.body.length, status: null });
    expect(host.received).toHaveLength(1);
  });

  it('to an upload that was accepted is called that', async () => {
    const cut: Answer = (_request, response) => {
      response.writeHead(200, { 'content-length': '50' }).write('{', () => response.destroy());
    };
    expect(await failure(client(cut).uploadSkill(UPLOAD))).toMatchObject({ outcome: 'accepted', status: 200 });
    expect(host.received).toHaveLength(1);
  });

  it('to a delete is asked again, and gone then means it was deleted', async () => {
    const gone: Answer = (_request, response) => response.writeHead(404).end('{}');
    seam.slept.length = 0;
    await expect(client(leave, gone).deleteSkill('skill_1')).resolves.toBeUndefined();
    expect([host.received.length, seam.slept]).toEqual([2, [500]]);
  });
});

it('a delete answered 204 is done, whatever encoding its missing body is given', async () => {
  await expect(client((_request, response) => response.writeHead(204, { 'content-encoding': 'gzip' }).end()).deleteSkill('skill_1')).resolves.toBeUndefined();
  expect(host.received).toHaveLength(1);
});

it('a certificate nobody vouches for is given neither key nor content', async () => {
  vi.mocked(nodeHttps.request).mockRestore();
  expect(await failure(client(sayJson({})).uploadSkill(UPLOAD))).toMatchObject({ outcome: 'not-sent', contentSent: null });
  expect(host.received).toEqual([]);
});

it.each<[string, Answer]>([
  ['a reset', leave],
  ['an answer cut short', (_request, response) => response.writeHead(200, { 'content-length': '50' }).write('{', () => response.destroy())],
  ['a page that echoes the request', (request, response) => response.writeHead(400).end(JSON.stringify(request.headers))],
  ['a redirect that carries it', (request, response) => response.writeHead(302, { location: `/?key=${String(request.headers['x-api-key'])}` }).end()],
])('the key is nowhere in the error, its causes or its stack after %s', async (_what, answer) => {
  const error = await failure(client(answer).uploadSkill(UPLOAD));
  expect(inspect(error, { depth: Infinity, showHidden: true, maxStringLength: Infinity })).not.toContain('MARK');
});
