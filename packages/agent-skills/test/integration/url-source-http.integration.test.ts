/**
 * A `.zip` skill source really asked for: every request goes to one server of this file, which
 * answers as the test says.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { safePath } from '@vibe-agent-toolkit/utils';
import { ARCHIVE_DOWNLOAD_MAX_BYTES } from '@vibe-agent-toolkit/utils/archive';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { installFaultFs, zipFixture } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SKILL_SOURCE_FETCH_FAILED_CODE } from '../../src/skill-source/source-errors.js';
import { resolveUrlSource } from '../../src/skill-source/sources/url-source.js';
import type { ResolvedSkillSource, ResolveSkillSourceContext } from '../../src/skill-source/types.js';
import { rejectionOf } from '../skill-source/test-helpers.js';
import { useScratchTmpdir } from '../test-helpers.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test (and every child
// a test spawns), so neither the run nor a mutation of its cleanup can reach the real temp dir.
useScratchTmpdir('vat-scratch-url-http-');

const ZIP_SKILL_BODY = '# zip skill';
const zip = zipFixture([{ name: 'SKILL.md', data: ZIP_SKILL_BODY }]);
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const zipSha = sha256(zip);

let server: Server;
/** The server's host and port. */
let at: string;
/** What the server does with a request, set by each test. */
let answer: RequestListener;
/** The paths it was asked for in this test, and the login each request carried. */
let asked: string[];
let logins: (string | undefined)[];
let root: string;
let ctx: ResolveSkillSourceContext;

const sendZip: RequestListener = (_request, response) => response.end(zip);

beforeAll(async () => {
  server = createServer((request, response) => {
    asked.push(request.url ?? '');
    logins.push(request.headers.authorization);
    answer(request, response);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  at = `127.0.0.1:${(server.address() as AddressInfo).port.toString()}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

beforeEach(() => {
  root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-url-http-'));
  ctx = { repoRoot: root, stagingRoot: safePath.join(root, 'staging'), fetchCacheDir: safePath.join(root, 'cache') };
  asked = [];
  logins = [];
  answer = sendZip;
  // The machine's own proxy settings must not decide where these requests go. On
  // Windows the two names are one variable, and undoing a second stub of it would leave `*` behind.
  for (const name of process.platform === 'win32' ? ['NO_PROXY'] : ['no_proxy', 'NO_PROXY']) vi.stubEnv(name, '*');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Resolves a .zip from the server answering as `answers` does, and expects the refusal to match `reason`. */
async function expectDownloadRefused(answers: RequestListener, reason: RegExp): Promise<void> {
  answer = answers;
  const error = await rejectionOf(() => resolveUrlSource(`http://${at}/skill.zip`, zipSha, ctx));
  expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(reason) });
}

it('downloads a .zip over http, through a redirect, and stages it', async () => {
  answer = (request, response) => {
    if (request.url === '/skill.zip') response.writeHead(302, { location: '/moved' }).end();
    else response.end(zip);
  };
  const url = `http://${at}/skill.zip`;

  const result = await resolveUrlSource(url, zipSha, ctx);

  expect(asked).toEqual(['/skill.zip', '/moved']);
  expect(readFileSync(safePath.join(result.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
  expect(result.identity).toBe(`url:${url}:${zipSha}`);
});

it('names as a leftover the staged copy it replaced and the OS will not delete', async () => {
  const resolve = (): Promise<ResolvedSkillSource> => resolveUrlSource(`http://${at}/skill.zip`, zipSha, ctx);
  await resolve();
  const session = installFaultFs({ within: root, faults: [{ op: 'rm', path: (path) => path.endsWith('.previous'), errno: 'EBUSY' }] });
  let result: ResolvedSkillSource;
  try {
    result = await resolve();
  } finally {
    await session.settled();
    session.restore();
  }

  expect(readFileSync(safePath.join(result.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
  expect(result.leftovers.map(String)).toEqual([expect.stringContaining(`.url-zip-${zipSha}`)]);
});

it('follows five redirects and no sixth', async () => {
  // Hop n sends on to n - 1, and 0 is the archive.
  answer = (request, response) => {
    const left = Number(/\d+/.exec(request.url ?? '')?.[0]);
    if (left === 0) response.end(zip);
    else response.writeHead(302, { location: `/${(left - 1).toString()}.zip` }).end();
  };

  await resolveUrlSource(`http://${at}/5.zip`, zipSha, ctx);
  expect(asked).toHaveLength(6);

  const error = await rejectionOf(() => resolveUrlSource(`http://${at}/6.zip`, zipSha, ctx));
  expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/redirect/) });
  expect(asked).toHaveLength(12);
});

describe('a .zip url with a login in it', () => {
  it.each([
    ['a user and a password', 'operator:s3cret', 'operator:s3cret'],
    ['a token as the user', 's3cret', 's3cret:'],
  ])('is downloaded with it once the server asks, and named without it: %s', async (_what, login, sent) => {
    answer = (request, response) => {
      if (request.headers.authorization === undefined) response.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
      else response.end(zip);
    };

    const result = await resolveUrlSource(`http://${login}@${at}/skill.zip`, zipSha, ctx);

    expect(logins).toEqual([undefined, `Basic ${Buffer.from(sent).toString('base64')}`]);
    expect(readFileSync(safePath.join(result.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
    expect(result.identity).toBe(`url:http://${at}/skill.zip:${zipSha}`);
  });

  // A URL parser ends the host at the backslash, so the server before it would be sent the password.
  it.each(['skill.zip', 'repo.git'])('is refused before any request when a backslash in it makes a server of its first part: %s', async (path) => {
    const error = await rejectionOf(() => resolveUrlSource(String.raw`http://${at}\operator:s3cret@host.invalid/${path}`, zipSha, ctx));
    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringContaining('%5C') });
    expect(asked).toEqual([]);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/s3cret|operator/);
  });

  it('is not shown when the server refuses it', async () => {
    answer = (_request, response) => response.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
    const error = await rejectionOf(() => resolveUrlSource(`http://operator:s3cret@${at}/skill.zip`, zipSha, ctx));
    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/HTTP 401/) });
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/s3cret|operator/);
  });

  it('is not what an @ in the path is', async () => {
    const url = `http://${at}/@scope/skill@1.0.0.zip`;
    expect((await resolveUrlSource(url, zipSha, ctx)).identity).toBe(`url:${url}:${zipSha}`);
  });
});

