# vat rag - RAG (Retrieval-Augmented Generation) Commands

## Overview

The `vat rag` commands provide semantic search capabilities over your markdown documentation
using vector embeddings. RAG enables you to query your docs using natural language and get
back the most relevant content based on meaning, not just keyword matching.

## Quick Start

```bash
# 1. Index your documentation (recursively finds all *.md under docs/)
vat rag index docs/

# 2. Query for relevant content
vat rag query "error handling patterns"

# 3. Check database statistics
vat rag stats

# 4. Clear database when needed
vat rag clear
```

## Commands

### vat rag index [path]

**Purpose:** Index markdown files into vector database for semantic search

**What it does:**
1. Discovers markdown files recursively (respects config include/exclude patterns)
2. Chunks documents into smaller pieces for efficient embedding
3. Generates vector embeddings using transformer models (Xenova/all-MiniLM-L6-v2)
4. Stores chunks and embeddings in LanceDB vector database
5. Supports incremental updates (skips files with unchanged content)

**Path Argument Behavior:**
- `[path]` restricts the crawl to that subtree of the project
- Recursively finds all `*.md` / `*.html` files under that directory
- The path **replaces** the config's `resources.include` patterns
- The config's `resources.exclude` patterns **still apply**, so a path run never
  indexes build output or vendored trees the project excluded
- If the path lies outside the project root the config's patterns cannot apply;
  they are dropped and a warning is printed
- To index the project's full configured set, run without a path argument:
  `vat rag index`

**Options:**
- `[path]` - Base directory to crawl (defaults to current directory)
- `--db <path>` - Database path (default: `.rag-db` in project root)
- `--debug` - Enable debug logging

**Exit Codes:** derived from the published report (`status: ok | findings | error`)
- `0` - `ok`: every submitted file is indexed, or skipped as unchanged
- `1` - `findings`: the run finished and at least one file is NOT in the index — each is a `RAG_DOCUMENT_INDEX_FAILED` error finding located at its path, whether the provider failed to chunk or embed it or the crawl enumerated it and could not read it (a permission-denied file is reported here, never silently dropped). A run that found no file at all is a `RESOURCE_CHECK_BROKEN` finding: it examined nothing
- `2` - `error`: the run could not do its job; `error.code` says why — `USAGE_INVALID` (a path argument that names nothing, or no `--db` and no project root), `INPUT_UNREADABLE` (a project `.rag-db` that is a file or a directory holding anything but a RAG database — a `--db` that is, or lies under, a file, or a `--db` directory holding anything but the tables `vat rag index` writes, is `USAGE_INVALID` naming the path and its entries; an empty directory, an existing RAG database, one holding only operating-system litter such as `.DS_Store`, and a path that does not exist yet are indexed into; on a refusal nothing is indexed or written; an existing database whose chunk table cannot be read is `INPUT_UNREADABLE` too, refused once rather than one finding per file, and the message names the cause — files the OS refuses, named with the errno (fix their permissions: clearing would fail on the same files), a table another tool or build wrote or whose metadata fields have changed type since (what differs is named), or damaged files; `vat rag clear` removes either of the last two), `RUN_INCOMPLETE` (the database directory cannot be examined, listed, created or written — a read-only parent, say: the database is what the verb writes), `CONFIG_INVALID`, `BACKEND_UNAVAILABLE` (the optional RAG backend is not installed; the message names the package), or `INTERNAL_ERROR` (any other database error)

A `RAG_METADATA_NOT_STORED` warning names a metadata field a document is indexed without, because the metadata schema does not accept its value or a required one is absent; a `RAG_CHUNKING_CONFIG_ADJUSTED` warning says the chunk budget was adjusted. Neither changes the exit code.

