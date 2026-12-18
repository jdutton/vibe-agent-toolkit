# Per-Collection Resource Validation

> Validate frontmatter in markdown files using JSON Schemas, organized by collections

## Overview

The resources package supports per-collection frontmatter validation, allowing you to:
- Group markdown files into collections (guides, documentation, skills, etc.)
- Define frontmatter schemas per collection
- Validate frontmatter fields, types, and patterns
- Choose strict or permissive validation modes (default: permissive)
- Split a schema across files with `$ref`

**Real-world example**: This toolkit uses collections to validate its own documentation, guides, and package READMEs.

## Quick Start

### 1. Define Collections in Config

Create `vibe-agent-toolkit.config.yaml` at project root:

```yaml
resources:
  collections:
    guides:
      include: ["docs/guides/**/*.md"]
      validation:
        frontmatterSchema: "schemas/guide-frontmatter.json"
        mode: strict  # No extra fields allowed

    documentation:
      include: ["docs/**/*.md"]
      validation:
        frontmatterSchema: "schemas/doc-frontmatter.json"
        mode: permissive  # Extra fields allowed

    skills:
      include: ["**/*-SKILL.md"]
      validation:
        frontmatterSchema: "schemas/skill-frontmatter.json"
        mode: strict
```

### 2. Create JSON Schemas

**Example: `schemas/guide-frontmatter.json`**

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "required": ["title", "category"],
  "additionalProperties": false,
  "properties": {
    "title": {
      "type": "string",
      "minLength": 1,
      "description": "Guide title"
    },
    "category": {
      "enum": ["getting-started", "advanced", "reference"],
      "description": "Guide category"
    },
    "tags": {
      "type": "array",
      "items": { "type": "string" },
      "description": "Optional tags"
    }
  }
}
```

**Example: `schemas/skill-frontmatter.json`**

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "required": ["name", "description", "version"],
  "additionalProperties": false,
  "properties": {
    "name": {
      "type": "string",
      "pattern": "^[a-z0-9-]+$",
      "description": "Skill name in kebab-case"
    },
    "description": {
      "type": "string",
      "minLength": 20,
      "description": "Clear description (min 20 chars)"
    },
    "version": {
      "type": "string",
      "pattern": "^\\d+\\.\\d+\\.\\d+$",
      "description": "Semantic version (e.g., 1.0.0)"
    }
  }
}
```

### 3. Add Frontmatter to Markdown Files

**Example: `docs/guides/getting-started.md`**

```markdown
---
title: Getting Started with VAT
category: getting-started
tags: [beginner, setup]
---

# Getting Started

Your guide content here...
```

### 4. Validate

```bash
vat resources validate

# Output shows any frontmatter validation errors:
# docs/guides/advanced-guide.md:1:1: error: Frontmatter validation failed for 'category' (got: "advanced-topics"). Expected one of: "getting-started", "advanced", "reference"
```

## Validation Modes

A collection that sets no `mode` validates in `permissive` mode.

### Strict Mode (`mode: strict`)

**Behavior**: Only fields defined in schema are allowed. Extra fields cause validation errors.

**Use when**: You want tight control over frontmatter structure (skills, API docs, structured content).

**Schema requirement**: Set `"additionalProperties": false`

**Example error**:
```
error: Frontmatter validation failed for '(root)'. Additional property 'custom_field' is not allowed
```

### Permissive Mode (`mode: permissive`)

**Behavior**: Fields defined in schema are validated, but extra fields are allowed.

**Use when**: You want flexibility for team-specific metadata while enforcing minimum requirements.

**Schema requirement**: none. In every file of the `$ref` closure, permissive mode gives every
object schema (`"type": "object"`, or one with `properties`) `"additionalProperties": true`: at the
root of the file and under `properties`, `allOf`, `anyOf`, `oneOf` and `items`. A schema-valued
`additionalProperties` or `unevaluatedProperties` is a constraint, not a closure: it is kept, and
the object schemas inside it are opened the same way. Nothing else is walked: an object schema under
`$defs`/`definitions`, `not`, `if`/`then`/`else`, `patternProperties` or the other keywords is left
as written, and `"unevaluatedProperties": false` is left as written too.

**Example**: Documentation with required title/description, but teams can add custom fields:

