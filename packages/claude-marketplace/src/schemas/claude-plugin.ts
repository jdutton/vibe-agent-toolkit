import { keyedRecord, textUpTo, toJsonSchema } from '@vibe-agent-toolkit/schema';
import { z } from 'zod';

/**
 * Schema for .claude-plugin/plugin.json manifest
 * Based on official Claude Code documentation
 * @see https://code.claude.com/docs/en/plugins-reference
 */

/**
 * Component path schemas per official Claude Code plugin spec.
 * @see https://code.claude.com/docs/en/plugins-reference#component-path-fields
 *
 * Path-only fields (commands, agents, skills, outputStyles): string | string[]
 * Config-capable fields (hooks, mcpServers, lspServers): string | string[] | object
 */
const ComponentPathsSchema = z.union([
  z.string(),
  z.array(z.string()),
]);

const ComponentPathsOrConfigSchema = z.union([
  z.string(),
  z.array(z.string()),
  keyedRecord(z.string(), z.unknown()),
]);

export const ClaudePluginSchema = z
  .looseObject({
    name: z
      .string()
      .min(1, 'Plugin name is required')
      .max(64, 'Plugin name must be 64 characters or less')
      .regex(
        /^[a-z0-9]+(-[a-z0-9]+)*$/, // eslint-disable-line security/detect-unsafe-regex -- Simple pattern with bounded length, safe from ReDoS
        'Plugin name must be lowercase alphanumeric with hyphens'
      )
      .describe('Unique plugin identifier (required if manifest exists)'),

    version: z
      .string()
      .regex(
        /^\d+\.\d+\.\d+(-[\w.]+)?$/, // eslint-disable-line security/detect-unsafe-regex -- Simple semver pattern, bounded, safe from ReDoS
        'Version must follow semver format (e.g., 1.0.0 or 1.0.0-rc.1)'
      )
      .optional()
      .describe('Semantic version with optional pre-release suffix'),

    description: textUpTo(1024, 'Description must be 1024 characters or less')
      .min(1)
      .optional()
      .describe('Human-readable description of plugin functionality (optional)'),

    author: z
      .looseObject({
        name: z.string().optional(),
        email: z.email().optional(),
        url: z.url().optional(),
      }) /* Claude Code plugin manifest — Anthropic owns this shape; an unknown key is theirs to add */
      .optional()
      .describe('Plugin author information'),

    homepage: z.url().optional().describe('Plugin homepage URL'),
    repository: z.url().optional().describe('Source repository URL'),
    license: z.string().optional().describe('License identifier (e.g., MIT)'),
    keywords: z
      .array(z.string())
      .optional()
      .describe('Search keywords for plugin discovery'),

    // Component paths (all optional) — per official spec, string | string[] or string | string[] | object
    commands: ComponentPathsSchema.optional().describe('Command files or directories'),
    skills: ComponentPathsSchema.optional().describe('Skill directories'),
    agents: ComponentPathsSchema.optional().describe('Agent files or directories'),
    hooks: ComponentPathsOrConfigSchema.optional().describe('Hook config path(s) or inline config'),
    mcpServers: ComponentPathsOrConfigSchema.optional().describe('MCP server config path(s) or inline config'),
    outputStyles: ComponentPathsSchema.optional().describe('Output style files or directories'),
    lspServers: ComponentPathsOrConfigSchema.optional().describe('LSP server config path(s) or inline config'),
  }) // Accept unknown fields — official spec evolves
  .describe('Claude Code plugin manifest structure');

export type ClaudePlugin = z.infer<typeof ClaudePluginSchema>;

/**
 * JSON Schema representation of ClaudePluginSchema
 * For external tools and documentation
 */
export const ClaudePluginJsonSchema = toJsonSchema(ClaudePluginSchema, {
  name: 'ClaudePluginManifest',
  target: 'draft-07',
});
