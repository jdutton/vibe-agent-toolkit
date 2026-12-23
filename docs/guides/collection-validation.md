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
- Absolute `http(s)://` URLs are requested only when you run `vat resources validate --check-external-urls` (see [External URL Validation](../external-url-validation.md)); otherwise they're silently skipped.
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

## Data files (dataSchema)

`validation.dataSchema` is the sibling of `frontmatterSchema` for data files: a collection checks the
JSON, JSONC, JSON Lines and YAML files it claims against a JSON Schema.

```yaml
resources:
  collections:
    configs:
      include: ["config/**/*.json", "config/**/*.yaml"]
      validation:
        dataSchema: schemas/config.json
        mode: strict
```

### What a collection claims

A collection claims a file when all of these hold:

- the file has a data extension (`.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl`, `.ndjson`) or is an `.npmrc`;
- the collection's own `include`/`exclude` globs match the file's path inside the project;
- the file is outside `resources.exclude` and has no `node_modules` segment.

No `resources.include` entry is needed. Claimed files become resources, so they show in
`vat resources scan`.

How an `include` or `exclude` entry reads, for the claim:

- **An entry is a path inside the project root.** `config/*.json` claims the JSON files directly in
  the root's `config/` and never `packages/x/config/a.json`; `config/**/*.json` claims those at any
  depth under it; `**/config/*.json` claims them under any `config` directory.
- **An entry with no glob character names a directory or a file.** As a claim, `config` claims every
  data file at any depth under the root's `config` directory, with every data extension
  (`.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl`, `.ndjson`, `.npmrc`), and `config/app.json` claims that
  file. (For markdown membership the same entry still expands to `**/config/**/*.{md,json}`, any
  `config` directory.)
