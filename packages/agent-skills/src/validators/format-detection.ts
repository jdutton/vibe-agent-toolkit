import * as path from 'node:path';

import { fsFaultOf, LINK_CHAIN_REFUSED_CODE, parseShippedJson, promised, safePath } from '@vibe-agent-toolkit/utils';
import { followedStatSync, followedKindSync } from '@vibe-agent-toolkit/utils/io';

import { readManifestText } from './manifest-text.js';
import type { ResourceFormat, Surface } from './types.js';

const CLAUDE_PLUGIN_DIR_NAME = '.claude-plugin';

/**
 * Whether `target`, beneath the resource directory `root`, resolves to something. Its link chain is
 * read by text first; a refused probe or chain THROWS (never "absent").
 */
function resolvesBeneath(target: string, root: string): boolean {
	return followedKindSync(target, root) !== 'absent';
}

/**
 * Detects the format of a resource at the given path
 *
 * Detection logic:
 * 1. Check if path exists
 * 2. If directory:
 *    - Check for .claude-plugin/plugin.json → plugin
 *    - Check for .claude-plugin/marketplace.json → marketplace
 *    - If both exist:
 *      • Check if marketplace has plugin with source: "./" (co-located pattern) → marketplace
 *      • Otherwise → unknown (truly ambiguous)
 * 3. If file:
 *    - Must have .json extension
 *    - Check filename: installed_plugins.json or known_marketplaces.json
 * 4. Otherwise → unknown
 *
 * Co-located plugin pattern: A marketplace that contains a plugin in the same directory
 * (source: "./" or ".") rather than in a subdirectory. This is valid for single-plugin
 * marketplaces and avoids unnecessary directory nesting.
 *
 * @param resourcePath - Path to the resource to detect
 * @returns ResourceFormat discriminated union
 */
export function detectResourceFormat(
	resourcePath: string,
): Promise<ResourceFormat> {
	return promised(() => detectResourceFormatNow(resourcePath));
}

/** The synchronous body of {@link detectResourceFormat}. */
function detectResourceFormatNow(resourcePath: string): ResourceFormat {
	try {
		// Check if path exists. `resourcePath` is the operator's own input, so it is its own tree;
		// every probe beneath it reads the link chain by text before the kernel follows it.
		const stats = followedStatSync(resourcePath, resourcePath);
		if (stats === undefined) {
			return {
				type: 'unknown',
				path: resourcePath,
				reason: 'Path does not exist',
			};
		}

		// Handle directories
		if (stats.isDirectory()) {
			return detectDirectoryFormat(resourcePath);
		}

		// Handle files
		if (stats.isFile()) {
			return detectFileFormat(resourcePath);
		}

		// Neither file nor directory
		return {
			type: 'unknown',
			path: resourcePath,
			reason: 'Path is neither a file nor a directory',
		};
	} catch (error) {
		// Catch all errors (permission denied, etc.) and return unknown
		const errorMessage =
			error instanceof Error ? error.message : 'Unknown error';
		return {
			type: 'unknown',
			path: resourcePath,
			reason: `Error accessing path: ${errorMessage}`,
		};
	}
}

/**
 * Detects format for directory resources
 */
