
import { resolveAssetReference } from '@vibe-agent-toolkit/utils/io';

import { stageByContent } from '../stage.js';
import type { ResolvedSkillSource, ResolveSkillSourceContext } from '../types.js';

/**
 * Resolve a `{ path }` skill source.
 *
 * Uses resolveAssetReference for LOCATION only (filesystem branch, relative to
 * ctx.repoRoot), then stages the resolved tree under the content hash of its
 * staged copy. The hash IS the integrity story for local dirs — there is no registry.
 */
export async function resolvePathSource(
  spec: string,
  ctx: ResolveSkillSourceContext,
): Promise<ResolvedSkillSource> {
  const resolvedDir = resolveAssetReference(spec, ctx.repoRoot);
  const { stagedDir, hash, leftovers } = await stageByContent(resolvedDir, ctx, 'path');
  return { stagedDir, identity: `path:${hash}`, leftovers };
}