describe('a .zip url with a query, which may be a signature', () => {
  it.each([
    ['after the archive name', '/skill.zip?sig='],
    ['naming the archive last', '/get?file=skill.zip&sig='],
  ])('is requested whole and named without it: %s', async (_what, path) => {
    const signed = (signature: string): string => `http://${at}${path}${signature}&as=.zip`;

    const first = await resolveUrlSource(signed('s3cret'), zipSha, ctx);
    // A link signed again is the same source, and its archive is already in the cache.
    const second = await resolveUrlSource(signed('0ther'), zipSha, ctx);

    expect(asked).toEqual([`${path}s3cret&as=.zip`]);
    expect(first.identity).toBe(`url:http://${at}${path.split('?')[0] ?? ''}?***:${zipSha}`);
    expect(second).toEqual(first);
    expect(readFileSync(safePath.join(first.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
  });

  it('is a .zip by its path alone', async () => {
    expect((await resolveUrlSource(`http://${at}/skill.zip?sig=s3cret`, zipSha, ctx)).identity).toBe(`url:http://${at}/skill.zip?***:${zipSha}`);
  });

  it('is two sources when the archives differ', async () => {
    answer = (request, response) => response.end(zipFixture([{ name: 'SKILL.md', data: request.url ?? '' }]));
    const shaOf = (path: string): string => sha256(zipFixture([{ name: 'SKILL.md', data: path }]));
    const [a, b] = await Promise.all(['/get.zip?id=1', '/get.zip?id=2'].map((path) => resolveUrlSource(`http://${at}${path}`, shaOf(path), { ...ctx, fetchCacheDir: mkdtempSync(safePath.join(root, 'cache-ids-')) })));
    expect(a?.identity).not.toBe(b?.identity);
  });

  it.each([
    ['no digest', 200, undefined, /requires a sha256/],
    ['another digest', 200, 'deadbeef'.repeat(8), /sha256 mismatch/],
    ['a failure status', 403, 'deadbeef'.repeat(8), /HTTP 403/],
    ['bytes that are no archive', 200, sha256(Buffer.from('no archive')), /\?\*\*\*/],
  ])('is not shown by a refusal: %s', async (_what, status, digest, said) => {
    answer = (_request, response) => response.writeHead(status).end('no archive');
    const error = await rejectionOf(() => resolveUrlSource(`http://${at}/skill.zip?sig=s3cret`, digest, ctx));
    expect(error.message).toMatch(said);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/s3cret/);
  });
});

describe('a download that fails is a coded refusal', () => {
  it('a server that answers with a failure status', async () => {
    await expectDownloadRefused((_request, response) => response.writeHead(404).end('nope'), /HTTP 404/);
  });

  it('a server that hangs up without an answer', async () => {
    await expectDownloadRefused((request) => request.socket.destroy(), /Failed to fetch .*ECONNRESET/);
  });

  // Its digest would be that of the encoded bytes, and nothing here decodes them.
  it('an answer that is encoded', async () => {
    await expectDownloadRefused((_request, response) => response.writeHead(200, { 'content-encoding': 'gzip' }).end('x'), /encoded \(gzip\)/);
  });

  it('a download the server declares larger than the bound', async () => {
    await expectDownloadRefused((_request, response) => response.writeHead(200, { 'content-length': ARCHIVE_DOWNLOAD_MAX_BYTES + 1 }).write('x'), /larger than/);
  });

  // It omits `content-length` and never stops: only the count kept while the body is read ends it.
  it('a download past the bound from a server that declares no length', async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    answer = (_request, response) => {
      const send = (): void => {
        while (!response.destroyed && response.write(chunk));
      };
      response.on('drain', send);
      send();
    };

    const error = await rejectionOf(() => resolveUrlSource(`http://${at}/skill.zip`, zipSha, ctx));

    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/larger than/) });
  });
});
