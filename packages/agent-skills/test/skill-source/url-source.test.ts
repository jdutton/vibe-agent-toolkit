import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import { ARCHIVE_ENTRY_UNREADABLE_CODE, ARCHIVE_REFUSED_CODE, isFsFaultError, safePath } from '@vibe-agent-toolkit/utils';
import { ARCHIVE_DOWNLOAD_MAX_BYTES, ARCHIVE_LIMITS } from '@vibe-agent-toolkit/utils/archive';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { fetch, NetError, NO_REQUEST_MADE } from '@vibe-agent-toolkit/utils/net';
import { type ArchiveFixtureEntry, entryHoldingMoreThanDeclared, hostileArchive, hostileArchiveRows, zipFixture } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SKILL_SOURCE_DIGEST_REQUIRED_CODE, SKILL_SOURCE_FETCH_FAILED_CODE } from '../../src/skill-source/source-errors.js';
import { resolveUrlSource, sha256Of } from '../../src/skill-source/sources/url-source.js';
import type { ResolveSkillSourceContext } from '../../src/skill-source/types.js';
import { SKILL_TEST_REFUSAL_BY_ERROR_CODE } from '../../src/skill-test/failure-reason.js';
import { useScratchTmpdir } from '../test-helpers.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test (and every child
// a test spawns), so neither the run nor a mutation of its cleanup can reach the real temp dir.
useScratchTmpdir('vat-scratch-1-');

// Every request is really made, to a server of this file, but where a test says otherwise.
vi.mock(import('@vibe-agent-toolkit/utils/net'), async (original) => {
  const net = await original();
  return { ...net, fetch: vi.fn(net.fetch) };
});

// The git-url arm spawns real git (bare repo + clone) and lives in the
// integration tier: test/integration/url-source-git.integration.test.ts.

/** SKILL.md body packed into the zip fixture and asserted on extraction. */
const ZIP_SKILL_BODY = '# zip skill';

let root: string;
let zipPath: string;
let zipSha: string;
let ctx: ResolveSkillSourceContext;

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Write `entries` as a ZIP under the suite root: its `file://` url and the digest that pins it. */
function zipAt(name: string, entries: readonly ArchiveFixtureEntry[], framed: (archive: Buffer) => Buffer = (archive) => archive): { url: string; sha: string } {
  const bytes = framed(zipFixture(entries));
  const path = safePath.join(root, name);
  writeFileSync(path, bytes);
  return { url: pathToFileURL(path).href, sha: sha256(bytes) };
}

/** Closes each server a test started, and every connection to it. */
const closers: (() => Promise<void>)[] = [];

/** A web server on this machine answering every request with `answer`: its origin's host and port, and the paths it was asked for. */
async function serve(answer: RequestListener): Promise<{ at: string; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url ?? '');
    answer(request, response);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(() => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return { at: `127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

/** What a resolve rejected with; a resolution fails the test. */
async function rejectionOf(work: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await work();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('expected a rejection');
}

/** Resolves a .zip from a server answering `answer`, and expects the refusal to match `reason`. */
async function expectDownloadRefused(answer: RequestListener, reason: RegExp): Promise<void> {
  const { at } = await serve(answer);
  const error = await rejectionOf(() => resolveUrlSource(`http://${at}/skill.zip`, zipSha, ctx));
  expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(reason) });
}