- **A glob with no `/` matches a file name at any depth.** `*.json` claims every JSON file in the
  project, `node_modules` aside; anchor it to say where, as `config/*.json` or `./*.json` (the root's own).
- **A leading `./` names the root,** as the entry without it does: `./config` is `config`. (For
  markdown membership it does not: `./config` matches nothing there, so write `config`.)
- `exclude` entries read the same way.

```yaml
resources:
  collections:
    configs:
      include: ["config"]               # every data file under config/
      exclude: ["config/legacy"]        # except config/legacy/
      validation:
        dataSchema: schemas/config.json
```

Which files exist to be claimed is the crawl's population, not the collection's:

- **In a git working tree, a gitignored file is never claimed**, whatever the globs say: it is not
  part of the population (untracked files that are not ignored are). Outside a git working tree, a
  `.gitignore` is inert and every file the globs match is claimed.
- **A symbolic link is never followed.** A claimed path that is a link is `DATA_SCHEMA_UNVALIDATED`
  (reason: a symbolic link), never silently skipped.

### What is checked

- Every YAML document in a file is checked, and an empty YAML document is `null`. A file with more than one
  document prefixes each message with `Document <n> of <m>: `. An empty `.json` or `.jsonc` file does not
  parse, so it is `DATA_SCHEMA_UNVALIDATED` (`defective DATA_PARSE_ERROR`), never a `null` document.
- A JSON Lines file (`.jsonl`, `.ndjson`) is one document per record: each line holding anything but
  spaces and tabs is one strict JSON value, and blank lines are skipped (they number no record). A
  record ends at LF only and a CR just before the LF is dropped, so a CRLF line is blank, but a line of
  only CRs otherwise (`\r\r\n`, or a lone `\r` with no LF after it) is a record holding no value, which
  makes the file defective. Each record is checked like a JSON document (a repeated key keeps the last
  value), one document per record as in a YAML stream: its failures are placed at the record's own line
  and column, and `Document <n> of <m>` counts records, not lines. A line that is not exactly one JSON
  value (a value split across lines, two values on one line, a comment, a byte order mark past the
  file's start) makes the whole file `DATA_SCHEMA_UNVALIDATED` (`defective DATA_PARSE_ERROR` at that
  line and column). A file of no records is checked as one `null` document, as an empty YAML file is.
- YAML merge keys are not expanded: `<<` is an ordinary key, so a schema sees `{"<<": {...}}` where a
  merging reader would see the merged mapping.
- A YAML mapping whose key repeats, including two keys YAML reads as the same (`~` and `null`), is
  `DATA_SCHEMA_UNVALIDATED` (reason: duplicate key, at the second key's line and column): YAML requires
  the keys of a mapping to be unique, so the file has no one value to check. A repeated key in a JSON
  file keeps the last value, as `JSON.parse` does, and is checked.
- A file that is not valid UTF-8 is decoded by the encoding VAT's text reader guesses for it (as for
  every other resource), and the decoded value is checked.
- A failure is `DATA_SCHEMA_ERROR`, reported at the failing node's line, with `field` set to its RFC 6901
  JSON Pointer. No value from the file is quoted; a message can name a key, such as a property the
  schema does not allow.
- `mode` and `strictSchema` are shared with `frontmatterSchema`. `frontmatterSchema` applies only to markdown
  and HTML, so one collection can declare both.
- `permissive`, the default mode, opens object schemas: it sets `"additionalProperties": true` as
  [Permissive Mode](#permissive-mode-mode-permissive) describes, so neither a data schema's own
  `"additionalProperties": false` nor an `"unevaluatedProperties": false` beside it (every property is
  then evaluated) closes an object. To keep a data file's objects closed, set `mode: strict`.
- Two collections may claim the same file; each checks it against its own schema.
- `dataSchema` takes the same paths, bare specifiers and cross-file `$ref` as `frontmatterSchema`.
- With the projection store on, a run files each file's verdict under the file's bytes and the schema's
  bytes (the schema file and every file its `$ref`s reach), and a later run serves it without reading
  the data file when git tracks it (an untracked file is still read to key its bytes). Each run still reads and compiles every declared schema. Editing a data file checks that
  file again; editing any file of a schema, or changing which file a `$ref` reaches (a link retargeted,
  a package's `exports` remapped), checks every file claimed under it again. The findings are
  the same with the store off, on a first run and on a later one.

### When a claimed file has no value to check

`DATA_SCHEMA_UNVALIDATED` (an error, never a pass) says why: `resources.extractors.data.exclude` routes
the file away; it is a credentials file, whose values VAT never extracts; it is an `.npmrc` or
`.yarnrc.yml`, read through a key allowlist so its value is partial; it is a symbolic link; the run could not read it (its
own `RESOURCE_UNREADABLE` finding says why, and the collection still counts as claiming it); a YAML
mapping repeats a key as YAML compares keys (a scalar by tag and canonical value, a collection by tag
and content, an alias as the node it names: `~`, `null` and an empty key are one key, `1` and `0x1`
one, `[a]` and `[ a ]` one, `1` and `1.0` two); two
keys YAML holds apart but VAT's data facts key alike by their text (`"1"` and `1`, `!foo x` and `x`:
rename one); or extraction failed. The credentials and allowlist reasons are properties of the file, so a
collection claiming one is always unvalidated there: narrow its `include` or `exclude` to leave those
files out. A routed-away file is checked once you take it out of `resources.extractors.data.exclude`.

An extraction failure reads `<state> <code>`, then the line and column when the failure has one, then
what the code means (for a file that could not be read, the filesystem fault and what fixes it, such
as granting read permission, and for `PARSE_LIMIT_EXCEEDED`, which limit); it never quotes the file. A parse error, a
lone surrogate, a YAML version VAT does not read, bytes that are not text, or a size cap is `defective`: fix the file.
A time limit (`timeMs`), a dead worker, or a file that vanished or changed during the run is `refused`: run again; a
file refused at the time limit on every run is too large or intricate to parse in time, so make it smaller or simpler.
A heap or stack cap is `refused` too, but this machine reaches it again: make the file smaller or simpler. The bytes of
rows a run with the projection store off may hold is `refused` again on a rerun: run with the store on.
A file that could not be read is either, by its fault. `vat resources query` shows what routing did with
each file in `data__routes`.

### A schema that validates nothing

A collection that declares `dataSchema` but claims no file in a whole-project run reports
`DATA_SCHEMA_INERT` (a warning): "Collection '<name>' declares validation.dataSchema but claims no data
file in this run, so its schema validates nothing." A path argument validates the claimed files under
it and reports no `DATA_SCHEMA_INERT`; the project root as the path argument is a whole-project run, and
reports it. `--collection <name>` validates that collection's claims only, and reports
`DATA_SCHEMA_INERT` for that collection only.

A data file's collection membership (`--collection`, `vat resources scan`'s counts) is decided by the
same claim: a collection declaring `dataSchema` holds a data file exactly when it claims it.

See [Data Schema Codes](../validation-codes.md#data-schema-codes).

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
        dataSchema: <path>            # Optional: Path to JSON Schema for the data files (.json/.jsonc/.yaml/.yml/.jsonl/.ndjson, plus .npmrc, which is reported unvalidated) the collection claims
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

A data file (`.json`, `.yaml` and the like) is checked only by a collection that declares `dataSchema` and whose own
`include` matches it; `frontmatterSchema` never applies to one. A gitignored file in a git working tree is never
claimed. A claim entry is a path inside the project root (`config/*.json` is the root's `config/`), except a
bare `*.json`, which matches at any depth, so anchor it as `config/*.json`.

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