function detectDirectoryFormat(dirPath: string): ResourceFormat {
	const claudePluginDir = safePath.join(dirPath, CLAUDE_PLUGIN_DIR_NAME);

	// Check if .claude-plugin directory exists
	if (!resolvesBeneath(claudePluginDir, dirPath)) {
		return {
			type: 'unknown',
			path: dirPath,
			reason: 'Directory contains no .claude-plugin subdirectory',
		};
	}

	// Check for both plugin.json and marketplace.json
	const pluginJsonPath = safePath.join(claudePluginDir, 'plugin.json');
	const marketplaceJsonPath = safePath.join(claudePluginDir, 'marketplace.json');

	const hasPlugin = resolvesBeneath(pluginJsonPath, dirPath);
	const hasMarketplace = resolvesBeneath(marketplaceJsonPath, dirPath);

	// Both files exist - check if this is a co-located plugin pattern
	if (hasPlugin && hasMarketplace) {
		try {
			// If marketplace has co-located plugin, treat as marketplace
			if (declaresColocatedPlugin(marketplaceJsonPath)) {
				return {
					type: 'marketplace',
					path: dirPath,
				};
			}
		} catch (error) {
			// The co-located check could not be made. Say so: falling through to the
			// generic "ambiguous" reason reported a marketplace.json that is not JSON
			// (or one the OS refused) as a LAYOUT problem, sending the author to
			// restructure a directory that only needed one file fixed.
			return {
				type: 'unknown',
				path: dirPath,
				reason:
					'Ambiguous: directory contains both plugin.json and marketplace.json, and ' +
					'marketplace.json could not be read to check for the co-located pattern: ' +
					(error instanceof Error ? error.message : String(error)),
			};
		}

		// Truly ambiguous - both files exist but not co-located pattern
		return {
			type: 'unknown',
			path: dirPath,
			reason:
				'Ambiguous: directory contains both plugin.json and marketplace.json (not co-located pattern)',
		};
	}

	// Plugin detected
	if (hasPlugin) {
		return {
			type: 'claude-plugin',
			path: dirPath,
		};
	}

	// Marketplace detected
	if (hasMarketplace) {
		return {
			type: 'marketplace',
			path: dirPath,
		};
	}

	// Has .claude-plugin directory but no recognized files
	return {
		type: 'unknown',
		path: dirPath,
		reason:
			'Directory has .claude-plugin subdirectory but no plugin.json or marketplace.json',
	};
}

/**
 * Detects format for file resources
 */
function detectFileFormat(filePath: string): ResourceFormat {
	const extension = path.extname(filePath);
	const filename = path.basename(filePath);

	// Only accept .json files
	if (extension !== '.json') {
		return {
			type: 'unknown',
			path: filePath,
			reason: 'Not a JSON file',
		};
	}

	// Check for recognized registry filenames (case-sensitive, exact match)
	if (filename === 'installed_plugins.json') {
		return {
			type: 'installed-plugins-registry',
			path: filePath,
			filename,
		};
	}

	if (filename === 'known_marketplaces.json') {
		return {
			type: 'known-marketplaces-registry',
			path: filePath,
			filename,
		};
	}

	// JSON file but not a recognized registry
	return {
		type: 'unknown',
		path: filePath,
		reason: 'JSON file but not a recognized registry',
	};
}

/**
 * Enumerate all manifest surfaces present at a directory's root layer.
 *
 * Unlike {@link detectResourceFormat} (single-answer), this returns every
 * recognized manifest found in the same directory. A skill-claude-plugin
 * (root SKILL.md + .claude-plugin/plugin.json) returns two surfaces; a
 * canonical plugin layout returns one (SKILL.md lives under skills/<name>/,
 * not at the plugin root, so no agent-skill surface at this level).
 *
 * Detection rules (independent, all applied):
 * - `<dir>/SKILL.md` exists → { type: 'agent-skill', path: <dir>/SKILL.md }
 * - `<dir>/.claude-plugin/plugin.json` exists → { type: 'claude-plugin', path: <dir> }
 * - `<dir>/.claude-plugin/marketplace.json` exists → { type: 'marketplace', path: <dir> }
 *
 * Returns `[]` for nonexistent paths, files, or directories with no recognized manifests.
 * A path that is there and REFUSED (a `stat` the OS will not answer, a
 * marketplace.json it will not hand over) rejects instead: `[]` is "no surfaces
 * here", and an audit that read a refusal as that exited 0 over a tree it never saw.
 * But a SKILL.md at the end of a link chain VAT will not follow is a surface: its own validator refuses it, and that
 * costs nothing beside it.
 *
 * @param dirPath - Absolute path to a directory
 * @returns Array of surfaces in enumerator-stable order (skill, plugin, marketplace)
 */
