/**
 * Frontmatter validation using JSON Schema.
 *
 * IMPORTANT: This module uses AJV specifically for validating arbitrary
 * user-provided JSON Schemas against frontmatter data. For all TypeScript
 * validation and internal schemas, use Zod instead.
 *
 * Why AJV here?
 * - Users provide standard JSON Schema files for frontmatter validation
 * - AJV is the industry standard JSON Schema validator
 * - Zod is for TypeScript type safety + runtime validation
 *
 * Every schema is loaded and compiled by `schema-loader.ts` (`loadSchema`,
 * `compileSchema`); this module validates documents against the result. See
 * `.claude/rules/schema-strictness.md` for the full list of Ajv call sites.
 */

import { createRegistryIssue, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation } from '@vibe-agent-toolkit/utils';

import { compileSchema, type CompiledSchema } from './schema-loader.js';
import type { ValidationMode } from './schemas/project-config.js';
import { locationRoot } from './utils.js';

/**
 * Validate frontmatter against an already-compiled schema.
 *
 * Identical in output to {@link validateFrontmatter}; this is the entry point
 * for callers that validate many documents against one schema.
 *
 * @param frontmatter - Parsed frontmatter object (or undefined if no frontmatter)
 * @param compiled - From `loadSchema` or `compileSchema`
 * @param resourcePath - File path for error reporting
 * @param schemaPath - Path to schema file (for error context)
 * @param projectRoot - Project root for computing relative issue locations
 * @returns Array of validation issues (empty if valid)
 */
export function validateCompiledFrontmatter(
  frontmatter: Record<string, unknown> | undefined,
  compiled: CompiledSchema,
  resourcePath: string,
  schemaPath?: string,
  projectRoot?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const { validate } = compiled;
  const { mode } = compiled.options;

  // Case 1: No frontmatter present. Whether the schema accepts that is the
  // compiled validator's call on an empty object: a `required` reached through a
  // root `$ref` or an `allOf` counts as much as one written at the root. The
  // message is the validator's own words: a `required` inside `anyOf` is one
  // choice among several, not a demand for every name.
  if (!frontmatter) {
    if (validate({}) || !validate.errors) return issues;
    const said = [...new Set(validate.errors.map((error) => error.message ?? error.keyword))];
    const demand = `Schema rejects an empty document: ${said.join('; ')}`;
    const schemaContext = schemaPath ? ` (schema: ${schemaPath}, mode: ${mode})` : '';
    issues.push(
      createRegistryIssue('FRONTMATTER_MISSING', `No frontmatter found in file. ${demand}${schemaContext}`, {
        location: issueLocation(resourcePath, locationRoot(projectRoot)),
        line: 1,
      }),
    );
    return issues;
  }

  // Case 2: Frontmatter present, validate against schema
  const valid = validate(frontmatter);

  if (valid || !validate.errors) {
    return issues;
  }

  // Format validation errors with helpful messages
  for (const error of validate.errors) {
    const message = formatValidationError(error, frontmatter, mode, schemaPath);
    issues.push(
      createRegistryIssue('FRONTMATTER_SCHEMA_ERROR', message, {
        location: issueLocation(resourcePath, locationRoot(projectRoot)),
        line: 1,
      }),
    );
  }

  return issues;
}

