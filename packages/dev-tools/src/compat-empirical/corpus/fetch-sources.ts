/**
 * Materialize a CorpusEntry's source into a local staging directory.
 *
 * Strategy by source kind:
 *   local — copy from monorepo path into staging.
 *   git   — `git clone` into a SHA-keyed cache, then checkout the ref.
 *           Cache hit short-circuits the clone.
 *   npm   — not yet implemented; the schema allows it for forward compatibility
 *           but no harness run has needed an npm-hosted skill yet. Add via
 *           tar-fs/tar-stream (not a shell-out) when the first user lands.
 */


import { dirname } from 'node:path';

import { isAbsolutePath, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { runGit } from '@vibe-agent-toolkit/utils/git';
import { planTreeChanges, followedKindSync, mkdirSyncReal, normalizedTmpdir, applyTreePlan } from '@vibe-agent-toolkit/utils/io';

import type { CorpusEntry, SkillSource } from '../types.js';

export interface StagedSkill {
  entryId: string;
  /** absolute path (forward slashes) to the directory containing the skill */
  rootDir: string;
  /** absolute path (forward slashes) to the SKILL.md (joins rootDir + entry.skillRelPath) */
  skillPath: string;
}

export interface FetchOptions {
  cacheDir?: string;
}

function defaultCacheDir(): string {
  return toForwardSlash(safePath.join(normalizedTmpdir(), 'vat-compat-empirical-cache'));
}

/** Whether something resolves at `path`, its own link the edge: VAT's cache dirs and the operator's own source paths. */
function present(path: string): boolean {
  return followedKindSync(path, path) !== 'absent';
}

function ensureDir(dir: string): void {
  if (!present(dir)) {
    mkdirSyncReal(dir, { recursive: true });
  }
}

async function stageLocal(entry: CorpusEntry, source: Extract<SkillSource, { kind: 'local' }>, projectRoot: string, cacheDir: string): Promise<StagedSkill> {
  const stageDir = safePath.join(cacheDir, 'local', entry.id);
  ensureDir(safePath.join(cacheDir, 'local'));

  const absSource = isAbsolutePath(source.path)
    ? toForwardSlash(source.path)
    : safePath.join(projectRoot, source.path);

  if (!present(absSource)) {
    throw new Error(`local skill source does not exist: ${absSource}`);
  }

  if (present(stageDir)) {
    return finalizeStage(entry, stageDir);
  }

  // Staged beside its name and swapped in whole: a copy that fails leaves no half-staged
  // directory for the reuse above to mistake for a complete one.
  await applyTreePlan(await planTreeChanges([{
    op: 'replace',
    dest: stageDir,
    ownership: { kind: 'vat-state' },
    fill: { from: 'copy', source: absSource, side: 'source', links: 'preserve' },
    label: `staged local skill ${entry.id}`,
  }]));
  return finalizeStage(entry, stageDir);
}

/**
 * A ref is treated as immutable (cache-eligible without refresh) only if it
 * looks like a git SHA — 7-40 hex characters. Branch and tag names move over
 * time, so caching them would let stale clones masquerade as fresh evidence.
 */
const SHA_REF_RE = /^[0-9a-f]{7,40}$/i;

function refreshGitRef(stageDir: string, ref: string): void {
  // Force-refresh tags before the named-ref fetch. Without `--tags --force`,
  // a moved annotated tag (a tag object pointing at a new commit) won't
  // update the local tag ref — and the FETCH_HEAD-based checkout below
  // then resolves to the cached old commit, silently serving stale source.
  // The named `fetch origin <ref>` on the next line covers branches and
  // unmoved tags; this line specifically handles the moved-tag case.
  // Force-refresh tags before the named-ref fetch. The named fetch below
  // updates FETCH_HEAD correctly for the common case, but does not refresh
  // local tag refs — operations downstream of refreshGitRef that resolve
  // the tag by name (debugging, log inspection, etc.) would see stale refs.
  // `--tags --force` is also a hedge against the shallow-boundary case where
  // the new tag commit lies outside the `--depth 50` window: this fetch
  // deepens as needed before the depth-limited named fetch runs.
  const tagsRes = runGit(['-C', stageDir, 'fetch', '--quiet', '--tags', '--force', 'origin']);
  if (!tagsRes.ok) {
    throw new Error(`git fetch --tags failed in ${stageDir}: ${tagsRes.stderr.toString()}`);
  }
  const fetchRes = runGit(['-C', stageDir, 'fetch', '--quiet', '--depth', '50', 'origin', ref]);
  if (!fetchRes.ok) {
    throw new Error(`git fetch ${ref} failed in ${stageDir}: ${fetchRes.stderr.toString()}`);
  }
  // Discard any local modifications before checkout so a half-finished prior
  // run can't permanently wedge the cache. The clone is harness-owned scratch
  // space — there's nothing to preserve.
  const resetRes = runGit(['-C', stageDir, 'reset', '--hard', '--quiet']);
  if (!resetRes.ok) {
    throw new Error(`git reset failed in ${stageDir}: ${resetRes.stderr.toString()}`);
  }
  const checkoutRes = runGit(['-C', stageDir, 'checkout', '--quiet', 'FETCH_HEAD']);
  if (!checkoutRes.ok) {
    throw new Error(`git checkout ${ref} failed in ${stageDir}: ${checkoutRes.stderr.toString()}`);
  }
}

function stageGit(entry: CorpusEntry, source: Extract<SkillSource, { kind: 'git' }>, cacheDir: string): StagedSkill {
  const repoSlug = source.repo.replaceAll(/[^a-zA-Z0-9-]/g, '_');
  const stageDir = safePath.join(cacheDir, 'git', `${repoSlug}-${source.ref}`);

  if (present(stageDir)) {
    if (!SHA_REF_RE.test(source.ref)) {
      refreshGitRef(stageDir, source.ref);
    }
    return finalizeStage(entry, stageDir);
  }

  ensureDir(toForwardSlash(dirname(stageDir)));

  const cloneRes = runGit(['clone', '--depth', '50', '--quiet', source.repo, stageDir]);
  if (!cloneRes.ok) {
    throw new Error(`git clone failed for ${source.repo}: ${cloneRes.stderr.toString()}`);
  }

  const checkoutRes = runGit(['-C', stageDir, 'checkout', '--quiet', source.ref]);
  if (!checkoutRes.ok) {
    throw new Error(`git checkout ${source.ref} failed in ${stageDir}: ${checkoutRes.stderr.toString()}`);
  }

  return finalizeStage(entry, stageDir);
}

function finalizeStage(entry: CorpusEntry, stageDir: string): StagedSkill {
  const rootDir = toForwardSlash(stageDir);
  const skillPath = safePath.join(rootDir, entry.skillRelPath);
  // A cloned repository's content: its links are read beneath the stage before the kernel is asked.
  if (followedKindSync(skillPath, rootDir) === 'absent') {
    throw new Error(`skill file missing at ${skillPath} (rel=${entry.skillRelPath}) for entry ${entry.id}`);
  }
  return { entryId: entry.id, rootDir, skillPath };
}

export async function fetchSource(entry: CorpusEntry, projectRoot: string, options: FetchOptions = {}): Promise<StagedSkill> {
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  ensureDir(cacheDir);

  switch (entry.source.kind) {
    case 'local':
      return await stageLocal(entry, entry.source, projectRoot, cacheDir);
    case 'git':
      return stageGit(entry, entry.source, cacheDir);
    case 'npm':
      throw new Error(
        `npm-hosted skill sources are not yet implemented (entry: ${entry.id}, pkg: ${entry.source.pkg}). Add tar-fs-based extraction when the first npm corpus entry lands.`,
      );
  }
}
