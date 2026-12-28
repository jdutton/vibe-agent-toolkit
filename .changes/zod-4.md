### Breaking

- **VAT now needs Zod 4 (`^4.6.6`).** If you pass your own Zod schema to VAT (RAG metadata) or
  extend, parse with or infer from a schema VAT exports, move to `zod` 4 first; a Zod 3 metadata
  schema is refused. The CLI needs nothing: configs, frontmatter, commands, finding codes and exit
  codes are unchanged. Where VAT quotes Zod, the wording is Zod 4's: `Required` is now
  `Invalid input: expected string, received undefined`.
- **Library: `ZodTypeNames` and `getZodTypeName()` give Zod 4's names** (`'string'`, not
  `'ZodString'`). `EFFECTS`, `BRANDED`, `PIPELINE`, `DISCRIMINATED_UNION` and `NATIVENUM` are gone:
  a refinement or a brand reads as the schema it is on, a transform as `PIPE`, a native enum as `ENUM`.
- **Library: `toJsonSchema()` takes `name`, `target`, `repeated` and `includeToolkitMetadata` only,**
  not the options of `zod-to-json-schema`, which VAT no longer uses.
- **Library: `ZodScalar` is gone from `@vibe-agent-toolkit/resources`,** and exported schemas with a
  refinement have no `.innerType()`: use the schema itself.
- **Published JSON Schemas say the same in Zod 4's form:** a choice by one field is `oneOf`, not
  `anyOf`, and shared parts of the CLI's schemas are named under `definitions`. They accept and
  refuse the same documents; re-run any code generator you feed them to.

### Security

- **`zod` 3.25.76 is gone from VAT's dependencies:** GHSA-mrhx-c7xc-m3w5, memory exhaustion on a
  very large invalid array, is fixed only in 4.6.6. Reinstall to pick it up.
