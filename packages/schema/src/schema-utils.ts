/**
 * JSON Schema utilities
 *
 * The one conversion of a Zod schema to JSON Schema: every artifact VAT
 * publishes and every `*JsonSchema` constant it exports is rendered here, over
 * Zod's own `z.toJSONSchema`.
 */

import { z } from 'zod';

/** The JSON Schema dialects VAT renders. */
export type JsonSchemaTargetDialect = 'draft-07' | 'draft-2020-12';

/** Options for JSON Schema generation */
export interface JsonSchemaOptions {
  /**
   * Name of the schema. When given, the schema is held under the document's
   * definitions by this name and the root is a `$ref` to it.
   */
  name?: string;

  /**
   * The dialect to render.
   *
   * @default "draft-2020-12"
   */
  target?: JsonSchemaTargetDialect;

  /**
   * How a subschema used in several places is written: out in full at each, or once
   * under the document's definitions with a `$ref` at each. `ref` keeps a document
   * whose subschemas nest inside each other from growing with every level.
   *
   * @default "inline"
   */
  repeated?: 'inline' | 'ref';

  /**
   * Include toolkit version metadata in the generated schema
   * Adds x-vat-version field to the schema root
   *
   * @default false
   */
  includeToolkitMetadata?: boolean;
}

/** The keyword each dialect holds named subschemas under. */
const DEFINITIONS_KEY = { 'draft-07': 'definitions', 'draft-2020-12': '$defs' } as const;

/** String formats Zod renders with its own pattern beside the standard `format` keyword. */
const PATTERNED_FORMATS: ReadonlySet<unknown> = new Set(['email', 'guid']);

/** What Zod hands an override: the schema, and the node it rendered, to be changed in place. */
type RenderedNode = Parameters<NonNullable<NonNullable<Parameters<typeof z.toJSONSchema>[1]>['override']>>[0];

/**
 * State in the rendered node what the schema's reader does and Zod's rendering does not:
 *
 * - A `z.date()` column is published as the ISO 8601 text a row's JSON holds.
 * - An object that drops keys it does not declare publishes none of them, so the
 *   document says so; only `z.looseObject` leaves the key space open.
 * - `z.int()`'s bounds are where a JavaScript number stops being exact, not a
 *   limit of the value the document describes.
 * - A format keyword is the whole published statement of a format.
 */
function restateNode({ zodSchema, jsonSchema }: RenderedNode): void {
  const { def } = zodSchema._zod;
  if (def.type === 'date') {
    jsonSchema.type = 'string';
    jsonSchema.format = 'date-time';
  }
  if (def.type === 'object') {
    if (def.catchall === undefined) jsonSchema.additionalProperties = false;
    if (def.catchall?._zod.def.type === 'unknown') jsonSchema.additionalProperties = true;
  }
  if (jsonSchema.type === 'integer') {
    if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
    if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
  }
  if (def.type === 'string' && 'format' in def && PATTERNED_FORMATS.has(def.format)) delete jsonSchema.pattern;
}

/**
 * Convert Zod schema to JSON Schema with vibe-agent-toolkit conventions
 *
 * Describes the document a schema READS: a field with a default is optional, and a
 * transformed value is described as it is written. A recursive schema is always a `$ref`.
 *
 * ⚠️ A `.refine()` has no JSON Schema form and is absent from the result. A published
 * artifact that has to state one adds it after rendering.
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import { toJsonSchema } from '@vibe-agent-toolkit/schema';
 *
 * const MySchema = z.object({
 *   name: z.string().describe('User name'),
 *   age: z.number().min(0),
 * });
 *
 * const jsonSchema = toJsonSchema(MySchema, { name: 'my-schema', target: 'draft-07' });
 * ```
 *
 * @param schema - Zod schema to convert
 * @param options - Conversion options
 * @returns JSON Schema object
 */
export function toJsonSchema(schema: z.ZodType, options: JsonSchemaOptions = {}): Record<string, unknown> {
  const { name, target = 'draft-2020-12', repeated = 'inline', includeToolkitMetadata = false } = options;
  const { $schema, ...rendered } = z.toJSONSchema(schema, {
    target,
    io: 'input',
    unrepresentable: 'any',
    override: restateNode,
    reused: repeated,
  });
  return {
    ...(name === undefined ? rendered : underName(rendered, name, DEFINITIONS_KEY[target])),
    $schema,
    // NOTE: Version hardcoded until it becomes meaningful for adopters
    ...(includeToolkitMetadata ? { 'x-vat-version': '0.1.1' } : {}),
  };
}

/** The document whose root refers to `rendered` by name, beside the subschemas `rendered` refers to. */
function underName(rendered: Record<string, unknown>, name: string, definitionsKey: string): Record<string, unknown> {
  const { [definitionsKey]: nested, ...body } = rendered;
  return { $ref: `#/${definitionsKey}/${name}`, [definitionsKey]: { [name]: body, ...(nested as object | undefined) } };
}

/**
 * "An instance carrying `key` must also satisfy `schema`" — the one JSON Schema spelling of a
 * cross-field rule. Not `if`/`then`: an object with a `then` key is a thenable (Sonar S7739).
 */
export function presenceImplies(key: string, schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { anyOf: [{ not: { required: [key] } }, schema] };
}