```yaml
collections:
  documentation:
    include: ["docs/**/*.md"]
    validation:
      frontmatterSchema: "schemas/doc-frontmatter.json"
      mode: permissive  # Allow custom fields
```

```markdown
---
title: My Doc
description: Overview
custom_team_field: value  # Allowed in permissive mode
---
```

## Multi-Collection Support

A resource can belong to multiple collections if it matches multiple patterns:

```yaml
resources:
  collections:
    all-docs:
      include: ["docs/**/*.md"]
      validation:
        frontmatterSchema: "schemas/base-doc.json"
        mode: permissive

    guides:
      include: ["docs/guides/**/*.md"]
      validation:
        frontmatterSchema: "schemas/guide-frontmatter.json"
        mode: strict
```

A file like `docs/guides/setup.md` matches both collections and must satisfy both schemas.

## Schema Patterns

### Minimum Required Fields

Most common pattern - require essential fields, allow extras:

```json
{
  "type": "object",
  "required": ["title", "description"],
  "properties": {
    "title": { "type": "string", "minLength": 1 },
    "description": { "type": "string" }
  }
}
```

Use with `mode: permissive` to allow custom fields.

### Enum Validation

Restrict fields to specific values:

```json
{
  "properties": {
    "status": {
      "enum": ["draft", "review", "published", "archived"]
    },
    "priority": {
      "enum": ["low", "medium", "high"]
    }
  }
}
```

### Pattern Validation

Enforce formats like kebab-case, semantic versions, URLs:

```json
{
  "properties": {
    "slug": {
      "type": "string",
      "pattern": "^[a-z0-9-]+$",
      "description": "URL-friendly slug (kebab-case)"
    },
    "version": {
      "type": "string",
      "pattern": "^\\d+\\.\\d+\\.\\d+$"
    },
    "source_url": {
      "type": "string",
      "format": "uri"
    }
  }
}
```

### Length Constraints

Ensure descriptions are meaningful:

```json
{
  "properties": {
    "description": {
      "type": "string",
      "minLength": 20,
      "maxLength": 500
    }
  }
}
```

## Frontmatter link validation

When a collection's frontmatter schema declares a URI-family `format` on a field — `uri-reference`, `uri`, `iri-reference`, or `iri` — VAT walks every matching value and runs it through the same engine that validates markdown `[](href)` links:

- Relative paths are resolved against the source file's directory and checked for existence.
- `#anchor` fragments are validated against the target file's headings.
- Gitignore safety is enforced: non-ignored files cannot reference gitignored targets.
- Absolute `http(s)://` URLs feed into the existing external URL health check (when `checkUrlLinks: true` is set on the collection); otherwise they're silently skipped.
- `mailto:` values are silently skipped.
- Unknown URI schemes (`tel:`, `javascript:`, etc.) emit `FRONTMATTER_UNKNOWN_LINK` (a `warning` by default).

### Recommended pattern

Declare `format: "uri-reference"` on path-shaped fields:

```json
{
  "type": "object",
  "properties": {
    "parent_prd": { "type": "string", "format": "uri-reference" },
    "adr_citations": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "adr": { "type": "string", "format": "uri-reference" },
          "note": { "type": "string" }
        }
      }
    }
  }
}
```

### Enforcing locality (no absolute URLs allowed)

`format: "uri-reference"` accepts both relative and absolute URI references per spec. To require local paths, add a `pattern`:

```json
{
  "type": "string",
  "format": "uri-reference",
  "pattern": "^[^:]+\\.md(#.+)?$"
}
```

Pattern violations are reported by the AJV pass; broken local references by the link-validator pass. Both produce errors.

### Opting out

Per-collection:

```yaml
collections:
  external-docs:
    include: ["docs/external/**/*.md"]
    validation:
      frontmatterSchema: "schemas/external-doc.schema.json"
      checkFrontmatterLinks: false
```

Global CLI escape hatch:

```bash
vat resources validate --no-check-frontmatter-links
```

### Issue codes

| Code | When |
|---|---|
| `FRONTMATTER_LINK_BROKEN` | relative path doesn't resolve |
| `FRONTMATTER_ANCHOR_MISSING` | `#anchor` doesn't match a heading in target |
| `FRONTMATTER_LINK_TO_GITIGNORED` | non-ignored file → gitignored target |
| `FRONTMATTER_UNKNOWN_LINK` | unknown URI scheme (`tel:`, `javascript:`, etc.) |