beforeAll(() => {
  root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-url-'));
  ctx = {
    repoRoot: root,
    stagingRoot: safePath.join(root, 'staging'),
    fetchCacheDir: safePath.join(root, 'cache'),
  };

  zipPath = safePath.join(root, 'skill.zip');
  writeFileSync(zipPath, zipFixture([{ name: 'SKILL.md', data: ZIP_SKILL_BODY }]));
  zipSha = sha256(readFileSync(zipPath));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// The machine's own proxy settings must not decide where these requests go.
beforeEach(() => {
  for (const name of ['NO_PROXY', 'no_proxy']) vi.stubEnv(name, '*');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(closers.splice(0).map((close) => close()));
});

it('resolves a .zip file url, verifies sha256, and stages it', async () => {
  const fileUrl = pathToFileURL(zipPath).href;
  const result = await resolveUrlSource(fileUrl, zipSha, ctx);
  expect(readFileSync(safePath.join(result.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
  expect(result.identity).toBe(`url:${fileUrl}:${zipSha}`);
});

it('serves a .zip url from the warm cache on a second resolve', async () => {
  const fileUrl = pathToFileURL(zipPath).href;
  const first = await resolveUrlSource(fileUrl, zipSha, ctx);
  const second = await resolveUrlSource(fileUrl, zipSha, ctx);
  expect(second.identity).toBe(first.identity);
  expect(readFileSync(safePath.join(second.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
});

it('downloads a .zip over http, through a redirect, and stages it', async () => {
  const { at, asked } = await serve((request, response) => {
    if (request.url === '/skill.zip') response.writeHead(302, { location: '/moved' }).end();
    else response.end(readFileSync(zipPath));
  });
  const url = `http://${at}/skill.zip`;

  const result = await resolveUrlSource(url, zipSha, ctx);

  expect(asked).toEqual(['/skill.zip', '/moved']);
  expect(readFileSync(safePath.join(result.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
  expect(result.identity).toBe(`url:${url}:${zipSha}`);
});

describe('a .zip url with a login in it', () => {
  it.each([
    ['a user and a password', (at: string): string => `http://operator:s3cret@${at}/skill.zip`, true],
    ['a token as the user', (at: string): string => `http://s3cret@${at}/skill.zip`, true],
    ['no digest', (at: string): string => `http://operator:s3cret@${at}/skill.zip`, false],
    ['text that is no URL', (at: string): string => `http://operator:s3cret@${at}:port/skill.zip`, true],
    ['a file:// scheme', (): string => 'file://operator:s3cret@host/skill.zip', true],
  ])('is refused without showing it, and asks for nothing: %s', async (_what, urlOf, pinned) => {
    const { at, asked } = await serve((_request, response) => response.end(readFileSync(zipPath)));
    const local: ResolveSkillSourceContext = { ...ctx, stagingRoot: safePath.join(root, 'staging-login'), fetchCacheDir: safePath.join(root, 'cache-login') };

    const error = await rejectionOf(() => resolveUrlSource(urlOf(at), pinned ? zipSha : undefined, local));

    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/login/) });
    // The message, the stack, every cause and every field.
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/s3cret|operator/);
    expect(asked).toEqual([]);
    expect(existsSync(local.stagingRoot)).toBe(false);
    expect(existsSync(local.fetchCacheDir)).toBe(false);
  });

  it('is not what an @ in the path is', async () => {
    const { at } = await serve((_request, response) => response.end(readFileSync(zipPath)));
    const url = `http://${at}/@scope/skill@1.0.0.zip`;
    expect((await resolveUrlSource(url, zipSha, ctx)).identity).toBe(`url:${url}:${zipSha}`);
  });
});

describe('a .zip url with a query, which may be a signature', () => {
  it.each([
    ['after the archive name', '/skill.zip?sig='],
    ['naming the archive last', '/get?file=skill.zip&sig='],
  ])('is requested whole and named without it: %s', async (_what, path) => {
    const { at, asked } = await serve((_request, response) => response.end(readFileSync(zipPath)));
    const local: ResolveSkillSourceContext = { ...ctx, fetchCacheDir: mkdtempSync(safePath.join(root, 'cache-query-')) };
    const signed = (signature: string): string => `http://${at}${path}${signature}&as=.zip`;

    const first = await resolveUrlSource(signed('s3cret'), zipSha, local);
    // A link signed again is the same source, and its archive is already in the cache.
    const second = await resolveUrlSource(signed('0ther'), zipSha, local);

    expect(asked).toEqual([`${path}s3cret&as=.zip`]);
    expect(first.identity).toBe(`url:http://${at}${path.split('?')[0] ?? ''}?***:${zipSha}`);
    expect(second).toEqual(first);
    expect(readFileSync(safePath.join(first.stagedDir, 'SKILL.md'), 'utf-8')).toBe(ZIP_SKILL_BODY);
  });

  it('is a .zip by its path alone', async () => {
    const { at } = await serve((_request, response) => response.end(readFileSync(zipPath)));
    expect((await resolveUrlSource(`http://${at}/skill.zip?sig=s3cret`, zipSha, ctx)).identity).toBe(`url:http://${at}/skill.zip?***:${zipSha}`);
  });

  it('is two sources when the archives differ', async () => {
    const { at } = await serve((request, response) => response.end(zipFixture([{ name: 'SKILL.md', data: request.url ?? '' }])));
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
    const { at } = await serve((_request, response) => response.writeHead(status).end('no archive'));
    const error = await rejectionOf(() => resolveUrlSource(`http://${at}/skill.zip?sig=s3cret`, digest, ctx));
    expect(error.message).toMatch(said);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/s3cret/);
  });
});

describe('a url that is neither a .zip nor a git repository', () => {
  it.each([
    ['a query', 'https://host.invalid/page?sig=s3cret'],
    ['a login', 'https://operator:s3cret@host.invalid/page'],
    ['a login cut by a #', 'https://operator:s3cret#x@host.invalid/repo.git'],
    ['a login cut by a # after digits', 'https://operator:12#s3cret@host.invalid/repo.git'],
    ['a login cut by a /', 'https://operator:s3cret/x@host.invalid/repo.git'],
  ])('is a coded refusal that hides %s', async (_what, url) => {
    const error = await rejectionOf(() => resolveUrlSource(url, undefined, ctx));
    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE });
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/s3cret|operator/);
  });

  it('names one that holds no secret', async () => {
    const error = await rejectionOf(() => resolveUrlSource('https://host.invalid/page', undefined, ctx));
    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/^Invalid git URL or path: https:\/\/host\.invalid\/page\. Accepted forms/) });
  });
});

