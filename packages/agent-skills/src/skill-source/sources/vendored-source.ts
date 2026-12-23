import { stageByContent } from '../stage.js';
import type { ResolvedSkillSource, ResolveSkillSourceContext } from '../types.js';

/**
 * Resolve a `{ vendored: true }` skill source: copy the committed pinned directory
 * (ctx.vendoredDir) into staging. Identity is the manifest hash (content hash of the
 * staged copy). Pinned-manifest preflight verification is a separate concern.
 */
export async function resolveVendoredSource(
  ctx: ResolveSkillSourceContext,
): Promise<ResolvedSkillSource> {
  if (ctx.vendoredDir === undefined) {
    throw new Error(
      'vendored skill source requires ctx.vendoredDir (absolute path to the committed pinned copy).',
    );
  }
  const { stagedDir, hash, leftovers } = await stageByContent(ctx.vendoredDir, ctx, 'vendored');
  return { stagedDir, identity: `vendored:${hash}`, leftovers };
}
