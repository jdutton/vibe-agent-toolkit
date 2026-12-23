import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { safePath, withFsFault } from '@vibe-agent-toolkit/utils';
import { ARCHIVE_DOWNLOAD_MAX_BYTES, ARCHIVE_LIMITS, extractArchive } from '@vibe-agent-toolkit/utils/archive';
import { isGitUrl, parseGitUrl } from '@vibe-agent-toolkit/utils/git';
import { applyTreePlan, planTreeChanges, withTempDir, openForReading } from '@vibe-agent-toolkit/utils/io';
import { fetch, NetError, type NetRequest } from '@vibe-agent-toolkit/utils/net';

import { withCachedFetch } from '../fetch-cache.js';
import { cloneGitSource } from '../git-clone.js';
import { hideUrlSecrets, shownUrl, URL_NOT_SHOWN } from '../shown-url.js';
import { SkillSourceDigestRequiredError, SkillSourceFetchError } from '../source-errors.js';
import { copySkillSource, stageDirInto } from '../stage.js';
import type { ResolvedSkillSource, ResolveSkillSourceContext } from '../types.js';

/** The bounds on one download. The archive is held in memory, so it has a size limit as well as time limits. */
const ARCHIVE_REQUEST = {
  method: 'GET',
  // GitHub, for one, refuses a request that names no agent.
  userAgent: 'vibe-agent-toolkit (+https://github.com/jdutton/vibe-agent-toolkit)',
  maxRedirects: 5,
  connectTimeoutMs: 10_000,
  responseTimeoutMs: 15_000,
  body: { maxBytes: ARCHIVE_DOWNLOAD_MAX_BYTES, idleMs: 30_000, totalMs: 300_000 },
} as const satisfies NetRequest;

/**
 * Resolve a `{ url, sha256? }` skill source.
 *
 * - Git URL (cloneUrl#ref:subpath): clone via the extracted cloneGitSource into a
 *   cache entry keyed on the url (its ref and subpath included) and the
 *   resolved commit; identity is url + commit.
 * - Arbitrary `.zip`: fetch the bytes (bounded), verify the REQUIRED sha256, extract
 *   through the one archive primitive into a cache entry keyed on the sha256;
 *   identity is url + sha256. This is the one genuinely new fetch capability (spec §11a).
 *
 * The url as written is for the request alone. The identity, the cache key and every message hold
 * it as {@link shownUrl} gives it, without a login or a query. The commit or the sha256 beside it
 * still tells two sources apart when only what is hidden differs: by what they hold.
 *
 * Every way either can fail is a coded refusal: a clone that did not happen
 * (`GIT_CLONE_FAILED`), a fetch that did not (`SKILL_SOURCE_FETCH_FAILED`), a `.zip`
 * with no digest (`SKILL_SOURCE_DIGEST_REQUIRED`), an archive VAT will not extract
 * (`ARCHIVE_REFUSED`), or a classified filesystem fault.
 */
export function resolveUrlSource(
  url: string,
  sha256: string | undefined,
  ctx: ResolveSkillSourceContext,
): Promise<ResolvedSkillSource> {
  // Check for .zip before isGitUrl: a file:// URL ending in .zip must be
  // handled as a zip fetch, not a git clone — isGitUrl returns true for all
  // file:// URLs regardless of extension.
  if (!isZipUrl(url) && isGitUrl(url)) {
    return resolveGitUrl(url, ctx);
  }
  return resolveZipUrl(url, sha256, ctx);
}

/** True if the URL ends with `.zip` (case-insensitive), or an http(s) one does before its query: a signed link. */
function isZipUrl(url: string): boolean {
  const withoutFragment = (url.split('#')[0] ?? url).toLowerCase();
  if (withoutFragment.endsWith('.zip')) return true;
  return /^https?:/.test(withoutFragment) && (withoutFragment.split('?')[0] ?? '').endsWith('.zip');
}

/**
 * `url` as a git url.
 *
 * @throws SkillSourceFetchError when it is none, or when its login cannot be told from the rest of it
 */
