/**
 * Zod type introspection utilities
 *
 * Reads a schema's type by duck typing instead of `instanceof`, which fails when the
 * schema was built by another installed copy of Zod 4 than the one VAT resolves.
 *
 * @module zod-introspection
 */

/**
 * Zod 4's own names for its types: what a schema's `def.type` holds.
 *
 * A refinement is not a type: it lives in the schema's own `checks`. `.transform()` and
 * `z.preprocess()` build a `PIPE`, a native enum is an `ENUM`, a discriminated union is a
 * `UNION`, and a brand leaves no trace at runtime.
 */
export const ZodTypeNames = {
  STRING: 'string',
  NUMBER: 'number',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
  OBJECT: 'object',
  ENUM: 'enum',
  OPTIONAL: 'optional',
  NULLABLE: 'nullable',
  DATE: 'date',
  LITERAL: 'literal',
  UNION: 'union',
  INTERSECTION: 'intersection',
  TUPLE: 'tuple',
  RECORD: 'record',
  MAP: 'map',
  SET: 'set',
  FUNCTION: 'function',
  LAZY: 'lazy',
  PROMISE: 'promise',
  PIPE: 'pipe',
  TRANSFORM: 'transform',
  READONLY: 'readonly',
  SYMBOL: 'symbol',
  UNDEFINED: 'undefined',
  NULL: 'null',
  ANY: 'any',
  UNKNOWN: 'unknown',
  NEVER: 'never',
  VOID: 'void',
  BIGINT: 'bigint',
  DEFAULT: 'default',
  CATCH: 'catch',
  NAN: 'nan',
  CUSTOM: 'custom',
} as const;

/**
 * Type representing valid Zod type names
 */
export type ZodTypeName = (typeof ZodTypeNames)[keyof typeof ZodTypeNames];

/** The part of a Zod 4 schema read here: its definition. */
interface SchemaWithDefinition {
  readonly _zod?: { readonly def?: { readonly type?: unknown; readonly innerType?: unknown } };
}

/** A schema's definition, or `undefined` for anything that is not a Zod 4 schema. */
function definitionOf(zodType: unknown): { readonly type?: unknown; readonly innerType?: unknown } | undefined {
  return (zodType as SchemaWithDefinition | null | undefined)?._zod?.def;
}

/**
 * Get a schema's Zod type name
 *
 * @param zodType - Zod type to introspect
 * @returns Zod's own type name (e.g., 'string'), or undefined for anything that is not a Zod 4
 *   schema — a Zod 3 schema included
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import { getZodTypeName, ZodTypeNames } from '@vibe-agent-toolkit/utils';
 *
 * getZodTypeName(z.string()) === ZodTypeNames.STRING; // true
 * ```
 */
export function getZodTypeName(zodType: unknown): string | undefined {
  const type = definitionOf(zodType)?.type;
  return typeof type === 'string' ? type : undefined;
}

/**
 * Check if Zod type matches expected type name
 *
 * @param zodType - Zod type to check
 * @param typeName - Expected type name constant from ZodTypeNames
 * @returns True if type matches, false otherwise
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import { isZodType, ZodTypeNames } from '@vibe-agent-toolkit/utils';
 *
 * isZodType(z.array(z.string()), ZodTypeNames.ARRAY); // true
 * ```
 */
export function isZodType(zodType: unknown, typeName: ZodTypeName): boolean {
  return getZodTypeName(zodType) === typeName;
}

/**
 * Unwrap optional/nullable Zod types to get inner type
 *
 * Recursively unwraps optional and nullable types to reach
 * the underlying type. Returns original type if not wrapped.
 *
 * @param zodType - Zod type to unwrap
 * @returns Unwrapped Zod type
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import { unwrapZodType, getZodTypeName } from '@vibe-agent-toolkit/utils';
 *
 * getZodTypeName(unwrapZodType(z.string().optional())); // 'string'
 * ```
 */
export function unwrapZodType(zodType: unknown): unknown {
  if (!isZodOptional(zodType) && !isZodNullable(zodType)) return zodType;
  return unwrapZodType(definitionOf(zodType)?.innerType);
}

/**
 * Check if Zod type is optional (ZodOptional)
 *
 * @param zodType - Zod type to check
 * @returns True if type is optional
 */
export function isZodOptional(zodType: unknown): boolean {
  return isZodType(zodType, ZodTypeNames.OPTIONAL);
}

/**
 * Check if Zod type is nullable (ZodNullable)
 *
 * @param zodType - Zod type to check
 * @returns True if type is nullable
 */
export function isZodNullable(zodType: unknown): boolean {
  return isZodType(zodType, ZodTypeNames.NULLABLE);
}