**Files that hold credentials are not indexed.** A document on the credentials list (`.env.md`, anything in a `.ssh` folder; the list is under [`DATA_CREDENTIAL_FILE_NOT_ROUTED`](../../../docs/validation-codes.md#data_credential_file_not_routed)) is left out, counted in `resourcesWithheld` and named by a `RAG_DOCUMENT_WITHHELD` warning, which does not change the exit code. An index built by an earlier version may hold its text: the next `vat rag index` removes the rows, but LanceDB keeps the old versions on disk, so run `vat rag clear` and index again.

**Output:** the report envelope as YAML on stdout (schema `packages/cli/schemas/rag-index.json`). `examined` counts the files submitted, read or not; `data` holds the counters.

**Example:**
```bash
# Index all *.md files recursively under docs/
vat rag index docs/
# Equivalent to: find all files matching docs/**/*.md pattern

# Output:
# ---
# status: ok
# examined: 12
# findings: []
# summary: { errors: 0, warnings: 0, info: 0 }
# gate: { strict: false }
# durationMs: 2400
# data:
#   resourcesIndexed: 12
#   resourcesSkipped: 0
#   resourcesEmpty: 0      # frontmatter-only or blank files: counted, not stored
#   resourcesUpdated: 0
#   resourcesWithheld: 0   # on the credentials list: left out, each a warning
#   chunksCreated: 48
#   chunksDeleted: 0
```

**Incremental Updates:**

The index command is idempotent - run it multiple times and it will:
- Skip files with unchanged content (content hash matching)
- Update files that changed (delete old chunks, add new ones)
- Add new files that weren't previously indexed

```bash
# First run: indexes all *.md files recursively under docs/
vat rag index docs/

# Second run (no changes): skips all files (content hash match)
vat rag index docs/
# resourcesSkipped: 12, chunksCreated: 0

# After editing one file: updates only that file
vat rag index docs/
# resourcesSkipped: 11, resourcesUpdated: 1
# chunksDeleted: 4, chunksCreated: 5
```

### vat rag query <text>

**Purpose:** Search vector database using semantic similarity

**What it does:**
1. Converts your query text to a vector embedding
2. Searches database for chunks with similar embeddings (cosine similarity)
3. Returns ranked results with full chunk content and metadata
4. Results are ordered by relevance (most similar first)

**Options:**
- `<text>` - Query text (required)
- `--limit <n>` - Maximum results to return (default: 10)
- `--db <path>` - Database path (default: `.rag-db` in project root)
- `--debug` - Enable debug logging

**Exit Codes:**
- `0` - `ok`: the index was searched — a query matching nothing is `ok` with `chunks: []`
- `2` - `error`: `INPUT_UNREADABLE` when nothing is indexed yet — no project database, no chunk table, or a table of zero chunks, one outcome every way (run `vat rag index`) — or when the database directory cannot be read; `USAGE_INVALID` with no `--db` and no project root, or a `--db` that is not a RAG database — nothing there, a file, or a directory holding anything but the tables `vat rag index` writes, operating-system litter such as `.DS_Store` aside (nothing is read, created or removed; the project's own `.rag-db` holding anything else is `INPUT_UNREADABLE`); `BACKEND_UNAVAILABLE`; or `INTERNAL_ERROR` (an embedding failure). A chunk table that cannot be read is `INPUT_UNREADABLE`, the message naming the cause: files the OS refuses (named with the errno — fix their permissions), a table another tool or build wrote, or damaged files — a table manifest that will not open, or data files that will not read; `vat rag clear` removes either of the last two

**Output:** the report envelope as YAML on stdout (schema `packages/cli/schemas/rag-query.json`). `examined` counts the chunks in the index searched; `data` holds `root` (the directory every `filePath` is relative to), `query`, `stats` and `chunks`.

**Example:**
```bash
vat rag query "error handling patterns" --limit 5

# Output:
# ---
# status: ok
# examined: 48
# findings: []
# ...
# data:
#   root: /path/to/project
#   query: error handling patterns
#   stats:
#     totalMatches: 5
#     searchDurationMs: 62
#     embedding:
#       model: Xenova/all-MiniLM-L6-v2
#   chunks:
#   - chunkId: doc1-chunk2
#     resourceId: doc1-hash
#     filePath: docs/guide.md
#     headingPath: Error Handling > Try-Catch Patterns
#     headingLevel: 2
#     startLine: 42
#     endLine: 58
#     title: Developer Guide
#     type: markdown
#     contentHash: abc123...
#     tokenCount: 245
#     embeddingModel: Xenova/all-MiniLM-L6-v2
#     embeddedAt: 2025-12-29T10:30:45.123Z
#     content: |
#       ## Try-Catch Patterns
#
#       When handling errors in async code...
#       [full content, not truncated]
#   - [more chunks...]
# ---
```

**Chunk Fields Explained:**

Each chunk includes comprehensive metadata:

**Identifiers:**
- `chunkId` - Unique ID for this chunk
- `resourceId` - ID of source document (content-based hash)

**Location:**
- `filePath` - Path to source markdown file, relative to `data.root`
- `headingPath` - Full heading hierarchy (e.g., "Guide > Setup > Installation")
- `headingLevel` - Markdown heading level (1-6)
- `startLine` / `endLine` - Line numbers in source file

**Metadata:**
- `title` - Document title (from frontmatter or first heading)
- `type` - Resource type (always "markdown" currently)
- `tags` - Tags from frontmatter (if present)

**Technical:**
- `contentHash` - Hash of chunk content (for change detection)
- `tokenCount` - Approximate token count for this chunk
- `embeddingModel` - Model used to generate embedding
- `embeddedAt` - ISO 8601 timestamp when the embedding was created

**Context:**
- `previousChunkId` - ID of previous chunk in same document (if exists)
- `nextChunkId` - ID of next chunk in same document (if exists)

**Content:**
- `content` - Full text content of the chunk (not truncated)

### vat rag stats

**Purpose:** Display vector database statistics and metadata

**What it does:**
1. Queries database for total chunk and resource counts
2. Shows embedding model information
3. Reports database size and last indexed timestamp
4. Useful for verifying indexing completed successfully

**Options:**
- `--db <path>` - Database path (default: `.rag-db` in project root)
- `--debug` - Enable debug logging

**Exit Codes:**
- `0` - `ok`: the database was read — an existing database that holds nothing reports zeros
- `2` - `error`: `USAGE_INVALID` with no `--db` and no project root, or a `--db` that is not a RAG database — nothing there, a file, or a directory holding anything but the tables `vat rag index` writes, operating-system litter such as `.DS_Store` aside (nothing is read, created or removed); `INPUT_UNREADABLE` when the project has no database yet (run `vat rag index`), its `.rag-db` is a file or holds anything else, or the database cannot be read (a directory the OS will not list; a chunk table whose files the OS refuses, named with the errno — fix their permissions; or one another tool or build wrote, or whose manifests or data files are damaged — `vat rag clear` removes those); `BACKEND_UNAVAILABLE`; or `INTERNAL_ERROR`

`vat rag stats` only reads: it never creates the database it is asked about.

**Output:** the report envelope as YAML on stdout (schema `packages/cli/schemas/rag-stats.json`); `examined` is 1, the database opened.

**Example:**
```bash
vat rag stats

# Output:
# ---
# status: ok
# examined: 1
# findings: []
# ...
# data:
#   totalChunks: 48
#   totalResources: 12
#   dbSizeBytes: 0
#   embeddingModel: Xenova/all-MiniLM-L6-v2
#   lastIndexed: 2025-12-29T10:30:45.123Z
```

**Field Descriptions:**
- `totalChunks` - Total document chunks in database
- `totalResources` - Unique documents indexed
- `dbSizeBytes` - Database size (0 if not available from provider)
- `embeddingModel` - Transformer model used for embeddings
- `lastIndexed` - Timestamp of most recent indexing operation

### vat rag clear

**Purpose:** Delete entire RAG database directory

**What it does:**
1. Checks the path is a RAG database (refuses anything else)
2. Deletes entire database directory (`.rag-db/` by default), without opening it
3. Removes all indexed data and embeddings
4. Cannot be undone - use with caution

**When to use:**
- Changing embedding models (incompatible with existing embeddings)
- Database corruption detected
- Starting fresh after major documentation restructure
- Testing/development (reset to clean state)

**Options:**
- `--db <path>` - Database path (default: `.rag-db` in project root)
- `--debug` - Enable debug logging

**Exit Codes:**
- `0` - `ok`: the database was cleared
- `2` - `error`: `USAGE_INVALID` with no `--db` and no project root, or a `--db` that is not a RAG database — nothing there, a file, a symbolic link (the refusal names the real path to clear), or a directory holding anything but the tables `vat rag index` writes (nothing is read, created or removed); `INPUT_UNREADABLE` when the project has no database to clear, or its `.rag-db` is a file, a link or holds anything else; `RUN_INCOMPLETE` when the database directory cannot be examined or listed (it is what the verb removes), or the OS stopped the removal partway (part of the database may be gone — make it writable and clear again); `BACKEND_UNAVAILABLE`; or `INTERNAL_ERROR`

`vat rag clear` removes a database without opening it, so a database whose files are damaged can still be cleared. It removes only a directory holding nothing but the tables `vat rag index` writes (or nothing at all), operating-system litter such as `.DS_Store`, `Thumbs.db`, `desktop.ini` and `._*` files aside (regular files only, and each must start with the bytes the OS writes into it — the AppleDouble header for `._*`, Finder's `Bud1` header for `.DS_Store`, an OLE compound-file header for `Thumbs.db`; `desktop.ini` has none, so its name decides. A `._notes` file of your own, or a directory or symbolic link carrying one of those names, is the user's, and makes the directory not a database); any other directory is refused and left as it is, and so is a symbolic link to a database — removing the link would leave the database in place.

**Output:** the report envelope as YAML on stdout (schema `packages/cli/schemas/rag-clear.json`); `examined` is 1, the database removed, and `data` is `{ cleared: true }`.

**Example:**
```bash
vat rag clear

# Output:
# ---
# status: ok
# examined: 1
# findings: []
# ...
# data:
#   cleared: true
```

**Warning:** This operation is **permanent and cannot be undone**. The entire
database directory will be deleted. After clearing, re-run `vat rag index` to
rebuild the database from your markdown source files.

## Configuration

RAG respects the same `vibe-agent-toolkit.config.yaml` patterns as other commands:

```yaml
resources:
  include:
    - "docs/**/*.md"
    - "README.md"
  exclude:
    - "node_modules/**"
    - "docs/plans/**"  # Exclude planning docs
    - "**/test/**"
```

**Note:** RAG only indexes files that match the configured patterns. Update your
config to control which markdown files are indexed.

## How RAG Works

### 1. Document Chunking

Large documents are split into smaller chunks (default: 512 tokens each) because:
- Transformer models have input length limits
- Smaller chunks provide more precise search results
- Users get exactly the relevant section, not entire documents

Chunks preserve context:
- Maintain heading hierarchy
- Link to previous/next chunks
- Include source file location (line numbers)

### 2. Vector Embeddings

Each chunk is converted to a 384-dimensional vector using the
`Xenova/all-MiniLM-L6-v2` transformer model. Semantically similar text produces
similar vectors, enabling semantic search.

**Example:**
- Query: "error handling"
- Matches: "exception management", "failure recovery", "try-catch patterns"
- Why: Similar meaning → similar vectors

### 3. Vector Search

When you query:
1. Query text → vector embedding (same model)
2. Database searches for chunks with similar vectors (cosine similarity)
3. Returns top N most similar chunks, ranked by relevance

## Database Storage

RAG uses LanceDB for local vector storage:

- **Format:** Columnar Apache Arrow format
- **Location:** `.rag-db/` directory (configurable)
- **Size:** Depends on documents (embeddings are 384 floats × chunk count)
- **Portability:** Database directory can be copied/moved

**Git:** Add `.rag-db/` to `.gitignore` (databases are generated, not source)

## Performance Tips

**Indexing:**
- First indexing takes time (embedding generation is CPU-intensive)
- Incremental updates are fast (only changed files re-indexed)
- Larger chunks = fewer chunks = faster indexing (but less precise search)

**Querying:**
- First query after starting CLI is slower (model loading)
- Subsequent queries are fast (model cached in memory)
- Use `--limit` to reduce result size for faster responses

**Chunk Size:**
Default 512 tokens balances:
- Precision (smaller chunks → more precise matches)
- Context (larger chunks → more complete information)
- Performance (fewer chunks → faster indexing/search)

## Embedding Model

Current model: `Xenova/all-MiniLM-L6-v2`

**Characteristics:**
- 384-dimensional embeddings
- Fast inference (~50ms per chunk)
- Good quality for documentation search
- Runs locally (no API calls, no cost, privacy-preserving)

**Changing Models:**

To use a different model, you'll need to:
1. Update model in code (currently hardcoded)
2. Run `vat rag clear` (embeddings are model-specific)
3. Re-index documents with new model

Different models produce incompatible embeddings - never mix embeddings from
different models in the same database.

## Integration Examples

### CI/CD: Verify documentation indexed

```yaml
# GitHub Actions
- name: Build RAG database
  run: vat rag index docs/

- name: Verify database created
  run: vat rag stats | grep 'totalChunks'
```

### CLI Tool: Query from script

```bash
#!/bin/bash
# Search docs and extract first result

query="$1"
result=$(vat rag query "$query" --limit 1)
echo "$result" | yq '.chunks[0].content'
```

### Pre-commit: Keep database fresh

```yaml
# .husky/pre-commit
vat rag index --debug
```

## Troubleshooting

### "No data indexed yet"

**Error:** Query or stats fails with "No data indexed yet"

**Solution:** Run `vat rag index` first to create the database

```bash
vat rag index docs/
vat rag query "your search"
```

### Outdated search results

**Problem:** Query returns content that no longer exists in docs

**Solution:** Re-index to update database (automatic change detection)

```bash
vat rag index docs/
```

### Database corruption

**Problem:** Errors about corrupted database or schema mismatches

**Solution:** Clear and rebuild

```bash
vat rag clear
vat rag index docs/
```

### Poor search results

**Problem:** Queries don't return expected content

**Possible causes:**
1. Content not indexed yet → Run `vat rag index`
2. Query too broad/vague → Be more specific
3. Chunk boundaries split relevant content → Adjust chunk size (future feature)

## Requirements

| Subcommand | `projectRoot` | Config |
|---|---|---|
| `vat rag index [path]` | optional (tolerates absence — `--db` supplies the path directly) | required fields (`rag.*`) when `--db` is not supplied; otherwise unused |
| `vat rag query <text>` | optional (`--db` overrides) | required file with `rag.*` for default db lookup |
| `vat rag stats` | optional (`--db` overrides) | required file with `rag.*` for default db lookup |
| `vat rag clear` | optional (`--db` overrides) | required file with `rag.*` for default db lookup |

RAG commands are unusual: they tolerate a missing `projectRoot` because the
caller can always specify `--db <path>` explicitly. But when `--db` is omitted,
VAT needs `rag.*` config fields to locate the configured store. The two
mechanisms are complementary — `--db` is for one-off use, `rag.*` config is for
project-default behavior.

See [Roots and Config — Canonical Concepts](../../../docs/concepts/roots-and-config.md)
for terminology.

## More Information

- **GitHub:** https://github.com/jdutton/vibe-agent-toolkit
- **Issues:** https://github.com/jdutton/vibe-agent-toolkit/issues
- **Embedding Model:** https://huggingface.co/Xenova/all-MiniLM-L6-v2
- **LanceDB:** https://lancedb.com

## Example reports

Each block below is a real document from the built CLI, trimmed where noted; `packages/cli/test/integration/tagged-report-examples.integration.test.ts` validates every `vat-report=<verb>` block against that verb's registered schema.

### `rag index`

Two markdown files indexed. Produced by `vat rag index knowledge --db .rag-db`.

```yaml vat-report=rag index
status: ok
examined: 2
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 14560
data:
  resourcesIndexed: 2
  resourcesSkipped: 0
  resourcesEmpty: 0
  resourcesWithheld: 0
  resourcesUpdated: 0
  chunksCreated: 2
  chunksDeleted: 0
```

### `rag stats`

The index just built. Produced by `vat rag stats --db .rag-db`.

```yaml vat-report=rag stats
status: ok
examined: 1
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 246
data:
  totalChunks: 2
  totalResources: 2
  dbSizeBytes: 16318
  embeddingModel: Xenova/all-MiniLM-L6-v2
  lastIndexed: 2026-10-04T00:30:54.226Z
```

### `rag query`

One match; each hit is under `data.chunks`. Produced by `vat rag query "when do I file an expense report" --db .rag-db --limit 1`.

```yaml vat-report=rag query
status: ok
examined: 2
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 996
data:
  root: /work/project
  query: when do I file an expense report
  stats:
    totalMatches: 1
    searchDurationMs: 920
    embedding:
      model: Xenova/all-MiniLM-L6-v2
  chunks:
    - chunkId: knowledge-playbooks-expenses-md-chunk-0
      resourceId: knowledge-playbooks-expenses-md
      filePath: knowledge/playbooks/expenses.md
      headingPath: Expense reports
      headingLevel: 1
      startLine: 5
      endLine: 8
      type: playbook
      contentHash: 2d7cb5f57ef71b95a61bb71d5c8a550a1cf1841936205a605c465422663b8d27
      tokenCount: 10
      embeddingModel: Xenova/all-MiniLM-L6-v2
      embeddedAt: 2026-10-04T00:22:49.099Z
      content: |-
        # Expense reports

        File within 30 days.
```

### `rag clear`

The index removed. Produced by `vat rag clear --db .rag-db`.

```yaml vat-report=rag clear
status: ok
examined: 1
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 57
data:
  cleared: true
```
