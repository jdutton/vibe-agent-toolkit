import { dirname } from 'node:path';

import { CODE_REGISTRY, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation, promised } from '@vibe-agent-toolkit/utils';
import { outside } from '@vibe-agent-toolkit/utils/io';
import type { z } from 'zod';

import {
	detectInstalledPluginsRegistryDrift,
	InstalledPluginsRegistrySchema,
	type RegistryShapeDrift,
} from '../schemas/installed-plugins-registry.js';
import {
	detectKnownMarketplacesRegistryDrift,
	KnownMarketplacesRegistrySchema,
} from '../schemas/known-marketplaces-registry.js';

import { type AnchorRootOptions, resolveAnchorRoot } from './anchor-root.js';
import { manifestReadFailure } from './marketplace-validator.js';
import type { ValidationResult } from './types.js';
import { manifestResult } from './unread-parts.js';
import { generateFixSuggestion } from './validation-utils.js';

const REGISTRY_TYPE = 'registry' as const;
const REGISTRY_FILE_NOT_FOUND_MESSAGE = 'Registry file not found';

/**
 * Common validation logic for registry files
 */
function validateRegistryFile(
	filePath: string,
	schema: z.ZodType,
	locationRoot: string | undefined,
	/**
	 * Reports what the schema's `.passthrough()` absorbed. Registries VAT does not
	 * own are parsed liberally; this is what keeps that liberality visible instead
	 * of silently blind to Claude Code evolving the file.
	 */
	detectDrift?: (data: unknown) => RegistryShapeDrift[],
): ValidationResult {
	const issues: ValidationIssue[] = [];
	// Anchor contract: `location` is relative to the run's ONE stated root. When
	// no run root is supplied, registry files are pointed at directly, so the
	// enclosing project is discovered the same way the skills lane discovers it.
	const anchorRoot = resolveAnchorRoot(locationRoot, dirname(filePath));
	const location = issueLocation(filePath, anchorRoot);
	/** The result when every finding says that the file could not be used. */
	const unusable = (halted?: string): ValidationResult =>
		manifestResult(filePath, REGISTRY_TYPE, { issues, unusable: issues, manifest: filePath, locationRoot: anchorRoot }, halted);

	// One read decides missing / unreadable / unparseable — see manifestReadFailure.
	let content: string;
	try {
		content = outside.readFileSync('claudeSettings', filePath).toString('utf-8');
	} catch (error) {
		const halted = manifestReadFailure(error, location, {
			code: 'REGISTRY_MISSING_FILE',
			message: REGISTRY_FILE_NOT_FOUND_MESSAGE,
			fix: 'Create the registry file at the specified path',
		});
		issues.push(halted);
		return unusable(halted.code === 'REGISTRY_MISSING_FILE' ? REGISTRY_FILE_NOT_FOUND_MESSAGE : 'Registry file unreadable');
	}

	let data: unknown;
	try {
		data = JSON.parse(content);
	} catch (error) {
		issues.push({
			severity: 'error',
			code: 'REGISTRY_INVALID_JSON',
			message: `Failed to parse registry file: ${error instanceof Error ? error.message : 'Unknown error'}`,
			location,
			fix: 'Fix JSON syntax errors in the registry file',
		});

		return unusable('Registry file is invalid JSON');
	}

	// Validate against schema
	const result = schema.safeParse(data);
	if (result.success) {
		// Only meaningful once the file is structurally sound — drift observations
		// on a malformed registry would be noise on top of real errors.
		for (const drift of detectDrift?.(data) ?? []) {
			issues.push({
				severity: CODE_REGISTRY.REGISTRY_SHAPE_DRIFT.defaultSeverity,
				code: 'REGISTRY_SHAPE_DRIFT',
				message: drift.message,
				location,
				field: drift.field,
				fix: CODE_REGISTRY.REGISTRY_SHAPE_DRIFT.fix,
				reference: CODE_REGISTRY.REGISTRY_SHAPE_DRIFT.reference,
			});
		}
	} else {
		for (const zodIssue of result.error.issues) {
			issues.push({
				severity: 'error',
				code: 'REGISTRY_INVALID_SCHEMA',
				message: zodIssue.message,
				location,
				field: zodIssue.path.join('.'),
				fix: generateFixSuggestion(zodIssue),
			});
		}
	}

	return result.success
		? manifestResult(filePath, REGISTRY_TYPE, { issues, unusable: [], manifest: filePath, locationRoot: anchorRoot })
		: unusable();
}

/**
 * Validate an installed plugins registry file
 *
 * @param filePath - Absolute path to installed_plugins.json file
 * @param options - Anchor base for emitted locations (see {@link AnchorRootOptions})
 * @returns Validation result with issues
 */
export function validateInstalledPluginsRegistry(
	filePath: string,
	options?: AnchorRootOptions,
): Promise<ValidationResult> {
	return promised(() => validateRegistryFile(
		filePath,
		InstalledPluginsRegistrySchema,
		options?.locationRoot,
		detectInstalledPluginsRegistryDrift,
	));
}

/**
 * Validate a known marketplaces registry file
 *
 * @param filePath - Absolute path to known_marketplaces.json file
 * @param options - Anchor base for emitted locations (see {@link AnchorRootOptions})
 * @returns Validation result with issues
 */
export function validateKnownMarketplacesRegistry(
	filePath: string,
	options?: AnchorRootOptions,
): Promise<ValidationResult> {
	return promised(() => validateRegistryFile(
		filePath,
		KnownMarketplacesRegistrySchema,
		options?.locationRoot,
		detectKnownMarketplacesRegistryDrift,
	));
}
