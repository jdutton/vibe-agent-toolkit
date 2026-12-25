import { describe, it, expect } from 'vitest';

import { detectMarketplacePluginSourceMissing } from '../../../src/inventory/detectors/marketplace-source-missing.js';
import type { MarketplaceInventory, PluginRef } from '../../../src/inventory/index.js';

/** Root every emitted `location` is relative to. */
const PROJECT_ROOT = '/abs';

function makePluginRef(manifestPath: string, source: PluginRef['source'], exists: boolean): PluginRef {
	return { manifestPath, resolvedPath: `/abs/${manifestPath}`, exists, source };
}

function makeMarketplace(plugins: PluginRef[]): MarketplaceInventory {
	return {
		kind: 'marketplace',
		vendor: 'claude-code',
		path: '/home/user/marketplace',
		parseErrors: [],
		manifest: { name: 'test-market' },
		declared: { plugins },
		discovered: { plugins: [] },
	};
}

describe('detectMarketplacePluginSourceMissing', () => {
	it('returns no issues when there are no plugins', () => {
		expect(detectMarketplacePluginSourceMissing(makeMarketplace([]), PROJECT_ROOT)).toEqual([]);
	});

	it('returns no issues when all path-sourced plugins exist', () => {
		const inv = makeMarketplace([makePluginRef('plugins/my-plugin', 'path', true)]);
		expect(detectMarketplacePluginSourceMissing(inv, PROJECT_ROOT)).toEqual([]);
	});

	it('returns one issue for a missing path-sourced plugin', () => {
		const inv = makeMarketplace([makePluginRef('plugins/missing-plugin', 'path', false)]);
		const issues = detectMarketplacePluginSourceMissing(inv, PROJECT_ROOT);
		expect(issues).toHaveLength(1);
		expect(issues[0]?.code).toBe('MARKETPLACE_PLUGIN_SOURCE_MISSING');
		expect(issues[0]?.severity).toBe('error');
		expect(issues[0]?.message).toContain('plugins/missing-plugin');
		expect(issues[0]?.message).toContain('the path does not exist');
	});

	it('does not say that a source is absent when it was refused, which resolves to the manifest', () => {
		const refused = { ...makePluginRef('../elsewhere', 'path', false), resolvedPath: '/home/user/marketplace/.claude-plugin/marketplace.json' };
		const [issue] = detectMarketplacePluginSourceMissing(makeMarketplace([refused]), '/home/user/marketplace');
		expect(issue?.message).toContain('"../elsewhere" but that is not a directory inside the marketplace');
		expect(issue?.location).toBe('.claude-plugin/marketplace.json');
	});

	it.each(['git', 'npm', 'unknown'] as const)(
		'returns no issues for %s-sourced plugins even when they do not exist',
		source => {
			const inv = makeMarketplace([makePluginRef('some/path', source, false)]);
			expect(detectMarketplacePluginSourceMissing(inv, PROJECT_ROOT)).toEqual([]);
		},
	);

	it('returns one issue per missing path-sourced plugin', () => {
		const inv = makeMarketplace([
			makePluginRef('plugins/a', 'path', false),
			makePluginRef('plugins/b', 'path', true),
			makePluginRef('plugins/c', 'path', false),
			makePluginRef('plugins/d', 'git', false),
		]);
		const issues = detectMarketplacePluginSourceMissing(inv, PROJECT_ROOT);
		expect(issues).toHaveLength(2);
		for (const issue of issues) {
			expect(issue.code).toBe('MARKETPLACE_PLUGIN_SOURCE_MISSING');
			expect(issue.severity).toBe('error');
		}
	});
});
