# Zod in VAT

VAT needs Zod 4, from 4.6.6. Each package that uses it declares `"zod": "^4.6.6"`, the first release
with the fix for GHSA-mrhx-c7xc-m3w5. A Zod 3 schema passed to VAT is refused: the RAG provider
says a metadata field "is not a Zod 4 schema", and `getZodTypeName()` returns `undefined` for one.
`zod/v4` imported from a Zod 3.25 install is an unpatched Zod 4 and is not supported.

## Reading a schema's type

VAT reads the types inside a schema an adopter passes, to choose a column type or build a filter.
Never do that with `instanceof`: an adopter's schema can come from another installed copy of Zod,
whose classes are not VAT's. `@vibe-agent-toolkit/utils` (and its light entry
`@vibe-agent-toolkit/utils/zod`) reads the schema's own definition instead, and does not import Zod:

```typescript
import { getZodTypeName, isZodType, unwrapZodType, ZodTypeNames } from '@vibe-agent-toolkit/utils';
import { z } from 'zod';

const schema = z.string().optional();

getZodTypeName(schema);                                  // 'optional'
isZodType(unwrapZodType(schema), ZodTypeNames.STRING);   // true
```

`ZodTypeNames` holds Zod 4's own names, the values of a schema's `def.type`. Some things that were
types in Zod 3 are not in Zod 4:

| Written as | Reads as |
|---|---|
| `.refine()`, `.superRefine()`, `.brand()` | the schema they were called on |
| `.transform()`, `z.preprocess()` | `PIPE` |
| `z.enum(SomeEnum)` for a native enum | `ENUM` |
| `z.discriminatedUnion()` | `UNION` |

A plain `.parse()` or `.safeParse()` needs none of this.

## Writing a schema

- Say what happens to an unknown key: `z.strictObject()` for what VAT writes and reads back,
  `z.looseObject()` for a document another party owns. The rule is
  [schema-strictness.md](../.claude/rules/schema-strictness.md).
- Zod 4 is narrower than VAT's contract in a few places: `z.int()` refuses whole numbers past 2^53,
  `z.number()` refuses `Infinity`, a string's length limit counts code points, and
  `z.iso.datetime()` refuses a time without seconds. For a value an adopter writes, use the
  schemas in `packages/schema/src/adopter-values.ts`, which say what each accepts.
- A record an adopter writes is `keyedRecord()` from the same file, never `z.record()`. Zod 4's own says
  only "Invalid key in record" for a refused key, says nothing of what is wrong under it, and drops a
  `__proto__` key in silence.
- JSON Schema comes from `toJsonSchema` in `@vibe-agent-toolkit/schema`, never from
  `z.toJSONSchema()` directly: it holds the options every published schema shares.
