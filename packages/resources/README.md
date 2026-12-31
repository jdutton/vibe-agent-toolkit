# @vibe-agent-toolkit/resources

Markdown resource parsing, validation, and link integrity checking for AI agent toolkits.

> This README is an API reference for the classes below. For how resource scanning actually works —
> git-tracked vs. non-git corpora, the object-level content cache, and the projection schema this
> package's output feeds — see
> [Resource Scanning and Object Caching](../../docs/architecture/resource-scanning-and-caching.md) and
> [Resource Projection](../../docs/architecture/resource-projection.md).

## Features

- **Parse markdown files** - Extract links, headings, and metadata using unified/remark
- **Validate link integrity** - Check local file links, anchor links, and detect broken references
- **Frontmatter support** - Parse YAML frontmatter, optionally validate against JSON Schemas
- **Track resource collections** - Manage multiple markdown files with automatic ID generation
- **Resolve cross-references** - Link resources together and track dependencies
- **Query capabilities** - Find resources by path, ID, or glob patterns with lazy evaluation
- **Duplicate detection** - Identify duplicate content using content keys (`<parserKind>.<keyKind>.<hex>`: the parse route and the SHA-256 of the bytes)
- **Collection operations** - Filter, transform, and materialize resource collections efficiently
- **GitHub Flavored Markdown** - Full support for GFM including tables, task lists, and autolinks

## Installation

```bash
bun add @vibe-agent-toolkit/resources
```

### Install size

This package ships a copy of TypeScript's compiler (`dist/vendor/typescript.cjs`), together with
TypeScript's licence and third-party notice, so that the parser's identity is the package version.
The figures below were measured at `@vibe-agent-toolkit/resources` 0.2.0-rc.18 vendoring TypeScript
6.0.3, and move with either: the copy was 9,144,177 bytes, and `npm pack` measured 2,398,904 B packed / 9,532,106 B unpacked without the copy and
4,054,338 B / 18,723,743 B with it: +1,655,434 B packed, +9,191,637 B unpacked. Nothing loads the
copy until a relation that needs it is demanded.

### Licence and dependency scanners

The package is `MIT AND Apache-2.0`: VAT's code is MIT, and the vendored TypeScript is Apache-2.0,
shipped with its licence, its third-party notice and an `ATTRIBUTION.md` in `dist/vendor/` that
records the one change made to it. The copy carries no `package.json` and is no declared dependency,
so `npm audit`, OSV scanners and SBOM tools such as Syft cannot see it: an advisory against
TypeScript does not reach a consumer's scan of this package. Its version is the exact
`devDependencies.typescript` in this package's published manifest.

## Quick Start

```typescript
import { ResourceRegistry } from '@vibe-agent-toolkit/resources';

// Create registry
const registry = new ResourceRegistry();

// Add resources; to add every file of a folder, see `crawl` below
await registry.addResources(['./README.md', './docs/guide.md']);

// Validate all links
const result = await registry.validate();
console.log(`Validated ${result.totalLinks} links in ${result.totalResources} files`);
console.log(`Status: ${result.passed ? 'PASSED' : 'FAILED'}`);
console.log(`Issues: ${result.errorCount}, of which errors: ${result.hasErrors ? 'some' : 'none'}`);

// Show any issues
for (const issue of result.issues) {
  console.log(`${issue.severity.toUpperCase()}: ${issue.message}`);
  if (issue.line) console.log(`  at ${issue.location}:${issue.line}`);
}
```

## API Reference

### ResourceRegistry

Main class for managing collections of markdown resources.

#### Constructor

Every field of `ResourceRegistryOptions` is optional, and so is the argument.

```typescript
const registry = new ResourceRegistry({ baseDir: './docs' });
```

#### Methods

##### addResource(filePath: string): Promise<ResourceMetadata>

Add a single markdown file to the registry.

```typescript
const resource = await registry.addResource('./docs/guide.md');
console.log(`Added ${resource.id} with ${resource.links.length} links`);
```

**Parameters:**
- `filePath` - Path to markdown file (relative or absolute)

**Returns:** Parsed resource metadata

**Throws:** Error if file cannot be read or parsed

##### addResources(filePaths: readonly string[]): Promise<ResourceMetadata[]>

Add multiple markdown files, parsed in parallel and admitted in **admission order**: sorted by
resolved path in UTF-16 code-unit order, whatever order (or spelling) you passed them in. The
result comes back in that order, so do not pair it with your input by index.

Admission order decides a duplicate id: of the files in **one call** that produce the same id,
the one whose resolved path sorts first is kept and the rest are recorded as collisions
(`getDuplicateIdCollisions()`). A file already in the registry from an earlier call keeps its id
against a later one.

