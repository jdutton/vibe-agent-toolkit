# @vibe-agent-toolkit/rag-lancedb

LanceDB implementation of RAG interfaces for vibe-agent-toolkit.

## Overview

This package provides a complete RAG (Retrieval-Augmented Generation) implementation using LanceDB as the vector database. It implements both `RAGQueryProvider` (read-only) and `RAGAdminProvider` (read/write) interfaces.

**Features:**
- Local file-based vector database (no server required)
- Fast vector search with LanceDB
- Resource-level change detection (content hashing)
- Readonly and admin modes
- Persistent storage with Apache Arrow

## Installation

```bash
bun add @vibe-agent-toolkit/rag-lancedb
```

## Custom Metadata

LanceDBRAGProvider supports custom metadata schemas with automatic type inference.

### Basic Usage (Default Metadata)

```typescript
import { LanceDBRAGProvider } from '@vibe-agent-toolkit/rag-lancedb';

const provider = await LanceDBRAGProvider.create({
  dbPath: './rag-db',
});

// Query with default metadata filters
const result = await provider.query({
  text: 'authentication',
  filters: {
    metadata: {
      tags: ['security'],
      type: 'guide',
    },
  },
});

// Chunks have default metadata
result.chunks[0].filePath; // ✅ string
result.chunks[0].tags; // ✅ string[] | undefined
```

### Custom Metadata Schema

Define a custom schema and the provider automatically infers types:

```typescript
import { z } from 'zod';
import { LanceDBRAGProvider } from '@vibe-agent-toolkit/rag-lancedb';

const MyMetadataSchema = z.object({
  domain: z.string(),
  category: z.string().optional(),
  priority: z.number(),
  keywords: z.array(z.string()),
  contentType: z.string().optional(),
});

const provider = await LanceDBRAGProvider.create<z.infer<typeof MyMetadataSchema>>({
  dbPath: './rag-db',
  metadataSchema: MyMetadataSchema,
});

// Query with custom metadata filters (type-safe!)
const result = await provider.query({
  text: 'authentication',
  filters: {
    metadata: {
      domain: 'security', // ✅ Type-safe
      priority: 1, // ✅ Type-safe
      // category: 123, // ❌ Type error: not a string
    },
  },
});

// Chunks have custom metadata (fully typed)
result.chunks[0].domain; // ✅ string
result.chunks[0].priority; // ✅ number
result.chunks[0].keywords; // ✅ string[]
```

### Extending Default Metadata

Combine default metadata with custom fields:

```typescript
import { DefaultRAGMetadataSchema } from '@vibe-agent-toolkit/rag';

const ExtendedSchema = DefaultRAGMetadataSchema.extend({
  domain: z.string(),
  priority: z.number().optional(),
  keywords: z.array(z.string()).optional(),
});

const provider = await LanceDBRAGProvider.create<z.infer<typeof ExtendedSchema>>({
  dbPath: './rag-db',
  metadataSchema: ExtendedSchema,
});
const result = await provider.query({ text: 'authentication' });

// Chunks have both default and custom fields
result.chunks[0].filePath; // ✅ Default field
result.chunks[0].tags; // ✅ Default field
result.chunks[0].domain; // ✅ Custom field
```

### Schema Serialization

LanceDB uses Apache Arrow format, which requires consistent column types. Each metadata field is stored by its Zod type, whatever wraps that type (`.optional()`, `.default()`, `.refine()`, `.transform()`, `.brand()`, `.readonly()`, `.catch()`, `z.lazy()`, `z.preprocess()`):

| Zod type | Stored as |
|---|---|
| string, enum | Text |
| number | Number |
| boolean | 0 or 1 |
| date | Unix timestamp in milliseconds, read from an ISO 8601 date or date-time (see below) |
| bigint | Text |
| array | Comma-separated text, or JSON when that would not read back as the same list |
| anything else (object, union, record, literal) | JSON; a bigint or `Date` inside it is kept as one |

A field the document does not have is stored as null and reads back as missing.

**A value the field's schema does not accept is not stored.** The document is still indexed, and `IndexResult.warnings` has one `RAG_METADATA_NOT_STORED` entry for each such document and field, on every run until it is fixed. A required field the document does not have is reported the same way. This covers the whole schema: enum members, list items, object properties and refinements. A refinement that throws, or that is asynchronous, has not accepted the value, so the value is not stored and the entry says why. An asynchronous refinement is started but not awaited, so one that rejects becomes an unhandled rejection in your process: do not use them in a metadata schema.

