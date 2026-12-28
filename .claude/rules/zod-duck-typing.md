---
paths:
  - "packages/rag-lancedb/src/filter-builder.ts"
  - "packages/rag-lancedb/src/schema.ts"
  - "packages/rag-lancedb/src/metadata-type.ts"
  - "packages/utils/src/zod-introspection.ts"
---

# Introspect Zod schemas by duck typing, never `instanceof`

VAT needs Zod 4. An adopter's own schema can still come from another installed copy of it, and an
`instanceof` check against VAT's copy is then false:

```typescript
// WRONG: false for a schema another copy of Zod built
import { z } from 'zod';
if (zodType instanceof z.ZodString) { /* ... */ }
```

Read the schema's own type name through the shared helpers:

```typescript
import { getZodTypeName, ZodTypeNames } from '@vibe-agent-toolkit/utils';

const typeName = getZodTypeName(zodType);
if (typeName === ZodTypeNames.STRING) { /* ... */ }
```

Apply this whenever introspecting a user-provided Zod schema, detecting types at runtime for
serialization, or building filters/validation logic that inspects schema structure. Not needed
for a plain `.parse()`/`.safeParse()` call.

Available from `@vibe-agent-toolkit/utils`: `getZodTypeName(zodType)`, `isZodType(zodType,
ZodTypeNames.STRING)`, `unwrapZodType(zodType)`, `ZodTypeNames`.

Full docs: [docs/zod-compatibility.md](../../docs/zod-compatibility.md).