/**
 * Validate frontmatter against a JSON Schema, compiling the schema on the spot.
 *
 * One-shot convenience over `compileSchema` +
 * {@link validateCompiledFrontmatter}. **Do not call this in a loop over
 * documents sharing a schema** — that recompiles the schema per document. Use
 * the two-step form there instead.
 *
 * Behavior:
 * - Missing frontmatter: an error when the compiled schema rejects an empty
 *   object (a `required` reached through a `$ref` or an `allOf` counts), in the
 *   validator's own words
 * - Extra fields: allowed unless the schema closes the object
 *   (`additionalProperties: false`)
 * - Type mismatches: always reported as errors
 * - Permissive mode (schema layering): every object schema at the root and
 *   under `properties`, `allOf`, `anyOf`, `oneOf` and `items` admits properties
 *   it does not name; a schema-valued `additionalProperties` still applies
 *   (`schema-permissive.ts`)
 *
 * @param frontmatter - Parsed frontmatter object (or undefined if no frontmatter)
 * @param schema - JSON Schema object
 * @param resourcePath - File path for error reporting
 * @param mode - Validation mode: 'strict' (default) or 'permissive'
 * @param schemaPath - Path to schema file (for error context)
 * @param projectRoot - Project root for computing relative issue locations
 * @returns Array of validation issues (empty if valid)
 *
 * @example
 * ```typescript
 * const schema = {
 *   type: 'object',
 *   required: ['title'],
 *   properties: { title: { type: 'string' } }
 * };
 * const issues = validateFrontmatter(
 *   frontmatter,
 *   schema,
 *   '/docs/guide.md',
 *   'strict',
 *   '/schema.json'
 * );
 * ```
 */
export function validateFrontmatter(
  frontmatter: Record<string, unknown> | undefined,
  schema: object,
  resourcePath: string,
  mode: ValidationMode = 'strict',
  schemaPath?: string,
  projectRoot?: string,
): ValidationIssue[] {
  return validateCompiledFrontmatter(
    frontmatter,
    compileSchema(schema, { mode, strictSchema: false }),
    resourcePath,
    schemaPath,
    projectRoot,
  );
}

/**
 * Format AJV validation error into helpful message
 *
 * @param error - AJV error object
 * @param frontmatter - Frontmatter data
 * @param mode - Validation mode (strict/permissive)
 * @param schemaPath - Path to schema file (for error context)
 * @returns Formatted error message
 */
function formatValidationError(
  error: { instancePath: string; keyword: string; message?: string; params?: Record<string, unknown> },
  frontmatter: Record<string, unknown>,
  mode: ValidationMode,
  schemaPath?: string
): string {
  const field = error.instancePath.replace(/^\//, '') || 'root';
  const fieldName = field === 'root' ? '(root)' : field;

  // Get the actual invalid value
  const actualValue = field === 'root' ? frontmatter : getNestedValue(frontmatter, field);
  const actualValueStr = actualValue === undefined ? 'undefined' : JSON.stringify(actualValue);

  let message = `Frontmatter validation failed for '${fieldName}' (got: ${actualValueStr})`;

  // Add context based on error type
  if (error.keyword === 'enum' && error.params?.['allowedValues']) {
    const allowed = (error.params['allowedValues'] as unknown[])
      .map((v: unknown) => JSON.stringify(v))
      .join(', ');
    message += `. Expected one of: ${allowed}`;
  } else if (error.keyword === 'pattern' && error.params?.['pattern']) {
    // Convert to string directly in template to avoid SonarQube warning
    message += `. Must match pattern: ${JSON.stringify(error.params['pattern'])}`;
  } else if (error.keyword === 'type' && error.params?.['type']) {
    // Convert to string directly in template to avoid SonarQube warning
    message += `. Expected type: ${JSON.stringify(error.params['type'])}`;
  } else if (error.keyword === 'required' && error.params?.['missingProperty']) {
    // Convert to string directly in template to avoid SonarQube warning
    message += `. Missing required property: ${JSON.stringify(error.params['missingProperty'])}`;
  } else if (error.message) {
    message += `. ${error.message}`;
  }

  // Add schema context to help users understand the requirement
  const schemaContext = schemaPath ? ` (schema: ${schemaPath}, mode: ${mode})` : '';
  message += schemaContext;

  return message;
}

/**
 * Get nested value from object using dot-separated path
 *
 * @param obj - Object to get value from
 * @param path - Dot-separated path (e.g., "user.name")
 * @returns Value at path or undefined
 */
function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  // eslint-disable-next-line local/no-hardcoded-path-split -- JSON Schema instancePath uses forward slashes (not file paths)
  const parts = path.split('/').filter(Boolean);
  let current: unknown = obj;

  for (const part of parts) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}
