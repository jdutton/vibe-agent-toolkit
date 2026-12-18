/**
 * Permissive mode's schema transform: a clone in which an object schema admits
 * properties it does not name, for schema layering (one collection's schema
 * checks the fields it knows and leaves the rest to another).
 *
 * Every object schema (`type: 'object'`, or one with `properties`) at the root
 * and beneath `properties`, `allOf`, `anyOf`, `oneOf` and `items` gets
 * `additionalProperties: true`, as permissive mode always has. A schema-valued
 * `additionalProperties` or `unevaluatedProperties` is a constraint, not a
 * closure: it is kept, and walked like any other subschema. Nothing else is
 * walked: `$defs`, `not`, `if`/`then`/`else` and the other keywords are left as
 * written.
 */

import { appendAll } from '@vibe-agent-toolkit/utils';

type SchemaObject = Record<string, unknown>;

/** Keywords whose subschemas (one, or an array of them) permissive mode walks. */
const WALKED: readonly string[] = ['allOf', 'anyOf', 'oneOf', 'items', 'additionalProperties', 'unevaluatedProperties'];

function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Open the object schema `node` and every one beneath it that permissive mode walks, in place. */
function openInPlace(node: SchemaObject): void {
  if ((node['type'] === 'object' || 'properties' in node) && !isSchemaObject(node['additionalProperties'])) {
    node['additionalProperties'] = true;
  }
  const properties = node['properties'];
  const children: unknown[] = isSchemaObject(properties) ? Object.values(properties) : [];
  for (const key of WALKED) {
    const value = node[key];
    if (Array.isArray(value)) appendAll(children, value as unknown[]);
    else children.push(value);
  }
  for (const child of children) {
    if (isSchemaObject(child)) openInPlace(child);
  }
}

/** A clone of `schema` opened for permissive mode. The input is never mutated. */
export function makeSchemaPermissive(schema: object): object {
  const cloned = structuredClone(schema) as SchemaObject;
  openInPlace(cloned);
  return cloned;
}