```typescript
const resources = await registry.addResources([
  './README.md',
  './docs/api.md',
  './docs/guide.md'
]);
```

##### crawl(options: CrawlOptions): Promise<RegistryCrawl>

Crawl a directory and add all matching markdown files, as one `addResources` batch. Returns the
admitted resources and, in `population`, how their file list was made (`{ outcome, extentSource }`).
The list comes from a run's population, so a crawl is made inside a run. This one keeps no store:

```typescript
import { type CrawlOptions, IGNORE_HOME_SETTLEMENT, NO_GIT_MEMBERS, ResourceRegistry, withRunPopulation } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { GitTracker } from '@vibe-agent-toolkit/utils/git';

/** Crawls a folder in a run of its own. */
function crawlFolder(registry: ResourceRegistry, folder: string, globs: Pick<CrawlOptions, 'include' | 'exclude'> = {}) {
  const root = safePath.resolve(folder);
  const none = () => Promise.resolve(undefined);
  return withRunPopulation({
    root, outputs: [], membersOf: NO_GIT_MEMBERS, gitTracker: new GitTracker(root),
    cacheOf: none, questionCacheOf: none, holdsStore: false, collectionsFor: none, onHomeSettled: IGNORE_HOME_SETTLEMENT,
  }, (run) => registry.crawl({
    baseDir: root,
    outputs: [],                 // The folders the caller writes: none, for one that only reads
    unreadable: 'refuse',        // 'refuse' throws DirectoryListingRefusedError on a directory it cannot list;
                                 // { degrade: (refusal) => { ... } } keeps going and hands you the gap to report
    populationSource: run.source,
    ignoredRefusals: 'skip',     // 'record' to be told of unreadable directories that git ignores too
    dataClaims: 'none',          // 'project' to add the data files that collections claim
    ...globs,
  }));
}

const { resources, population } = await crawlFolder(registry, './docs', { include: ['**/*.md'] });
console.log(`${resources.length} files, listed by ${population.extentSource}`);
```

