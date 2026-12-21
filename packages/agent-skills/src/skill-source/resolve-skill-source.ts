
import { resolveAssetReference } from '@vibe-agent-toolkit/utils/io';

import { locateNpmSource, resolveNpmSource } from './sources/npm-source.js';
import { resolvePathSource } from './sources/path-source.js';
import { resolveVendoredSource } from './sources/vendored-source.js';
import { resolveWorkspaceSource } from './sources/workspace-source.js';
import type { ResolvedSkillSource, ResolveSkillSourceContext, SkillSource } from './types.js';

// NOTE: the url resolver is loaded lazily (see the `url` arm below). It is the only
// source that pulls in network + archive machinery (global `fetch`, the archive module), and
// eagerly importing that subgraph into every consumer of this barrel (e.g. `vat audit`,
// which only needs `cloneGitSource`) left a pending async operation that rejected during
// vitest forks-pool worker teardown, surfacing as `ERR_IPC_CHANNEL_CLOSED`. Loading it on
// demand keeps that machinery out of consumers' eager import graph; it still runs normally
// when a `{ url }` source is actually resolved.

export interface ResolveSkillSourceOptions {
  /** Map of workspace skill name -> absolute SKILL.md path (required for { workspace } sources). */
  workspaceSkillPaths?: Record<string, string>;
}

/**
 * Where a `{ path }` or `{ npm }` source sits on disk, without staging it — or
 * `undefined` for a source that has no local location to find until it is
 * fetched or built.
 *
 * A caller that knows where the reference was WRITTEN (a flag, a positional, a
 * config file) calls this first, so a reference that names nothing is refused
 * as that input's mistake rather than surfacing from staging uncoded.
 *
 * @throws {VatError} `ASSET_REFERENCE_UNRESOLVED` for a specifier that names
 *   nothing installed; `ASSET_REFERENCE_UNREADABLE` for one whose package Node
 *   cannot read; `SKILL_SOURCE_SPEC_INVALID` for an npm spec with no version pin
 *   or a subpath that climbs out of the package
 */
export function locateSkillSource(source: SkillSource, repoRoot: string): string | undefined {
  if ('path' in source) return resolveAssetReference(source.path, repoRoot);
  if ('npm' in source) return locateNpmSource(source.npm, repoRoot);
  return undefined;
}

/**
 * Unified entry point: materialize any typed SkillSource to a staged directory and
 * return a stable reconciliation identity (spec §11c). Composes existing primitives —
 * it never reimplements a resolver.
 */
export async function resolveSkillSource(
  source: SkillSource,
  ctx: ResolveSkillSourceContext,
  opts: ResolveSkillSourceOptions = {},
): Promise<ResolvedSkillSource> {
  if ('path' in source) {
    return resolvePathSource(source.path, ctx);
  }
  if ('npm' in source) {
    return resolveNpmSource(source.npm, ctx);
  }
  if ('url' in source) {
    const { resolveUrlSource } = await import('./sources/url-source.js');
    return resolveUrlSource(source.url, source.sha256, ctx);
  }
  if ('vendored' in source) {
    return resolveVendoredSource(ctx);
  }
  if ('workspace' in source) {
    const skillPath = opts.workspaceSkillPaths?.[source.workspace];
    if (skillPath === undefined) {
      throw new Error(
        `workspace skill source '${source.workspace}' has no SKILL.md path mapping ` +
          `(pass opts.workspaceSkillPaths['${source.workspace}']).`,
      );
    }
    return resolveWorkspaceSource(source.workspace, ctx, { skillPath });
  }
  // Exhaustiveness: every SkillSource arm is handled above. Adding a new arm to
  // the union without a branch here makes this assignment a compile error.
  const _exhaustive: never = source;
  throw new Error(`Unhandled skill source: ${JSON.stringify(_exhaustive)}`);
}