Configure severity per code via `validation.severity.<CODE>` in `vibe-agent-toolkit.config.yaml` — keys are the UPPERCASE code names exactly as listed (the lowercase spelling is the doc anchor, not a config key). See [`docs/validation-codes.md`](../validation-codes.md) for the full reference.

## Error Messages

Validation errors show **actual values** and **expected values**:

```
docs/guides/invalid.md:1:1: error: Frontmatter validation failed for 'category' (got: "invalid-category"). Expected one of: "getting-started", "advanced", "reference"

docs/skills/bad-skill-SKILL.md:1:1: error: Frontmatter validation failed for 'name' (got: "BadName-SKILL"). Must match pattern ^[a-z0-9-]+$

docs/guides/missing.md:1:1: error: Missing required property: 'title'
```

## Files Without Frontmatter

Files without frontmatter pass when the schema has no `required` fields; when it does, the file is reported as `FRONTMATTER_MISSING` (the message names the required fields). Files **with** frontmatter are validated against the whole schema.

**Example**: README.md files often have no frontmatter - this is fine:

```markdown
# README

No frontmatter needed for README files.
```

## Testing Your Collections

Use test fixtures to verify validation works:

**Create test files**:
```
test-fixtures/
├── vibe-agent-toolkit.config.yaml
├── schemas/
│   └── guide-frontmatter.json
├── valid/
│   └── guide-valid.md          # Should pass
└── invalid/
    └── guide-invalid.md        # Should fail
```

**Run validation**:
```bash
cd test-fixtures
vat resources validate
# Should report errors for invalid files
```

## Real-World Example

See how this toolkit uses collections:

- **Config**: [`vibe-agent-toolkit.config.yaml`](../../vibe-agent-toolkit.config.yaml)
- **Schemas**: `schemas/` directory
- **Test fixtures**: [`packages/resources/test-fixtures/collections/`](../../packages/resources/test-fixtures/collections/README.md)

The test fixtures demonstrate:
- Multiple collections (guides, documentation, skills)
- Valid and invalid frontmatter examples
- Different validation modes
- Comprehensive schema patterns

## Configuration Reference

### Collection Configuration

```yaml
resources:
  collections:
    <collection-name>:
      include: [<glob-pattern>, ...]  # Required: File patterns to match (array)
      exclude: [<glob-pattern>, ...]  # Optional: Patterns to exclude
      validation:
        frontmatterSchema: <path>     # Optional: Path to JSON Schema file (omit to skip frontmatter validation)
        mode: <strict|permissive>     # Optional: Default is 'permissive'
        strictSchema: <boolean>       # Optional: An unknown keyword or format is an error (Ajv strictSchema). Default is false
```

### Include/Exclude Matching

`include` and `exclude` use glob syntax (arrays of patterns):
- `["docs/**/*.md"]` - All markdown in docs/ recursively
- `["**/SKILL.md"]` - All files ending in SKILL.md
- `["docs/*.md"]` - Only markdown in docs/ (not subdirectories)
- `["**/*-SKILL.md"]` - Files ending in -SKILL.md anywhere

### Schema Paths

Schema paths accept either a filesystem path or an npm bare specifier:

```yaml
# Config at: /project/vibe-agent-toolkit.config.yaml
resources:
  collections:
    guides:
      validation:
        # Filesystem path — relative to config file, or absolute
        frontmatterSchema: "schemas/guide.json"
        # Resolves to: /project/schemas/guide.json

    skills:
      validation:
        # npm bare specifier — resolved via Node module resolution,
        # honoring the publisher's "exports" map
        frontmatterSchema: "@vibe-agent-toolkit/agent-skills/schemas/skill-frontmatter.json"
```

Use bare specifiers when your schemas live in a published npm package and you don't want consumers hardcoding the package's internal `dist/` layout. Resolution failures (package not installed, subpath not exported) surface as `FRONTMATTER_SCHEMA_ERROR`.

### Cross-file `$ref`