**Options:**
- `baseDir`, `outputs`, `unreadable`, `populationSource`, `ignoredRefusals`, `dataClaims` (required) - As the comments above say
- `include` - Include glob patterns (default: `DEFAULT_RESOURCE_INCLUDE` — `**/*.md`, `**/*.html`, `**/*.htm`)
- `exclude` - Exclude glob patterns (default: `DEFAULT_RESOURCE_EXCLUDE` — `node_modules/`, `.git/`,
  `.worktrees/`, `.claude/worktrees/`, a build's staging residue `.<name>.vat-staged-*`, and `dist/`).
  A value you pass replaces the default; spread `DEFAULT_RESOURCE_EXCLUDE` to keep it

##### validate(): Promise<ValidationResult>

Validate all links in all resources.

```typescript
const result = await registry.validate();

console.log(`Resources: ${result.totalResources}`);
console.log(`Links: ${result.totalLinks}`);
console.log(`Issues: ${result.errorCount}`); // of every severity
console.log(`Has errors: ${result.hasErrors}`);
console.log(`Passed: ${result.passed}`);
console.log(`Duration: ${result.durationMs}ms`);

// Links by type
for (const [type, count] of Object.entries(result.linksByType)) {
  console.log(`  ${type}: ${count}`);
}

// Issues
for (const issue of result.issues) {
  console.log(`[${issue.severity}] ${issue.message}`);
}
```

**Returns:** Complete validation results with issues and statistics

**Validation rules:**
- `local_file` links - File must exist, anchor must be valid if present
- `anchor` links - Heading must exist in current file
- `external` links - Requested only with `checkExternalUrls`; a link that does not work is a warning (see [External URL Validation](../../docs/external-url-validation.md))
- `email` links - Valid by default
- `unknown` links - Returns warning

##### resolveLinks(): void

Resolve cross-references between resources in the registry.

For each `local_file` link, sets the `resolvedId` property to the target resource's ID if it exists in the registry.

```typescript
registry.resolveLinks();

const resource = registry.getResource('./README.md');
for (const link of resource?.links ?? []) {
  if (link.type === 'local_file' && link.resolvedId) {
    console.log(`Link to ${link.href} resolves to resource: ${link.resolvedId}`);
  }
}
```

##### getResource(filePath: string): ResourceMetadata | undefined

Get a resource by its file path.

```typescript
const resource = registry.getResource('./docs/guide.md');
if (resource) {
  console.log(`Found: ${resource.id}`);
}
```

##### getResourceById(id: string): ResourceMetadata | undefined

Get a resource by its ID.

```typescript
const resource = registry.getResourceById('readme');
```

**Note:** IDs are auto-generated from file names (e.g., `README.md` becomes `readme`, `User Guide.md` becomes `user-guide`).

##### getAllResources(): ResourceMetadata[]

Get all resources in the registry.

```typescript
const allResources = registry.getAllResources();
console.log(`Total: ${allResources.length}`);
```

##### getResourcesByPattern(pattern: string): ResourceMetadata[]

Get resources matching a glob pattern.

```typescript
// Get all docs
const docs = registry.getResourcesByPattern('**/docs/**');

// Get all READMEs
const readmes = registry.getResourcesByPattern('**/README.md');

// Get specific directory
const guides = registry.getResourcesByPattern('docs/guides/**');
```

##### getStats(): RegistryStats

Get statistics about resources in the registry.

```typescript
const stats = registry.getStats();
console.log(`Resources: ${stats.totalResources}`);
console.log(`Links: ${stats.totalLinks}`);
console.log(`Local file links: ${stats.linksByType.local_file}`);
console.log(`External links: ${stats.linksByType.external}`);
```

**Returns:**
```typescript
interface RegistryStats {
  totalResources: number;
  totalLinks: number;
  linksByType: Record<string, number>;
}
```

##### clear(): void

Clear all resources from the registry.

```typescript
registry.clear();
console.log(registry.getAllResources().length); // 0
```

##### size(): number

Get the number of resources in the registry.

```typescript
console.log(`Registry has ${registry.size()} resources`);
```

##### isEmpty(): boolean

Check if the registry is empty.

```typescript
if (registry.isEmpty()) {
  console.log('No resources yet');
}
```

##### getDuplicates(): ResourceMetadata[][]

Get groups of duplicate resources based on the content key (identical bytes routed to the same parser).

Returns an array where each element is an array of resources that have identical content. Only groups with 2+ resources are included.

```typescript
const duplicates = registry.getDuplicates();
for (const group of duplicates) {
  console.log(`Found ${group.length} duplicates:`);
  for (const resource of group) {
    console.log(`  - ${resource.filePath}`);
  }
}
```

##### getUniqueByContentKey(): ResourceMetadata[]

Get one representative resource for each unique content key.

When multiple resources have identical content, only the first one encountered is included.

```typescript
const unique = registry.getUniqueByContentKey();
console.log(`${unique.length} unique resources by content`);
```

##### getResourcesByName(name: string): ResourceMetadata[]

Get resources by filename (basename).

Returns all resources with the given filename, regardless of directory. Useful for finding duplicate filenames across the project.

```typescript
const readmeFiles = registry.getResourcesByName('README.md');
console.log(`Found ${readmeFiles.length} README.md files`);
```

##### getResourcesByContentKey(contentKey: ContentKey): ResourceMetadata[]

Get resources by content key.

Returns all resources with the given content key (identical bytes, same parse route).

A `ContentKey` is the text `<parserKind>.<keyKind>.<hex>`, for example
`markdown.sha256.<64 hex>`. Read its fields with `contentKeyParts(key)`, admit
an untrusted string with `parseContentKey(text)` (`undefined` when malformed),
compare two with `===` (equal exactly when their text is, so keys of two key
kinds are never equal) and sort with `orderContentKeys`. Tests mint keys with `testContentKey(kind, seed)` from
`@vibe-agent-toolkit/resources/testing`.

```typescript
const resource = registry.getResourceById('readme');
if (resource) {
  const sameContent = registry.getResourcesByContentKey(resource.contentKey);
  console.log(`Found ${sameContent.length} files with identical content`);
}
```

### ResourceQuery

Lazy query builder for filtering and transforming resource collections.

Operations are stored and only executed when `execute()` or `toCollection()` is called, allowing for efficient chaining and optimization.

#### Creating Queries

```typescript
import { ResourceQuery } from '@vibe-agent-toolkit/resources';

const query = ResourceQuery.from(registry.getAllResources());
```

#### Methods

##### filter(predicate: (resource: ResourceMetadata) => boolean): this

Filter resources by a predicate function.

```typescript
const query = ResourceQuery.from(resources)
  .filter(r => r.links.length > 0)
  .filter(r => r.sizeBytes < 10000);
```

##### map(transformer: (resource: ResourceMetadata) => ResourceMetadata): this

Transform resources with a mapping function.

```typescript
const query = ResourceQuery.from(resources)
  .map(r => ({ ...r, id: r.id.toUpperCase() }));
```

##### matchesPattern(pattern: string): this

Filter resources by glob pattern matching their file paths.

```typescript
const query = ResourceQuery.from(resources)
  .matchesPattern('docs/**/*.md')
  .matchesPattern('*.ts');
```

##### execute(): ResourceMetadata[]

Execute the query and return the results as an array.

```typescript
const results = query.execute();
console.log(`Found ${results.length} resources`);
```

##### toCollection(): ResourceCollection

Execute the query and return a ResourceCollection.

```typescript
const collection = query.toCollection();
const duplicates = collection.getDuplicates();
```

#### Example Workflows

**Find all docs with links:**

```typescript
const docsWithLinks = ResourceQuery.from(registry.getAllResources())
  .matchesPattern('docs/**/*.md')
  .filter(r => r.links.length > 0)
  .execute();
```

**Get unique API docs:**

```typescript
const uniqueApiDocs = ResourceQuery.from(registry.getAllResources())
  .matchesPattern('**/api/**')
  .toCollection()
  .getUniqueByContentKey();
```

### ResourceCollection

Immutable collection of resources with lazy duplicate detection.

ResourceCollection wraps an array of resources and provides efficient duplicate detection. Duplicate detection is performed lazily - content-key indexes are only built when `getDuplicates()` or `getUniqueByContentKey()` is first called.

#### Creating Collections

```typescript
import { ResourceCollection } from '@vibe-agent-toolkit/resources';

const everything = new ResourceCollection(registry.getAllResources());

// Or from a query
const collection = ResourceQuery.from(registry.getAllResources())
  .filter(r => r.sizeBytes > 1000)
  .toCollection();
```

#### Methods

##### size(): number

Get the number of resources in the collection.

```typescript
console.log(`Collection has ${collection.size()} resources`);
```

##### isEmpty(): boolean

Check if the collection is empty.

```typescript
if (collection.isEmpty()) {
  console.log('Empty collection');
}
```

##### getAllResources(): ResourceMetadata[]

Get all resources in the collection.

```typescript
const all = collection.getAllResources();
```

##### getDuplicates(): ResourceMetadata[][]

Get groups of duplicate resources based on the content key.

```typescript
const duplicates = collection.getDuplicates();
for (const group of duplicates) {
  console.log(`${group.length} files with identical content`);
}
```

##### getUniqueByContentKey(): ResourceMetadata[]

Get one representative resource for each unique content key.

```typescript
const unique = collection.getUniqueByContentKey();
console.log(`${unique.length} unique resources`);
```

## Type Definitions

### ResourceMetadata

Complete metadata for a markdown resource.

```typescript
import type { ContentKey, HeadingNode, ResourceLink } from '@vibe-agent-toolkit/resources';

interface ResourceMetadata {
  id: string;                        // Unique identifier (auto-generated from file name)
  filePath: string;                  // Absolute path to file
  links: ResourceLink[];             // All links found in the resource
  headings: HeadingNode[];           // Document table of contents (top-level only, nested via children)
  sizeBytes: number;                 // File size in bytes
  estimatedTokenCount: number;       // Estimated tokens for LLM context (~1 token per 4 chars)
  modifiedAt: Date;                  // Last modified timestamp
  contentKey: ContentKey;            // Which parser read it, and the hash of its bytes
}
```

### ResourceLink

Represents a link found in a markdown resource.

```typescript
import type { LinkType } from '@vibe-agent-toolkit/resources';

interface ResourceLink {
  text: string;                      // Link text displayed to users
  href: string;                      // Raw href attribute from markdown
  type: LinkType;                    // Classified link type
  line?: number;                     // Line number in source file
  resolvedPath?: string;             // Absolute file path (for local_file links)
  anchorTarget?: string;             // Target heading slug (for anchor links)
  resolvedId?: string;               // Resolved resource ID (for local_file links, set by resolveLinks())
}
```

### LinkType

Type of link found in markdown.

```typescript
type LinkType = 'local_file' | 'local_directory' | 'anchor' | 'external' | 'email' | 'embedded' | 'unknown';
```

- `local_file` - Link to a local file (relative or absolute path)
- `local_directory` - Link to a local directory
- `anchor` - Link to a heading anchor (e.g., `#heading-slug`)
- `external` - HTTP/HTTPS URL to external resource
- `email` - Mailto link
- `embedded` - An image or other content held in the address itself (`data:`, `blob:`)
- `unknown` - Unclassified link type

### HeadingNode

Represents a heading node in the document's table of contents.

```typescript
interface HeadingNode {
  level: number;                     // Heading level (1-6)
  text: string;                      // Raw text content
  slug: string;                      // GitHub-style slug for anchor links (lowercase, hyphenated)
  line?: number;                     // Line number in source file
  children?: HeadingNode[];          // Nested child headings
}
```

**Note:** The headings array contains only top-level headings. Child headings are nested under their parents via the `children` property, forming a recursive tree structure.

### ValidationResult

Complete results from validating a collection of resources.

```typescript
import type { IssueSeverity } from '@vibe-agent-toolkit/schema';

interface ValidationResult {
  totalResources: number;            // Total resources validated
  totalLinks: number;                // Total links found
  linksByType: Record<string, number>; // Count of links by type
  issues: { code: string; severity: IssueSeverity; message: string }[]; // With the other fields of a ValidationIssue, below
  errorCount: number;                // Number of issues, of every severity
  passed: boolean;                   // True if errorCount === 0
  hasErrors: boolean;                // True if an issue has the severity 'error'
  durationMs: number;                // Validation duration in milliseconds
  timestamp: Date;                   // When validation was performed
}
```

### ValidationIssue

A single validation issue found during link validation.

`ValidationIssue` is the unified issue shape every VAT validator emits (defined
in `@vibe-agent-toolkit/schema`). Each issue carries a registry `code`
(see [Validation Codes](../../docs/validation-codes.md)) and a resolved
`severity`.

```typescript
import type { IssueSeverity } from '@vibe-agent-toolkit/schema';

interface ValidationIssue {
  code: string;                      // Registry code, e.g. 'LINK_BROKEN_FILE', 'EXTERNAL_URL_DEAD'
  severity: IssueSeverity;           // Resolved severity (after config overrides)
  message: string;                   // Human-readable description
  location?: string;                 // Project-relative path of the file containing the issue
  line?: number;                     // Line number where the issue occurs
  link?: string;                     // The problematic link (when applicable)
  fix?: string;                      // Fix hint from the code registry
  reference?: string;                // Anchor into docs/validation-codes.md
  suggestion?: string;               // Optional suggestion for fixing
}
```

### IssueSeverity

```typescript
type IssueSeverity = 'error' | 'warning' | 'info' | 'ignore';
```

- `error` - Critical issue that should block usage (e.g., broken file link)
- `warning` - Non-critical issue that should be addressed (e.g., dead external URL)
- `info` - Informational message
- `ignore` - Suppressed; the issue is not emitted (set via `validation.severity` config)

## Frontmatter Support

The resources package parses YAML frontmatter from markdown files and stores it in `ResourceMetadata.frontmatter`. You can optionally validate frontmatter against JSON Schemas.

### Basic Frontmatter Parsing

Frontmatter is automatically parsed when resources are added:

```typescript
import { ResourceRegistry } from '@vibe-agent-toolkit/resources';

const registry = new ResourceRegistry();
await registry.addResource('./docs/guide.md');

const resource = registry.getResource('./docs/guide.md');
console.log('Frontmatter:', resource?.frontmatter);
// { title: 'User Guide', category: 'tutorial', tags: ['api', 'getting-started'] }
```

**Supported format**: YAML frontmatter between `---` delimiters at the start of the file:

```markdown
---
title: User Guide
category: tutorial
tags:
  - api
  - getting-started
---

# Content starts here
```

### Frontmatter Validation

Validate frontmatter against JSON Schema to enforce required fields and data types:

```typescript
import {
  compileSchema,
  ResourceRegistry,
  validateCompiledFrontmatter,
} from '@vibe-agent-toolkit/resources';

// Compile once per (schema, mode); reuse across every document.
// For a schema file (and every file its $refs reach), use
// loadSchema('schemas/doc.json', projectRoot, { mode: 'permissive', strictSchema: false })
const compiled = compileSchema({
  type: 'object',
  required: ['title', 'description'],
  properties: {
    title: { type: 'string', minLength: 1 },
    description: { type: 'string' },
    category: { enum: ['guide', 'reference', 'tutorial', 'api'] },
    tags: { type: 'array', items: { type: 'string' } }
  }
}, { mode: 'permissive', strictSchema: false });

// Validate a document: issues are ValidationIssue[] with registry codes
// (FRONTMATTER_MISSING, FRONTMATTER_SCHEMA_ERROR, ...); empty means valid
const { frontmatter } = await new ResourceRegistry().addResource('./docs/guide.md');
const issues = validateCompiledFrontmatter(frontmatter, compiled, 'docs/guide.md');

if (issues.length > 0) {
  console.error('Validation issues:', issues);
}

// One-shot form (compiles per call) when you validate a single document:
// validateFrontmatter(frontmatter, schema, 'docs/guide.md', 'permissive')
```

Inside a project, prefer declaring the schema on a collection
(`resources.collections.<name>.validation.frontmatterSchema`) and running
`vat resources validate` — the registry then applies it to every matching file.

### Schema Design Patterns

#### Pattern 1: Required Fields, Allow Extras

Most projects have files (README.md, etc.) without frontmatter. Use `required` for must-have fields but allow custom fields:

```json
{
  "type": "object",
  "required": ["title", "description"],
  "additionalProperties": true,
  "properties": {
    "title": { "type": "string", "minLength": 1 },
    "description": { "type": "string" },
    "category": { "enum": ["guide", "reference", "tutorial", "api"] }
  }
}
```

**Behavior**:
- Files without frontmatter: **Error** (missing required fields)
- Files with partial frontmatter: **Error** (missing required fields)
- Files with complete frontmatter: **Valid**
- Extra fields allowed: **Yes**

#### Pattern 2: Optional Fields Only

For projects where frontmatter is optional:

```json
{
  "type": "object",
  "additionalProperties": true,
  "properties": {
    "title": { "type": "string" },
    "description": { "type": "string" },
    "category": { "enum": ["guide", "reference", "tutorial", "api"] }
  }
}
```

**Behavior**:
- Files without frontmatter: **Valid** (all fields optional)
- Files with frontmatter: **Validated** (fields must match schema types)
- Extra fields allowed: **Yes**

#### Pattern 3: Strict Schema

For knowledge bases where all metadata is required:

```json
{
  "type": "object",
  "required": ["title", "description", "category", "keywords"],
  "additionalProperties": false,
  "properties": {
    "title": { "type": "string", "minLength": 1 },
    "description": { "type": "string" },
    "category": { "enum": ["guide", "reference", "tutorial", "api"] },
    "keywords": { "type": "array", "items": { "type": "string" } },
    "source_url": { "type": "string", "format": "uri" }
  }
}
```

**Behavior**:
- Files without frontmatter: **Error** (missing required fields)
- Extra fields: **Error** (`additionalProperties: false`)
- All fields must match types: **Yes**

### CLI Usage

The `vat resources validate` command supports frontmatter validation:

```bash
# Parse frontmatter, report YAML errors only
vat resources validate docs/

# Validate against JSON Schema
vat resources validate docs/ --frontmatter-schema schema.json

# Example output with schema validation
vat resources validate docs/ --frontmatter-schema schema.json
# Resources validated: 42
# Links validated: 156
# Frontmatter errors:
#   docs/guide.md: Missing required property 'description'
#   docs/api.md: Property 'category' must be one of: guide, reference, tutorial, api
```

### Validation Result

Frontmatter findings are emitted into the same unified `result.issues` array as
link findings — each carries a `FRONTMATTER_*` registry code (e.g.
`FRONTMATTER_MISSING`, `FRONTMATTER_SCHEMA_ERROR`, `FRONTMATTER_INVALID_YAML`)
and a resolved `severity`. There is no separate `frontmatterValidation` field.

```typescript
const result = await registry.validate();

const frontmatterIssues = result.issues.filter((i) =>
  i.code.startsWith('FRONTMATTER_'),
);
for (const issue of frontmatterIssues) {
  console.log(`[${issue.severity}] ${issue.code} at ${issue.location}: ${issue.message}`);
}
```

### Example Schemas

#### Knowledge Base Schema

```json
{
  "type": "object",
  "required": ["title", "description"],
  "additionalProperties": true,
  "properties": {
    "title": { "type": "string", "minLength": 1 },
    "description": { "type": "string" },
    "category": { "enum": ["guide", "reference", "tutorial", "api"] },
    "keywords": { "type": "array", "items": { "type": "string" } },
    "source_url": { "type": "string", "format": "uri" },
    "author": { "type": "string" },
    "last_updated": { "type": "string", "format": "date" }
  }
}
```

#### Blog Post Schema

```json
{
  "type": "object",
  "required": ["title", "date", "author"],
  "additionalProperties": false,
  "properties": {
    "title": { "type": "string", "minLength": 1 },
    "date": { "type": "string", "format": "date" },
    "author": { "type": "string" },
    "tags": { "type": "array", "items": { "type": "string" } },
    "excerpt": { "type": "string" },
    "featured": { "type": "boolean" }
  }
}
```

#### API Documentation Schema

```json
{
  "type": "object",
  "required": ["title", "api_version"],
  "additionalProperties": true,
  "properties": {
    "title": { "type": "string", "minLength": 1 },
    "api_version": { "type": "string", "pattern": "^\\d+\\.\\d+\\.\\d+$" },
    "endpoint": { "type": "string" },
    "method": { "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"] },
    "deprecated": { "type": "boolean" }
  }
}
```

### Error Handling

```typescript
for (const { filePath, frontmatter } of registry.getAllResources()) {
  const issues = validateCompiledFrontmatter(frontmatter, compiled, filePath); // `compiled` as above

  if (issues.length > 0) console.error(`\n${filePath}:`);
  for (const issue of issues) {
    console.error(`  - ${issue.message}`);
    if (issue.field) console.error(`    Field: ${issue.field}`);
  }
}
```

### Common Validation Errors

- **Missing required property**: Field specified in `required` array is missing
- **Invalid type**: Field value doesn't match the type (e.g., number instead of string)
- **Invalid enum value**: Field value is not in the allowed enum values
- **Invalid format**: String doesn't match the format constraint (e.g., "uri", "date")
- **Additional property not allowed**: Extra field present when `additionalProperties: false`
- **YAML parsing error**: Invalid YAML syntax in frontmatter

## Schemas

All types are backed by Zod schemas for runtime validation. You can import schemas for advanced use cases:

```typescript
import {
  ResourceMetadataSchema,
  ResourceLinkSchema,
  ValidationResultSchema
} from '@vibe-agent-toolkit/resources';

// Runtime validation, of a value nothing has checked yet
declare const data: unknown;
const result = ResourceMetadataSchema.safeParse(data);
if (result.success) {
  console.log('Valid resource:', result.data);
}

// Convert to JSON Schema
import { toJsonSchema } from '@vibe-agent-toolkit/schema';
const jsonSchema = toJsonSchema(ResourceMetadataSchema);
```

## Advanced Usage

### Parse Individual Files

For advanced use cases, parse a single file with `parseFileCached`:

```typescript
import { decideMarkdown, parseFileCached } from '@vibe-agent-toolkit/resources';

const result = await parseFileCached(decideMarkdown('/abs/path/to/document.md'), { dispatcher: undefined });
console.log('Links:', result.links);
console.log('Headings:', result.headings);
console.log('Content:', result.content);
console.log('Size:', result.sizeBytes);
console.log('Estimated tokens:', result.estimatedTokenCount);
```

`parseFileCached` is content-addressed: it keys on the file's bytes plus the parser they route to
(`decideMarkdown(path)` says Markdown, `decideDocument(path, 'html')` HTML), so a second call for unchanged content is
served from VAT's cache folder instead of being parsed again. Set `VAT_CACHE=0` to disable it. For text you
hold, call `parseContentCached(content, decideMarkdown(path), { dispatcher: undefined })`.

A parse runs in a worker thread, which the call starts and ends. To parse many documents, open one
dispatcher around them with `withParseDispatcher` and pass it as `dispatcher`.

### Query Patterns

```typescript
// Find all documentation
const docs = registry.getResourcesByPattern('**/docs/**/*.md');

// Find all READMEs
const readmes = registry.getResourcesByPattern('**/README.md');

// Find specific subdirectory
const apiDocs = registry.getResourcesByPattern('docs/api/**/*.md');

// Complex patterns
const guides = registry.getResourcesByPattern('**/+(guide|tutorial)*.md');
```

### Handle Validation Errors

```typescript
const result = await registry.validate();

// Filter by severity
const errors = result.issues.filter(i => i.severity === 'error');
const warnings = result.issues.filter(i => i.severity === 'warning');

// Group by resource
const issuesByResource = new Map<string, ValidationIssue[]>();
for (const issue of result.issues) {
  const key = issue.location ?? '(unknown)';
  const issues = issuesByResource.get(key) ?? [];
  issues.push(issue);
  issuesByResource.set(key, issues);
}

// Show summary
for (const [path, issues] of issuesByResource) {
  console.log(`\n${path}:`);
  for (const issue of issues) {
    console.log(`  [${issue.severity}] Line ${issue.line}: ${issue.message}`);
  }
}
```

## Examples

### Validate Project Documentation

```typescript
import { ResourceRegistry } from '@vibe-agent-toolkit/resources';

async function validateDocs() {
  const registry = new ResourceRegistry();

  // Crawl all markdown in project
  await crawlFolder(registry, '.', { exclude: ['**/node_modules/**', '**/dist/**', '**/.git/**'] }); // as under `crawl`

  // Validate
  const result = await registry.validate();

  if (!result.passed) {
    console.error(`\nValidation found ${result.errorCount} issues\n`);

    for (const issue of result.issues.filter(i => i.severity === 'error')) {
      console.error(`${issue.location ?? '(unknown)'}:${issue.line ?? '?'}`);
      console.error(`  ${issue.message}`);
      if (issue.suggestion) {
        console.error(`  Suggestion: ${issue.suggestion}`);
      }
    }

    process.exit(1);
  }

  console.log(`✓ All links valid (${result.totalLinks} links in ${result.totalResources} files)`);
}

validateDocs();
```

### Build Resource Graph

```typescript
import { ResourceRegistry } from '@vibe-agent-toolkit/resources';

async function buildGraph() {
  const registry = new ResourceRegistry();
  await crawlFolder(registry, './docs'); // as under `crawl`

  // Resolve all cross-references
  registry.resolveLinks();

  // Build dependency graph
  const graph = new Map<string, Set<string>>();

  for (const resource of registry.getAllResources()) {
    const deps = new Set<string>();

    for (const link of resource.links) {
      if (link.type === 'local_file' && link.resolvedId) {
        deps.add(link.resolvedId);
      }
    }

    graph.set(resource.id, deps);
  }

  // Show dependencies
  for (const [id, deps] of graph) {
    if (deps.size > 0) {
      console.log(`${id} depends on: ${[...deps].join(', ')}`);
    }
  }
}

buildGraph();
```

### Generate Link Report

```typescript
async function linkReport() {
  const registry = new ResourceRegistry();
  await crawlFolder(registry, './docs'); // as under `crawl`

  const result = await registry.validate();

  // Statistics
  console.log('Link Statistics:');
  console.log(`  Total: ${result.totalLinks}`);
  for (const [type, count] of Object.entries(result.linksByType)) {
    const percentage = ((count / result.totalLinks) * 100).toFixed(1);
    console.log(`  ${type}: ${count} (${percentage}%)`);
  }

  // External links
  console.log('\nExternal Links:');
  for (const resource of registry.getAllResources()) {
    const externalLinks = resource.links.filter(l => l.type === 'external');
    if (externalLinks.length > 0) {
      console.log(`\n${resource.filePath}:`);
      for (const link of externalLinks) {
        console.log(`  - ${link.href}`);
      }
    }
  }
}

linkReport();
```

## How It Works

1. **Parsing** - Uses [unified](https://unifiedjs.com/) and [remark](https://remark.js.org/) to parse markdown into an AST (Abstract Syntax Tree)
2. **Link Extraction** - Traverses AST to find all links (regular, reference-style, autolinks)
3. **Heading Extraction** - Builds a hierarchical tree of headings with GitHub-style slugs
4. **Link Classification** - Classifies links as local_file, anchor, external, email, or unknown
5. **Validation** - Checks file existence, anchor validity, and cross-references
6. **Resolution** - Maps local_file links to resource IDs for dependency tracking

## Link Types

### Local File Links

```markdown
[Guide](./guide.md)
[API](../api/README.md)
[Doc with anchor](./doc.md#section)
```

Validated by checking:
- File exists on filesystem
- If anchor present, heading exists in target file

### Anchor Links

```markdown
[Section](#section-name)
[Heading](#heading-slug)
```

Validated by checking:
- Heading with matching slug exists in current file
- Slugs are GitHub-style (lowercase, hyphenated)

### External Links

```markdown
[Google](https://google.com)
[Docs](https://example.com/docs)
```

Not requested by default. `vat resources validate --check-external-urls`, or `checkExternalUrls: true` in the options of `validate()`, requests each one: see [External URL Validation](../../docs/external-url-validation.md).

### Email Links

```markdown
[Contact](mailto:user@example.com)
```

Valid by default.

## Platform Support

- Cross-platform (Windows, macOS, Linux)
- Node.js 18+ (ESM only)
- Bun 1.0+

## Dependencies

- [unified](https://unifiedjs.com/) - Markdown processing framework
- [remark-parse](https://github.com/remarkjs/remark/tree/main/packages/remark-parse) - Markdown parser
- [remark-gfm](https://github.com/remarkjs/remark-gfm) - GitHub Flavored Markdown support
- [remark-frontmatter](https://github.com/remarkjs/remark-frontmatter) - Front matter support (future use)
- [unist-util-visit](https://github.com/syntax-tree/unist-util-visit) - AST traversal
- [picomatch](https://github.com/micromatch/picomatch) - Glob pattern matching
- [zod](https://zod.dev/) - Schema validation

## Related Packages

- [@vibe-agent-toolkit/utils](../utils/README.md) - Core shared utilities

## Future Enhancements

Planned features for future releases:

- Front matter parsing (title, description, tags)
- ID override via front matter
- Circular reference detection
- Link rewriting for bundling resources
- Performance optimization for large projects
- Integration with tiktoken for accurate token counting

## Documentation

- [Project Documentation](../../docs/README.md)
- [Architecture](../../docs/architecture/README.md)

## License

MIT
