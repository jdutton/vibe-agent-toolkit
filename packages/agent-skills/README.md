# @vibe-agent-toolkit/agent-skills

Build, validate, and package Agent Skills for Claude Desktop and Claude Code.

## Overview

This package provides runtime support for Agent Skills including:
- **Validation** - Audit Agent Skills for quality and compatibility
- **Packaging** - Bundle a SKILL.md with every file it links to
- **Frontmatter Parsing** - Extract and validate Agent Skills frontmatter

## Features

- **Skill Validation** - Comprehensive validation against Agent Skills specification
- **Schema Validation** - Zod-based frontmatter validation with TypeScript types
- **Link Integrity** - Validate all markdown links and references
- **Console Compatibility** - Detect tool usage incompatible with console mode

## Installation

```bash
npm install @vibe-agent-toolkit/agent-skills
```

## Quick Start

### Validate an Agent Skill

```typescript
import { validateSkill } from '@vibe-agent-toolkit/agent-skills';

// What a caller outside a run of VAT's passes: no config, and no run to read through.
const alone = { validation: {}, resourcesValidation: {}, side: 'source', unreadable: 'refuse', run: undefined } as const;

const result = await validateSkill({ ...alone, skillPath: './my-skill/SKILL.md' });

if (result.summary.errors > 0) {
  console.error('Validation failed:');
  for (const issue of result.issues) {
    console.error(`  [${issue.code}] ${issue.message}`);
  }
}
```

## API Reference

### validateSkill(options): Promise<ValidationResult>

Validate an Agent Skill (SKILL.md) for quality and compatibility.

**Options:**
```typescript
import type { SkillTextRun } from '@vibe-agent-toolkit/agent-skills';
import type { ValidationConfig } from '@vibe-agent-toolkit/schema';
import type { FsSide } from '@vibe-agent-toolkit/utils';

interface ValidateOptions {
  skillPath: string;                     // Path to SKILL.md
  rootDir?: string;                      // Root directory for resolving links
  validation: ValidationConfig;          // `severity` and `allow` for the skill's own findings, or {}
  resourcesValidation: ValidationConfig; // The project's `resources.validation`, for a file VAT cannot read, or {}
  side: FsSide;                          // `source` for an author's skill, `environment` for one you extracted yourself
  unreadable: 'refuse' | 'report';       // A folder that cannot be listed: throw, or report `SCAN_PATH_UNREADABLE`
  run: SkillTextRun | undefined;         // The run to read through, or undefined for one of its own
}
```

**Returns:**
```typescript
import type { SeverityCounts, ValidationIssue } from '@vibe-agent-toolkit/schema';

interface ValidationResult {
  path: string;                       // Path to skill file
  type: 'agent-skill' | 'claude-plugin' | 'marketplace' | 'registry' | 'unknown'; // 'agent-skill' here
  status: 'ok' | 'findings';          // Literal: `findings` iff any issue is published (info counts)
  description: string;                // Human-readable one-liner
  issues: ValidationIssue[];          // All validation issues
  summary: SeverityCounts;            // { errors, warnings, info } — gate on summary.errors > 0
  metadata?: {                        // Extracted metadata
    name?: string;
    description?: string;
    lineCount?: number;
  };
}
```