function gitUrlOf(url: string, shown: string): ReturnType<typeof parseGitUrl> {
  if (shown === URL_NOT_SHOWN) {
    throw new SkillSourceFetchError(`Refusing ${shown}: where its login ends cannot be told. Percent-encode a #, ? or / in the login.`);
  }
  try {
    return parseGitUrl(url);
  } catch (error: unknown) {
    // Its message quotes the url as written, so the error itself is not kept as the cause.
    throw new SkillSourceFetchError(hideUrlSecrets(error instanceof Error ? error.message : String(error), url));
  }
}

async function resolveGitUrl(
  url: string,
  ctx: ResolveSkillSourceContext,
): Promise<ResolvedSkillSource> {
  const shown = shownUrl(url);
  const parsed = gitUrlOf(url, shown);
  // Clone once into a throwaway tempdir to learn the commit, then cache by commit. The tempdir
  // is disposed of however this ends — its content has been staged into the cache by then.
  const { value, leftover } = await withTempDir('vat-url-git-', async (probe) => {
    const { commit, targetDir } = cloneGitSource(parsed, probe);
    // Strip .git metadata from the clone root before staging — consumers should
    // only see skill files, not git internals. VAT's own clone: whatever is there may go.
    await applyTreePlan(await planTreeChanges([{
      op: 'remove',
      dest: safePath.join(probe, '.git'),
      ownership: { kind: 'vat-state' },
      label: 'git metadata of the probe clone',
    }]));
    const identity = `url:${shown}:${commit}`;
    // What is cached and staged is the SUBPATH's tree, so the url's ref and subpath are
    // part of the key: two subpaths of one commit are two trees, never one entry.
    const selection = keyForUrl(shown);
    const cached = await withCachedFetch({
      cacheDir: ctx.fetchCacheDir,
      digest: commit,
      key: selection,
      ...(ctx.refresh === undefined ? {} : { refresh: ctx.refresh }),
      fetchInto: (dir) => copySkillSource(targetDir, dir),
      verify: async () => {
        // git identity IS the commit SHA; no separate digest re-check needed.
      },
    });
    const { stagedDir, leftovers } = await stageDirInto(cached, ctx, `url-git-${commit}-${selection.slice(0, 16)}`);
    return { stagedDir, identity, leftovers };
  });
  return leftover === undefined ? value : { ...value, leftovers: [...value.leftovers, leftover] };
}

/**
 * Refuse a URL that holds a login, which would be printed wherever the source is named. One that is
 * no URL but has an `@` may hold one too (`https://user:p#ss@host/`), and is not printed either.
 *
 * @throws SkillSourceFetchError, naming nothing of the URL
 */
function refuseLogin(url: string): void {
  const parsed = URL.parse(url);
  const holdsLogin = parsed === null ? url.includes('@') : parsed.username !== '' || parsed.password !== '';
  if (!holdsLogin) return;
  throw new SkillSourceFetchError(
    'Refusing a url skill source with a login (user:password@) in its URL, which is not shown here: VAT names a source by its URL in messages and in its identity. '
      + 'Remove the login from the URL; for an archive that needs one, download it and name it by a file:// URL.',
  );
}

async function resolveZipUrl(
  url: string,
  sha256: string | undefined,
  ctx: ResolveSkillSourceContext,
): Promise<ResolvedSkillSource> {
  refuseLogin(url);
  const shown = shownUrl(url);
  if (sha256 === undefined) {
    throw new SkillSourceDigestRequiredError(shown);
  }
  const cached = await withCachedFetch({
    cacheDir: ctx.fetchCacheDir,
    digest: sha256,
    key: keyForUrl(shown),
    ...(ctx.refresh === undefined ? {} : { refresh: ctx.refresh }),
    fetchInto: async (dir) => {
      const bytes = await fetchBytes(url, shown);
      const actual = sha256Of(bytes);
      if (actual !== sha256) {
        throw new SkillSourceFetchError(
          `sha256 mismatch for ${shown}: expected ${sha256}, got ${actual} (integrity check failed).`,
        );
      }
      await extractArchive({ bytes, label: shown }, dir, { format: 'zip', limits: ARCHIVE_LIMITS });
    },
    verify: async (_dir) => {
      // On a cache hit, trust the digest-keyed extraction (key already includes the sha256).
    },
  });
  const { stagedDir, leftovers } = await stageDirInto(cached, ctx, `url-zip-${sha256}`);
  return { stagedDir, identity: `url:${shown}:${sha256}`, leftovers };
}