**Dates** may be a `Date`, or text that is an ISO 8601 date (`2025-01-01`) or date-time (`2025-01-01T10:00`) of a real calendar day. Text with no time zone is read as UTC, so an index and a filter agree on every machine. Anything else (`2025-02-30`, `Sprint 3`, a bare year) is not a date. The same rule applies inside lists, objects and unions, and to `z.coerce.date()`.

What does not come back exactly as given:

- Date text comes back as a `Date` wherever the schema declares one, and a whole number up to 2^53 - 1 comes back as a bigint where it declares a bigint. In a union the first member that accepts the value decides, so put `z.string()` before `z.date()` to keep date text as text.
- A `z.coerce` field stores the converted value.
- A `.transform()` or `.pipe()` field stores the value from before the transform. A `.preprocess()` or `.catch()` field stores a value only if the type inside accepts it as the document gives it.
- Infinity and NaN are not stored in a number field, and become null inside a list or object.
- A `Map` or a `Set` is not kept.
- An object keeps properties its schema does not name.

**Changing a field's type** makes the existing index unreadable under the new schema, so every operation refuses it with `RAG_DATABASE_UNREADABLE`. That includes the type of a list's items, an object's property or a union's members. A change that reads every old value as it was is not refused: a wrapper such as `.optional()`, a string that becomes an enum, a new union member (in a field that already is a union), an object property added or removed. The comparison is with the schema the index was created under, so a property or union member added since then is not checked: clear the index before you change the type of one of those. After a refusal, clear the index, then index again. Adding a field to the metadata schema needs the same.

### Filtering