it('exposes sha256Of computing the same digest used for zip integrity', () => {
  const bytes = readFileSync(zipPath);
  expect(sha256Of(bytes)).toBe(zipSha);
});

/**
 * Every way a `url` source can fail is the operator's to fix, and says so with a code: none of
 * these may reach the CLI as an uncoded `Error`, which it publishes as `INTERNAL_ERROR` — a
 * report that VAT has a defect, for a 404.
 */
describe('a url source that cannot be resolved is a coded refusal', () => {
  it('a .zip whose sha256 does not match', async () => {
    const error = await rejectionOf(() => resolveUrlSource(pathToFileURL(zipPath).href, 'deadbeef'.repeat(8), ctx));
    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/sha256 mismatch/) });
  });

  it('a .zip url with no sha256', async () => {
    const error = await rejectionOf(() => resolveUrlSource(pathToFileURL(zipPath).href, undefined, ctx));
    expect(error).toMatchObject({ code: SKILL_SOURCE_DIGEST_REQUIRED_CODE, message: expect.stringMatching(/requires a sha256/) });
  });

  it('a file:// .zip that is not there is a fault on the source', async () => {
    const error = await rejectionOf(() => resolveUrlSource(pathToFileURL(safePath.join(root, 'absent.zip')).href, zipSha, ctx));
    expect(isFsFaultError(error), error.message).toBe(true);
    expect(error).toMatchObject({ side: 'source', faultClass: 'absent' });
  });

  it('a server that answers with a failure status', async () => {
    await expectDownloadRefused((_request, response) => response.writeHead(404).end('nope'), /HTTP 404/);
  });

  it('a fetch that times out', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new NetError('NET_TIMEOUT', 'no answer within 15000 ms from skills.invalid:443', NO_REQUEST_MADE));
    const error = await rejectionOf(() => resolveUrlSource('https://skills.invalid/skill.zip', zipSha, ctx));
    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/Timed out fetching/) });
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
    const { at } = await serve((_request, response) => {
      const send = (): void => {
        while (!response.destroyed && response.write(chunk));
      };
      response.on('drain', send);
      send();
    });

    const error = await rejectionOf(() => resolveUrlSource(`http://${at}/skill.zip`, zipSha, ctx));

    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/larger than/) });
  });

  it('a file:// .zip larger than the bound, before a byte of it is read', async () => {
    const path = safePath.join(root, 'huge.zip');
    writeFileSync(path, '');
    // Sparse: the size is declared, and no block is written.
    truncateSync(path, ARCHIVE_DOWNLOAD_MAX_BYTES + 1);

    const error = await rejectionOf(() => resolveUrlSource(pathToFileURL(path).href, zipSha, ctx));

    expect(error).toMatchObject({ code: SKILL_SOURCE_FETCH_FAILED_CODE, message: expect.stringMatching(/larger than/) });
  });

  it('bytes that match their digest and are no ZIP archive', async () => {
    const path = safePath.join(root, 'garbage.zip');
    const bytes = Buffer.from('these bytes match their digest and are not an archive');
    writeFileSync(path, bytes);
    const error = await rejectionOf(() => resolveUrlSource(pathToFileURL(path).href, sha256(bytes), ctx));
    expect(error).toMatchObject({ code: ARCHIVE_REFUSED_CODE, reason: 'unreadable' });
  });

  it('every one of these codes names an operator-fixable refusal, never INTERNAL_ERROR', () => {
    expect(SKILL_TEST_REFUSAL_BY_ERROR_CODE[SKILL_SOURCE_FETCH_FAILED_CODE]).toBe('INPUT_UNREADABLE');
    expect(SKILL_TEST_REFUSAL_BY_ERROR_CODE[SKILL_SOURCE_DIGEST_REQUIRED_CODE]).toBe('USAGE_INVALID');
  });
});

