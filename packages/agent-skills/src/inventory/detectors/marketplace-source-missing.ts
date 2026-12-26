/**
 * Detector: MARKETPLACE_PLUGIN_SOURCE_MISSING
 *
 * Pure function — no I/O. Consumes a MarketplaceInventory and returns a
 * ValidationIssue for each path-sourced plugin declaration that names no
 * directory in the marketplace: one that is not there, or one whose spelling
 * was refused, which resolves to the manifest itself. Git/npm/unknown source types are out of scope
 * and are silently skipped.
 */

import { anchoredAt, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation, safePath } from '@vibe-agent-toolkit/utils';

import type { MarketplaceInventory } from '../types.js';

export function detectMarketplacePluginSourceMissing(inv: MarketplaceInventory, locationRoot: string): ValidationIssue[] {
	const manifest = safePath.join(inv.path, '.claude-plugin', 'marketplace.json');
	return inv.declared.plugins
		.filter(p => p.source === 'path' && !p.exists)
		.map(p => ({
			severity: 'error' as const,
			code: 'MARKETPLACE_PLUGIN_SOURCE_MISSING' as const,
			...anchoredAt(`Marketplace declares plugin with source "${p.manifestPath}" but ${safePath.relative(manifest, p.resolvedPath) === '' ? 'that is not a directory inside the marketplace' : 'the path does not exist'}.`, issueLocation(p.resolvedPath, locationRoot)),
			fix: 'Correct the source path or remove the entry from marketplace.plugins[].',
		}));
}
