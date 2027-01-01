/** A plugin's folder copied as a build copies it: planned, refused for what may not ship, then written. */

import { copyPlannedPlugin, planPluginCopy, type PluginCopyOptions, type TreeCopyResult } from '../../src/commands/claude/plugin/tree-copy.js';
import { refuseForAll } from '../../src/utils/shipped-input.js';

/** The plugin's own folder is the project unless one is named. */
export interface TreeCopyOptions extends Omit<PluginCopyOptions, 'projectRoot'> {
  readonly projectRoot?: string;
  readonly destDir: string;
}

export async function treeCopyPlugin({ destDir, projectRoot, ...options }: TreeCopyOptions): Promise<TreeCopyResult> {
  const plan = await planPluginCopy({ ...options, projectRoot: projectRoot ?? options.sourceDir });
  if (plan.badLinks !== undefined) throw plan.badLinks;
  refuseForAll(plan.refused.values());
  return copyPlannedPlugin(plan, destDir);
}