A schema may `$ref` other schema files. VAT loads the schema and every file its `$ref`s name, and
every file those name, until nothing new loads; only then does it check the names every file is
known by and compile the whole set with Ajv, once. The result never depends on the order keys are
written in:

```json
{
  "type": "object",
  "properties": {
    "title": { "$ref": "./common.json#/$defs/title" },
    "owner": { "$ref": "@acme/schemas/person.json" }
  }
}
```

- **A `$ref` to another file is found from the folder of the file that wrote it**, by the `$ref`'s
  own text: first as a path relative to that folder, then, if no file is there, as an npm package
  path from that folder. The folder is where the file really is: a schema reached through a package
  (`@acme/schemas/person.json` mapped by `exports` onto `dist/person.json`) finds its own relative
  `$ref`s beside `dist/person.json`. **A path wins over a package:** in JSON Schema `schemas/s.json`
  is relative, so it is first looked for as a file, and only if none exists is it tried as a package.
  (The configured `frontmatterSchema` itself keeps the config convention: package first.)
- **An `$id` names a schema; it never locates a file.** A file whose top-level `$id` is
  `https://acme.example/person.json`, or a relative `frontmatter.schema.json`, still finds its
  relative `$ref`s beside itself, so a published schema package whose files carry `https` `$id`s and
  `$ref` each other by relative path works offline, and two files in different folders with
  relative `$id`s each reach their own neighbour.
- **An `$id` that points a `$ref` into another folder is refused.** Every JSON Schema tool resolves a
  `$ref` against the `$id` in effect, so a nested `$id` such as `"sub/s.json"` (or a relative
  top-level one such as `"nested/s.json"`) makes them read `sub/x.json` for `"$ref": "x.json"`, while
  VAT finds `x.json` beside the file. Rather than pick one silently, VAT refuses, naming both paths and
  the `$id`: remove the `$id`, or write the path from the file's folder. An `$id` that is not a file
  path (`https://...`) points nowhere on disk, so it is never refused for this.
- **Two files never share one name.** Two files that both declare one `$id`; a nested `$id` in one
  file (anywhere, an unknown keyword such as `x-sample` included) that names another file of the
  closure; or a relative `$ref` that resolves to a name something else holds while its path from the
  file that wrote it names another file (two files whose `https` `$id`s sit in one URI folder, each
  with its own `common.json`): each is refused, naming both.
- A relative `$ref` whose path names no file resolves only to a schema an `$id` in the closure
  declares (`"$ref": "embedded.json"` to a `$defs` entry with `"$id": "embedded.json"`); otherwise it
  is refused.
- An npm bare specifier resolves through Node module resolution, honouring the package's `exports`
  map. One that resolves to a network or device path is refused unread.
- Percent-encoding in the path is decoded (`./my%20title.json` names `my title.json`). A ref whose
  path encodes a separator inside one segment (`%2F`, `%5C`), or that carries a `?query`, names no
  file and is refused.
- A `$ref` whose text is a network or device path (`//host/share/s.json`, `\\host\share`,
  `\\?\...`) is refused without being opened on every platform, whether it is the configured schema
  or a `$ref` in it. A symlink's own text is read under the host's rules before it is followed: on
  Windows a link to a share is refused; on macOS and Linux a link to `//host/share` is the local path
  `/host/share`. An absolute local link is followed.
- An absolute `$ref` to a meta-schema Ajv already holds (`http://json-schema.org/draft-07/schema#`)
  resolves.
- An absolute `$ref` (`https://...`, `urn:...`) resolves only to a schema a file of the closure
  declares under that name, a file some `$ref` reached by path, wherever that `$ref` is written.
  Otherwise it is refused: it names no file, and VAT never fetches.
- Cycles are fine, and every file is read once, however many routes reach it (two specifiers, a
  path and a package, a case variant on a case-insensitive disk).
- Every `$ref` a loaded file holds is followed, whether or not the root uses it: one inside an
  unreferenced `$defs` entry or under an unknown keyword is loaded too, so one that names no file is
  refused. A property *named* `default` or `enum` is a schema and is followed; a `$ref` inside
  `default`, `enum`, `const` or `examples` data is data, never followed.
- A closure that does not compile (an unknown keyword under `strictSchema`, a `pattern` that is no
  regular expression) is refused naming the file that holds the fault.