export function enumerateSurfaces(dirPath: string): Promise<Surface[]> {
	return promised(() => enumerateSurfacesNow(dirPath));
}

/** The synchronous body of {@link enumerateSurfaces}. */
function enumerateSurfacesNow(dirPath: string): Surface[] {
	// `dirPath` is the operator's own input: its own tree.
	const stats = followedStatSync(dirPath, dirPath);
	if (stats?.isDirectory() !== true) {
		return [];
	}

	const surfaces: Surface[] = [];

	const skillPath = safePath.join(dirPath, 'SKILL.md');
	if (isSkillThere(skillPath, dirPath)) {
		surfaces.push({ type: 'agent-skill', path: skillPath });
	}

	const pluginJsonPath = safePath.join(dirPath, CLAUDE_PLUGIN_DIR_NAME, 'plugin.json');
	const marketplaceJsonPath = safePath.join(dirPath, CLAUDE_PLUGIN_DIR_NAME, 'marketplace.json');
	const hasPlugin = resolvesBeneath(pluginJsonPath, dirPath);
	const hasMarketplace = resolvesBeneath(marketplaceJsonPath, dirPath);

	// Co-located plugin/marketplace pattern: when both plugin.json and
	// marketplace.json are present AND the marketplace references the current
	// directory via `source: "./"`, detectResourceFormat collapses to a single
	// `marketplace` surface. Preserve that collapse here so a co-located
	// marketplace does not produce two parallel results (marketplace AND plugin).
	const isColocated = hasPlugin && hasMarketplace && isColocatedMarketplace(marketplaceJsonPath);

	if (hasPlugin && !isColocated) {
		surfaces.push({ type: 'claude-plugin', path: dirPath });
	}

	if (hasMarketplace) {
		surfaces.push({ type: 'marketplace', path: dirPath });
	}

	return surfaces;
}

/** {@link resolvesBeneath}, where a link VAT will not follow to its end is there. */
function isSkillThere(skillPath: string, root: string): boolean {
	try {
		return resolvesBeneath(skillPath, root);
	} catch (error) {
		if (fsFaultOf(error)?.errno === LINK_CHAIN_REFUSED_CODE) return true;
		throw error;
	}
}

/**
 * {@link declaresColocatedPlugin}, where a marketplace.json that is not JSON, or is a directory, is
 * "not co-located" (there is no plugin list to consult). One the OS refused to
 * hand over is not that, and propagates.
 */
function isColocatedMarketplace(marketplaceJsonPath: string): boolean {
	try {
		return declaresColocatedPlugin(marketplaceJsonPath);
	} catch (error) {
		if (error instanceof SyntaxError || fsFaultOf(error)?.faultClass === 'wrong-type') return false;
		throw error;
	}
}

/**
 * Whether marketplace.json declares a plugin with `source` pointing at the
 * current directory (`./`, `.`, etc.): a single-directory marketplace that owns
 * the co-located plugin. The one read of the file here, and it never answers for
 * a file it could not read.
 *
 * @throws SyntaxError when the file is not JSON; the file-system error when it is refused
 */
function declaresColocatedPlugin(marketplaceJsonPath: string): boolean {
	// `null` is JSON too: a manifest of the wrong shape is for the validators to report.
	const data = parseShippedJson(readManifestText(marketplaceJsonPath), 'claude-loads-a-mark') as Record<string, unknown> | null;
	const plugins = data?.['plugins'];
	return Array.isArray(plugins) && plugins.some(isInCurrentDirectory);
}

/** Whether a marketplace's plugin entry has the marketplace's own directory as its source. */
function isInCurrentDirectory(plugin: unknown): boolean {
	if (typeof plugin !== 'object' || plugin === null) return false;
	const source = (plugin as Record<string, unknown>)['source'];
	// Only a local path can be co-located; a URL or GitHub source is an object, and remote.
	if (typeof source !== 'string') return false;
	return source === './' || source === '.' || source === '.\\' || source === '';
}