/** The refusal of a download past {@link ARCHIVE_DOWNLOAD_MAX_BYTES}. */
function downloadTooLarge(shown: string, cause?: NetError): SkillSourceFetchError {
  return new SkillSourceFetchError(`${shown} is larger than ${ARCHIVE_DOWNLOAD_MAX_BYTES} bytes, the most VAT downloads for a skill source.`, { cause });
}

/**
 * The bytes of a `file://` source, held to the same bound a download is: sized on the handle it
 * is then read through (opened without blocking — a named pipe is refused, never waited on),
 * before a byte is read.
 */
async function boundedFile(shown: string, file: string): Promise<Buffer> {
  const reader = await openForReading(file);
  try {
    if (reader.size > ARCHIVE_DOWNLOAD_MAX_BYTES) throw downloadTooLarge(shown);
    // The bound is a refusal of the open's `fstat` size, before a byte is read; `readAll` then reads to the end, as `readFile` does.
    return await reader.readAll();
  } finally {
    await reader.close();
  }
}

/**
 * Read the raw bytes of a URL, bounded in size whichever it is. `file://` reads from disk (a read
 * the OS refuses is a `source` fault); `http(s)://` is one GET under {@link ARCHIVE_REQUEST}.
 *
 * @param shown - `url` as a message names it
 * @throws SkillSourceFetchError for a fetch that failed, timed out, answered with a failure
 *   status, or sent more than the download bound
 */
async function fetchBytes(url: string, shown: string): Promise<Buffer> {
  if (url.startsWith('file://')) {
    const file = fileURLToPath(url);
    return await withFsFault({ side: 'source', origin: 'argument', action: `read the skill source ${shown}`, path: file }, () => boundedFile(shown, file));
  }
  const { status, body } = await fetch('webContent', url, ARCHIVE_REQUEST).catch((error: unknown) => {
    throw fetchFailure(shown, error);
  });
  // Every 2xx answer to this request has a body, if an empty one.
  if (status < 200 || status >= 300 || body === null) {
    throw new SkillSourceFetchError(`Failed to fetch ${shown}: HTTP ${status.toString()}.`);
  }
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

/** What the fetch of the url `shown` threw, as the source's refusal; anything but a network failure is a defect, and comes back as it is. */
function fetchFailure(shown: string, error: unknown): unknown {
  if (!(error instanceof NetError)) return error;
  if (error.code === 'NET_TOO_LARGE') return downloadTooLarge(shown, error);
  const failed = error.code === 'NET_TIMEOUT' ? 'Timed out fetching' : 'Failed to fetch';
  return new SkillSourceFetchError(`${failed} ${shown}: ${error.message}.`, { cause: error });
}

/**
 * Derive a filesystem-safe, collision-resistant cache key from the whole url as {@link shownUrl}
 * gives it (host + path, and for a git url its `#ref:subpath`), not its basename. A digest of the
 * url as written would let a weak password in it be guessed from a directory's name.
 * `github.com/a/skill.git` and `gitlab.com/b/skill.git` share the basename
 * `skill.git`; hashing the whole url keeps their cache entries distinct so a hit
 * never serves the wrong tree.
 */
function keyForUrl(shown: string): string {
  return sha256Of(Buffer.from(shown, 'utf-8'));
}

/** Re-export so unit tests / callers can compute a zip digest the same way. */
export function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