- `$anchor`, `$dynamicRef`/`$dynamicAnchor` (draft 2020-12) and JSON Pointers into a referenced
  file work as Ajv implements them.
- A schema file must be JSON (`.json`) or YAML (`.yaml`, `.yml`); a UTF-8 BOM is fine, and a boolean
  schema file (`true` / `false`) is accepted. Any other extension is refused: for the file
  `vat resources validate --frontmatter-schema` names, exit 2 with `USAGE_INVALID`; for a `$ref` in
  its closure, exit 2 with `INPUT_UNREADABLE`, like any other `$ref` that does not load.

A `$ref` that does not resolve, a file that cannot be read, a file that does not parse, and a closure
that loads but does not compile (a `$ref` to a fragment its file lacks, one `$id` declared by two
files, a malformed keyword) are each a `FRONTMATTER_SCHEMA_ERROR` on every file in the collection,
naming the `$ref` as written and the file that holds it, relative to the project (a path outside the
project, such as a hoisted package, is shown as `.../<file name>`). `vat resources validate
--frontmatter-schema` refuses each of these with exit 2 before it crawls: `USAGE_INVALID` when the
file the flag names is not there or is neither JSON nor YAML, `INPUT_UNREADABLE` for everything
else. `vat doctor` loads and compiles the whole `$ref` closure of every
collection schema under that collection's `mode` and `strictSchema`, not only the root file. The same
loader serves `vat resources validate --frontmatter-schema` and `vat build`'s frontmatter link
rewriting, and the frontmatter link check walks `format: uri-reference` fields defined in any file of
the closure. `permissive` mode applies to every file in the closure.

Every file in the closure is compiled by the Ajv build the root schema's `$schema` selects, so keep
one draft across the set: a referenced file declaring a `$schema` that build does not hold is refused,
naming the draft the root uses and the one the file declares.

A document with no frontmatter is checked against the compiled schema as an empty object, so a root
that is only a `$ref` (or an `allOf` of one) whose target requires fields reports
`FRONTMATTER_MISSING`.

### Ajv strict mode (`strictSchema`)

`validation.strictSchema: true` compiles the collection's schemas under Ajv's `strictSchema` option:
an unknown `format` (for example a typo such as `"format": "dat"`) or an unknown keyword then becomes
a `FRONTMATTER_SCHEMA_ERROR` instead of being ignored. Ajv's other strict checks (`strictTypes`,
`strictRequired` and the rest) stay off, so `properties` without `"type": "object"`, or a `required`
name with no property for it, still compiles. The default, `false`, accepts schemas written for
older drafts and lenient tools. This is the only Ajv option a collection sets: custom keywords and
custom formats are code, not config.

## Troubleshooting

### "Missing required property" but field exists

Check YAML syntax in frontmatter:

```yaml
# ❌ Wrong - quoted field name
'title': My Title

# ✅ Correct
title: My Title
```

### "Additional property not allowed" in strict mode

Either:
1. Remove the extra field, or
2. Add it to the schema, or
3. Change collection to `mode: permissive`

### Files not validated

Check if pattern matches the files:

```bash
vat resources scan docs/  # Shows which files were found
```

Verify the `include` patterns in config file match your file structure.

### Schema file not found

```bash
vat doctor  # Shows if schema files exist
```

Schema paths are relative to config file location.

## Best Practices

1. **Start permissive, tighten later**: Use `mode: permissive` initially, add `required` fields as patterns emerge
2. **Test with invalid data**: Create test fixtures with intentionally bad frontmatter
3. **Use enums for categories**: Prevents typos and ensures consistency
4. **Document your schemas**: Use `description` fields in JSON Schema
5. **Validate in CI**: Add `vat resources validate` to your CI pipeline
6. **Run `vat doctor`**: Checks if config is valid and schema files exist
7. **Keep schemas simple**: Start with `required` + `enum`, add complexity as needed

## See Also

- [Writing Tests Guide](../writing-tests.md) - How to test your validation
- [CLI Documentation](../../packages/cli/docs/index.md) - Full CLI reference
- [Configuration Schema](../../packages/resources/src/schemas/project-config.ts) - TypeScript schema definition
- [Test Fixtures](../../packages/resources/test-fixtures/collections/README.md) - Working examples