Filters are compiled into a SQL `WHERE` clause against the LanceDB table. **Two filter keys are honoured**; every other field on the query type is refused with an error rather than ignored (see [Fields the query does not declare are refused](#fields-the-query-does-not-declare-are-refused) below).

| Filter | Behaviour |
|---|---|
| `filters.resourceId` | Exact match on the source resource. Accepts a string or an array (`resourceid IN (...)`). An empty array matches nothing (`1 = 0`). |
| `filters.metadata` | Any field declared in your metadata schema — default or custom. A field **not** declared in that schema **throws**: it can never match, so skipping it would widen the search exactly as the refused filters above did. A value that **stringifies to nothing** matches nothing (`1 = 0`), the same as an empty `resourceId` — that covers `[]`, `['']`, a bare `''` and `[[]]`, and it is the emptiness of the *pattern*, not the length of the array, that decides. "Filter to the set I computed, and the set is empty" is a request nothing satisfies, not a request to see everything. A value the field's schema does not accept (`'false'` for a boolean, `2025-02-30` for a date) also matches nothing. `null` matches the documents that do not have the field. |

All metadata fields (default or custom) are filterable:

```typescript
const result = await provider.query({
  text: 'authentication',
  filters: {
    // Core filter
    resourceId: 'doc-1',

    // Metadata filters (type-safe)
    metadata: {
      domain: 'security',
      priority: 1,
      keywords: ['oauth'], // Array field (substring match)
      tags: ['auth', 'oauth'], // Every member must be present, in any stored order
    },
  },
});
```

Array fields use substring matching (SQL `LIKE`), so `['auth']` also selects a document tagged only `oauth`. Other fields use exact matching on the stored form, so an object filter must list its keys in the order the document does.

**A list is matched member by member.** `tags: ['auth', 'oauth']` compiles to
`(tags LIKE '%auth%' AND tags LIKE '%oauth%')` — one condition per member — so a document
tagged `oauth,auth` matches just as one tagged `auth,oauth` does. Arrays are stored as
text, so matching the list as a single substring would have required you to
guess the stored ORDER, and a list given in the other order returned zero rows with nothing
to say why.

**A member that is the empty string makes the whole filter unsatisfiable** (`1 = 0`), for the
same reason an empty list is: `LIKE '%%'` matches every row, which is the exact inverse of
what a filter means. The rule is about the emitted pattern, not about array length — see the
`filters.metadata` row above.

### Fields the query does not declare are refused

`RAGQuerySchema` is strict and declares only `text`, `limit`, `filters.resourceId` and `filters.metadata`. `query()` and `buildWhereClause` validate against it, so any other key **throws** before the query does any work (no connection, no embedding needed) — it is never dropped. Dropping widens: an unread filter contributes no SQL condition, so the query would run as an unfiltered full-recall search over the whole index.

Removed fields (they were declared, never implemented by any provider):

- `filters.tags`, `filters.type`, `filters.headingPath` — move them under `filters.metadata`.
- `filters.dateRange` — no replacement. Model the date as a field on your own metadata schema and filter on it via `filters.metadata`, or filter the returned chunks yourself.
- `hybridSearch` (any value, including `{ enabled: false }`) — no replacement; search is always pure vector search.

`filters.metadata` is validated against your metadata schema, and an undeclared field throws.

## Quick Start

### Building a RAG Database

```typescript
import { LanceDBRAGProvider } from '@vibe-agent-toolkit/rag-lancedb';
import { OnnxEmbeddingProvider } from '@vibe-agent-toolkit/rag';
import { NO_GIT_MEMBERS, ResourceRegistry, RunContentCache } from '@vibe-agent-toolkit/resources';

// 1. Scan resources
const registry = new ResourceRegistry();
await registry.addResources(['./docs/guide.md', './docs/api.md']);

// 2. Create admin provider
const admin = await LanceDBRAGProvider.create({
  dbPath: './rag-db',
  embeddingProvider: new OnnxEmbeddingProvider(),
});

// 3. Index resources: each one's text is read through the content reader you pass, and checked
//    against the content key the crawl gave it (a file changed since is refused, not indexed)
const result = await admin.indexResources(registry.getAllResources(), new RunContentCache(NO_GIT_MEMBERS));
console.log(`Indexed ${result.chunksCreated} chunks`);

await admin.close();
```

### Querying a RAG Database

```typescript
import { LanceDBRAGProvider } from '@vibe-agent-toolkit/rag-lancedb';

// Open in readonly mode (for agents)
const rag = await LanceDBRAGProvider.create({
  dbPath: './rag-db',
  readonly: true,
});

// Query
// NOTE: `tags` is a metadata field, so it must go under `filters.metadata`.
// A top-level `filters.tags` throws — before this was a guard it degraded the
// query to an unfiltered full-recall search. See "Declared but not implemented" above.
const result = await rag.query({
  text: 'How do I validate schemas?',
  limit: 5,
  filters: {
    metadata: {
      tags: ['validation'],
    },
  },
});

// Use results
for (const chunk of result.chunks) {
  console.log(`[${chunk.headingPath}] ${chunk.content}`);
}
```

## Migration Guide

### Upgrading from v0.1.8 to v0.2.0

**⚠️ BREAKING CHANGE**: Database column names have changed to lowercase. Existing LanceDB indexes must be rebuilt.

#### What Changed

**v0.1.8 and earlier:**
- Columns stored with camelCase: `contentType`, `resourceId`
- Required backticks in SQL: `` WHERE `contentType` = 'value' ``

**v0.2.0 and later:**
- Columns stored in lowercase: `contenttype`, `resourceid`
- No quotes needed: `WHERE contenttype = 'value'`

An index built by v0.1.42 or earlier also does not mark missing metadata: it stored `''`, `-1` or `false` instead. v0.2.0 refuses it with `RAG_DATABASE_UNREADABLE` rather than read those as real values. From the CLI, run `vat rag clear`, then `vat rag index`.

The lowercase names follow SQL convention and prevent case-sensitivity issues. See [docs/metadata-schema.md](./docs/metadata-schema.md) for details.

#### Migration Steps

**Option 1: Clear and Rebuild (Recommended)**

```typescript
import { LanceDBRAGProvider } from '@vibe-agent-toolkit/rag-lancedb';

// 1. Create provider (will open existing index)
const provider = await LanceDBRAGProvider.create<z.infer<typeof MyMetadataSchema>>({
  dbPath: './rag-db',
  metadataSchema: MyMetadataSchema,  // Your custom schema
});

// 2. Clear old index
await provider.clear();

// 3. Re-index all resources with new schema
const resources = registry.getAllResources(); // the registry of "Building a RAG Database"
await provider.indexResources(resources, new RunContentCache(NO_GIT_MEMBERS));

console.log('Migration complete!');
```

**Option 2: Create New Index Path**

```typescript
// Keep old index as backup
const provider = await LanceDBRAGProvider.create<z.infer<typeof MyMetadataSchema>>({
  dbPath: './rag-db-v0.2.0',  // New path
  metadataSchema: MyMetadataSchema,
});

await provider.indexResources(resources, new RunContentCache(NO_GIT_MEMBERS));

// After verifying new index works:
// rm -rf ./rag-db  // Delete old index
```

#### API Compatibility

✅ **No code changes required** - The query API remains the same:

```typescript
// This syntax works in both v0.1.8 and v0.2.0
const result = await provider.query({
  text: 'query',
  filters: {
    metadata: { contentType: 'concepts' },  // Still use camelCase in code!
  },
});
```

The change is **internal only** - you still use camelCase in your code, but columns are stored as lowercase in the database.

### Upgrading from v0.1.7 to v0.1.8

**⚠️ BREAKING CHANGE**: Metadata storage format has changed. Existing LanceDB indexes must be rebuilt.

#### What Changed

**v0.1.7 and earlier:**
- Metadata stored as nested struct: `metadata.field`
- Filters failed on large indexes (>1000 chunks)

**v0.1.8 and later:**
- Metadata stored as top-level columns: `field`
- Filters work efficiently at any scale

#### Migration Steps

**Option 1: Clear and Rebuild (Recommended)**

```typescript
import { LanceDBRAGProvider } from '@vibe-agent-toolkit/rag-lancedb';

// 1. Create provider (will open existing index)
const provider = await LanceDBRAGProvider.create<z.infer<typeof MyMetadataSchema>>({
  dbPath: './rag-db',
  metadataSchema: MyMetadataSchema,  // Your custom schema
});

// 2. Clear old index
await provider.clear();

// 3. Re-index all resources with new schema
const resources = registry.getAllResources(); // the registry of "Building a RAG Database"
await provider.indexResources(resources, new RunContentCache(NO_GIT_MEMBERS));

console.log('Migration complete!');
```

**Option 2: Create New Index Path**

```typescript
// Keep old index as backup
const provider = await LanceDBRAGProvider.create<z.infer<typeof MyMetadataSchema>>({
  dbPath: './rag-db-v0.1.8',  // New path
  metadataSchema: MyMetadataSchema,
});

await provider.indexResources(resources, new RunContentCache(NO_GIT_MEMBERS));

// After verifying new index works:
// rm -rf ./rag-db  // Delete old index
```

#### Verification

After migration, test that filtering works:

```typescript
const result = await provider.query({
  text: 'your query',
  filters: {
    metadata: {
      domain: 'security',  // Your custom field
    },
  },
});

console.log(`Found ${result.chunks.length} results`);
// Should return filtered results (not empty!)
```

#### API Compatibility

✅ **No code changes required** - The query API remains the same:

```typescript
// This syntax works in both v0.1.7 and v0.1.8
const result = await provider.query({
  text: 'query',
  filters: {
    metadata: { domain: 'security' },  // Same API
  },
});
```

The change is **internal only** - metadata is now stored differently in LanceDB for better performance at scale.

## Architecture

- **Database**: LanceDB (Apache Arrow format)
- **Storage**: Local file-based (`.lance` directory)
- **Change Detection**: Content hashing (SHA-256)
- **Updates**: Resource-level (chunk and embed the new content, then delete the old chunks and write the new ones, so a failed embed leaves the old chunks in place)

## Dependencies

### Apache Arrow Compatibility

**Important**: This package requires `apache-arrow@18.1.0` explicitly specified as a dependency.

**Why**: The `@lancedb/lancedb@0.23.0` package requires `apache-arrow >=15.0.0 <=18.1.0`, but Bun bundles `apache-arrow@14.0.2` by default. Without an explicit dependency, schema inference fails with:

```
TypeError: Table and inner RecordBatch schemas must be equivalent
```

**Resolution**: We use `apache-arrow@18.1.0` (the latest compatible version) for:
- Latest bug fixes from Apache Arrow releases 15.x through 18.1.0
- Packaging improvements (primary focus of 18.1.0 release)
- Better TypeScript/JavaScript compatibility

This is fully compatible with Node.js - the explicit dependency only overrides Bun's bundled version.

## License

MIT