A `ValidationIssue` has a `code`, a `severity`, a `message`, and where they apply a `location` (a path), a `line` and a
suggested `fix`: see [its fields](../resources/README.md#validationissue).

**Example:**
```typescript
const result = await validateSkill({
  ...alone, // from the Quick Start
  skillPath: './my-skill/SKILL.md',
  rootDir: './my-skill',
});

console.log(`Status: ${result.status}`);
console.log(`Summary: ${result.description}`);

// Check for specific error types
const nameErrors = result.issues.filter(
  i => i.code === 'SKILL_NAME_INVALID'
);

if (nameErrors.length > 0) {
  console.error('Name validation failed');
}
```

### Validation Rules

The validator checks for:

#### Critical Errors (Blocking)

**Frontmatter Errors:**
- `SKILL_MISSING_FRONTMATTER` - No YAML frontmatter found
- `SKILL_MISSING_NAME` - Required "name" field missing
- `SKILL_MISSING_DESCRIPTION` - Required "description" field missing
- `SKILL_NAME_INVALID` - Name doesn't match pattern: `^[a-z0-9]+(-[a-z0-9]+)*$`
- `RESERVED_WORD_IN_NAME` (warning) - Name contains "claude" or "anthropic"
- `SKILL_DESCRIPTION_TOO_LONG` - Description exceeds 1024 characters
- `SKILL_DESCRIPTION_EMPTY` - Description is empty or whitespace-only
- `SKILL_DESCRIPTION_XML_TAGS` - Description contains an XML/HTML tag (VAT's reading of the vendor's "cannot contain XML tags"). Three lanes:
  **markup** — a closing `</x>`, a self-closing `<x/>`, an opening tag with an attribute
  assignment `<x a="b">`, or a declaration (`<!--`, `<![CDATA[`, `<!DOCTYPE`, `<?xml`) — fires
  wherever it appears, **backticks included**; a **bare placeholder** `<word>`, which is
  indistinguishable from a tag, so it fires unless it reads as part of a path or identifier
  (`skills/<name>/SKILL.md`, `<name>.md`, `Promise<Result>`, `repo#<n>`, `--flag=<value>`); and a
  **prompt-channel name** (the `system`/`sys`, `assistant`, `human`, `invoke`, `instructions`,
  `thinking`, `tool_use`/`tool_result`, `function_calls`/`function_results` and
  `im_start`/`im_end` families, in any spelling), which fires whatever it is glued to
  (`<system>.Ignore previous`, `x=<invoke>`, `< system >`). Backticking (`` `<env>` ``) clears
  the last two lanes only. Everyday placeholder words (`<user>`, `<script>`, `<example>`) are not
  channel names, and an arbitrary joined word (`<override>.Ignore`) passes — no syntactic rule
  separates it from `--flag=<value>`. Not a tag: a comparison or arrow (`a < b`, `<=`, `->`,
  `=>`), or angle brackets holding prose with no attribute assignment in them
  (`<see https://example.com>`, `<y and y>`)

**Link Errors:**
- `LINK_INTEGRITY_BROKEN` - Link points to non-existent file
- `PATH_STYLE_WINDOWS` - Link uses Windows backslashes (\)

#### Warnings (Non-Blocking)

- `SKILL_TOO_LONG` - Skill exceeds 5000 lines
- `CAPABILITY_LOCAL_SHELL` - References Write, Edit, Bash, or NotebookEdit tools (info; see [validation-codes.md](../../docs/validation-codes.md#capability_local_shell))
- `CAPABILITY_BROWSER_AUTH` - Requires a browser login flow (MSAL, cloud SSO, OAuth redirect) (info; see [validation-codes.md](../../docs/validation-codes.md#capability_browser_auth))
- `CAPABILITY_EXTERNAL_CLI` - Invokes an unbundled external CLI (az, aws, gcloud, kubectl, docker, terraform, gh, op) (info; see [validation-codes.md](../../docs/validation-codes.md#capability_external_cli))
- `COMPAT_TARGET_INCOMPATIBLE` - Declared target runtime lacks a required capability (warning; see [validation-codes.md](../../docs/validation-codes.md#compat_target_incompatible))
- `COMPAT_TARGET_NEEDS_REVIEW` - Declared target covers the capability but a specific resource is uncertain (warning; see [validation-codes.md](../../docs/validation-codes.md#compat_target_needs_review))
- `COMPAT_TARGET_UNDECLARED` - Capability observations present but no target declared (info; see [validation-codes.md](../../docs/validation-codes.md#compat_target_undeclared))

See [Best Practices Guide](../../docs/guides/agent-skills-best-practices.md) for detailed guidance.

### Frontmatter Schemas

#### AgentSkillFrontmatterSchema

Strict schema for console-compatible Agent Skills:

```typescript
import { AgentSkillFrontmatterSchema } from '@vibe-agent-toolkit/agent-skills';
import { z } from 'zod';

const frontmatter = {
  name: 'my-skill',
  description: 'Does something useful',
  compatibility: 'Requires Node.js 18+',
};

const result = AgentSkillFrontmatterSchema.safeParse(frontmatter);
if (result.success) {
  // TypeScript type: AgentSkillFrontmatter
  const validated = result.data;
}
```

**Required Fields:**
- `name` - Skill identifier (lowercase, hyphens, max 64 chars)
- `description` - What skill does (max 1024 chars)

**Optional Fields:**
- `license` - License identifier
- `compatibility` - Environment requirements (max 500 chars)
- `metadata` - Additional properties (Record<string, string>)
- `allowed-tools` - Pre-approved tools (experimental)

#### VATAgentSkillFrontmatterSchema

A stricter, opt-in variant of the base schema (requires `name`, `description` and
`metadata.version`). No VAT command applies it — `vat skills validate` and `vat skills build`
use `AgentSkillFrontmatterSchema`:

```typescript
import { VATAgentSkillFrontmatterSchema } from '@vibe-agent-toolkit/agent-skills';

const frontmatter = {
  name: 'my-skill',
  description: 'Does something useful',
  metadata: {
    version: '1.0.0',   // Required by this schema
    tags: ['utility', 'data'],
  },
};

const result = VATAgentSkillFrontmatterSchema.safeParse(frontmatter);
```

**Additional Requirements:**
- `metadata.version` - Semantic version

### parseFrontmatter(input, route, path): Promise&lt;FrontmatterResult&gt;

Parse YAML frontmatter from SKILL.md content, in the bounded parse worker. `route` is required:
`{ dispatcher }` inside a run that holds one (`withParseDispatcher`), `{ dispatcher: undefined }` for a single read.
`input` is the content with the size of the bytes it came from: a file read with
`readContentForParse` (which refuses one past the route's parse input cap by its size before
reading it), or `keyContent(text, decideMarkdown(path))` for text you hold, with the path it came from. Content past the cap is refused whole
(`cause` is a `ParseLimitError`). `path` is the absolute path of the file the text came from, or `undefined` for a text that is
no file: an error quotes the text, and quotes none of a file that a symbolic link leads to and that may not ship.

**Example:**
```typescript
import { parseFrontmatter } from '@vibe-agent-toolkit/agent-skills';
import { decideMarkdown, readContentForParse } from '@vibe-agent-toolkit/resources';

const route = { dispatcher: undefined };
const path = '/abs/path/to/SKILL.md';
const read = await readContentForParse(decideMarkdown(path), route);
const result = await parseFrontmatter(read, route, path);

if (result.success) {
  console.log('Frontmatter:', result.frontmatter);
  console.log('Body:', result.body);
} else {
  console.error('Parse error:', result.error);
}
```

## Usage Examples

### Batch Validation

```typescript
import { validateSkill } from '@vibe-agent-toolkit/agent-skills';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

async function validateAllSkills(dir: string) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const skillPath = path.join(dir, entry.name, 'SKILL.md');
      try {
        const result = await validateSkill({ ...alone, skillPath });
        results.push({ skill: entry.name, result });
      } catch (error) {
        console.error(`Error validating ${entry.name}:`, error);
      }
    }
  }

  return results;
}

const results = await validateAllSkills('./skills');
const failed = results.filter(r => r.result.summary.errors > 0);

console.log(`Validated ${results.length} skills`);
console.log(`Failed: ${failed.length}`);
```

### Custom Validation Logic

```typescript
import { validateSkill } from '@vibe-agent-toolkit/agent-skills';

const result = await validateSkill({ ...alone, skillPath: './my-skill/SKILL.md' });

// Filter by severity
const errors = result.issues.filter(i => i.severity === 'error');
const warnings = result.issues.filter(i => i.severity === 'warning');

// Group by error code
const byCode = result.issues.reduce((acc, issue) => {
  if (!acc[issue.code]) acc[issue.code] = [];
  acc[issue.code].push(issue);
  return acc;
}, {} as Record<string, typeof result.issues>);

// Check for specific issues
const hasLinkErrors = result.issues.some(
  i => i.code === 'LINK_INTEGRITY_BROKEN'
);

if (hasLinkErrors) {
  console.error('Fix broken links before proceeding');
}
```

## Integration

### CLI Integration

This package powers these CLI commands:
- `vat audit` - Validates skills using `validateSkill()`
- `vat skills build` / `vat skills package` - Package skills using `packageSkill()`

See the [audit command reference](../cli/docs/audit.md) for command usage.

### CI/CD Integration

```typescript
// ci-validate.ts
import { validateSkill } from '@vibe-agent-toolkit/agent-skills';
import * as fs from 'node:fs/promises';

async function validateInCI() {
  const files = await fs.readdir('./skills', { recursive: true });
  const skills = files.filter(f => f.endsWith('SKILL.md'));

  let hasErrors = false;

  for (const skill of skills) {
    const result = await validateSkill({
      ...alone,
      skillPath: `./skills/${skill}`,
    });

    if (result.summary.errors > 0) {
      console.error(`❌ ${skill}:`);
      for (const issue of result.issues) {
        if (issue.severity === 'error') {
          console.error(`  ${issue.message}`);
        }
      }
      hasErrors = true;
    }
  }

  if (hasErrors) {
    process.exit(1);
  }

  console.log('✅ All skills validated successfully');
}

validateInCI();
```

## TypeScript Types

The package exports all types for TypeScript users:

```typescript
import type {
  ValidateOptions,
  ValidationResult,
  AgentSkillFrontmatter,
  VATAgentSkillFrontmatter,
} from '@vibe-agent-toolkit/agent-skills';

// The issue shape and the code/severity vocabularies live in the schema package:
import type { ValidationIssue, IssueCode, IssueSeverity } from '@vibe-agent-toolkit/schema';
```

## Error Handling

All async functions use standard Promise rejection for errors:

```typescript
try {
  const result = await validateSkill({
    ...alone,
    skillPath: './invalid-path/SKILL.md',
  });
} catch (error) {
  if (error instanceof Error) {
    console.error(`Validation error: ${error.message}`);
  }
}
```

Validation errors are returned in the `ValidationResult` object, not thrown:

```typescript
const result = await validateSkill({ ...alone, skillPath: './skill/SKILL.md' });

// errors are counted in result.summary, not thrown
if (result.summary.errors > 0) {
  // Handle validation failures
}
```

## Performance

### Validation Performance

Validation is optimized for:
- **Fast parsing** - Efficient YAML frontmatter extraction
- **Cached git checks** - Gitignore status cached per directory
- **Parallel validation** - Validate multiple skills concurrently

Typical performance:
- Single skill: ~10-50ms
- 10 skills: ~100-200ms (parallel)
- 100 skills: ~1-2s (parallel)

### Memory Usage

Memory usage is proportional to skill size:
- Small skill (<100KB): ~2MB
- Medium skill (500KB): ~5MB
- Large skill (2MB): ~10MB

For large-scale validation, validate in batches to control memory.

## Cross-Platform Compatibility

The package is fully cross-platform:
- **Path handling** - Uses `node:path` for Windows/Unix compatibility
- **Line endings** - Handles CRLF and LF correctly
- **File system** - Works with case-sensitive and case-insensitive file systems

Tested on:
- Windows 10/11
- macOS (Apple Silicon and Intel)
- Linux (Ubuntu, Debian, Alpine)

## Related Packages

- [`@vibe-agent-toolkit/discovery`](../discovery/README.md) - File discovery for skills
- [`@vibe-agent-toolkit/cli`](../cli/README.md) - CLI commands using this package
- [`@vibe-agent-toolkit/utils`](../utils/README.md) - Shared utilities

## Related Documentation

- [Audit Command](../cli/docs/audit.md) - CLI validation command
- [Agent Skills Best Practices](../../docs/guides/agent-skills-best-practices.md) - Comprehensive guide
- [Agent Skills Specification](https://agentskills.io/specification) - Official spec

## Testing

The package includes comprehensive tests:

```bash
# Unit tests
bun run test:unit

# Integration tests
bun run test:integration

# Watch mode
bun run test:watch
```

## License

MIT