/**
 * The `url:` lane of the hostile-archive table every extracting lane runs: an archive fetched
 * over the network is the least trusted input VAT extracts.
 */
/**
 * Registers this suite's lane with the CLI's archive-lane registry (`ARCHIVE_READ_SITES`, in
 * `packages/cli/test/helpers/archive-lane-registry.ts`): its coverage test reads `archiveLane(...)`
 * calls off every package's suites. Declared here because a test does not import another package's tests.
 */
const archiveLane = (id: string): string => id;

describe(`${archiveLane('url: skill source')} — a .zip VAT will not extract`, () => {
  const rows = hostileArchiveRows(ARCHIVE_LIMITS).filter((row) => row.formats.includes('zip'));

  it.each(rows)('refuses one holding $what, staging and caching nothing', async (row) => {
    const { url, sha } = zipAt(`hostile-${rows.indexOf(row)}.zip`, [{ name: 'SKILL.md', data: ZIP_SKILL_BODY }, ...row.entries('')], (archive) => hostileArchive(row, archive));
    const local: ResolveSkillSourceContext = { ...ctx, stagingRoot: safePath.join(root, `staging-${rows.indexOf(row)}`), fetchCacheDir: safePath.join(root, `cache-${rows.indexOf(row)}`) };

    const error = await rejectionOf(() => resolveUrlSource(url, sha, local));

    expect(error).toMatchObject({ code: ARCHIVE_REFUSED_CODE, reason: row.reason });
    // Nothing was staged, and the cache holds no entry — not even a partial one a later resolve could hit.
    expect(existsSync(local.stagingRoot)).toBe(false);
    expect(readdirSync(local.fetchCacheDir)).toEqual([]);
    expect(readdirSync(root)).not.toContain('planted.txt');
  });

  // Not a row of the table: the member is refused when it is read, under its own code, which the CLI
  // maps to INPUT_UNREADABLE (`command-refusal.ts`, pinned for this lane in `archive-hostile-lanes-zip`).
  it('refuses one whose member holds more than it declares, naming the member, staging and caching nothing', async () => {
    const { url, sha } = zipAt('entry-unreadable.zip', [{ name: 'SKILL.md', data: ZIP_SKILL_BODY }, ...entryHoldingMoreThanDeclared('')]);
    const local: ResolveSkillSourceContext = { ...ctx, stagingRoot: safePath.join(root, 'staging-entry'), fetchCacheDir: safePath.join(root, 'cache-entry') };

    const error = await rejectionOf(() => resolveUrlSource(url, sha, local));

    expect(error).toMatchObject({ code: ARCHIVE_ENTRY_UNREADABLE_CODE, entry: 'guide.md' });
    expect(existsSync(local.stagingRoot)).toBe(false);
    expect(readdirSync(local.fetchCacheDir)).toEqual([]);
  });
});
