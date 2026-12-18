/**
 * Pure schema/data traversal that captures every string value sitting at a
 * JSON Schema position whose `format` is in the URI family.
 *
 * Handles:
 *  - `properties` (recursion)
 *  - `items` (single-schema and tuple)
 *  - `oneOf` / `anyOf` / `allOf` (every branch walked) AND sibling keywords
 *    in the same node (JSON Schema AND semantics)
 *  - `$ref` (resolved by the keys Ajv registered while compiling the closure,
 *    into any of its files: JSON Pointer and `$anchor` fragments, nested `$id`s),
 *    AND its sibling keywords (Ajv 8 evaluates both). A recursive `$ref` is
 *    followed as deep as the data goes: the cycle guard keys on the data
 *    position too, and never descends into data that contains itself
 *  - `$dynamicRef`: to its `$dynamicAnchor`, the outermost resource
 *    on the dynamic scope that declares the anchor winning, as Ajv resolves it
 *  - `definitions` and `$defs` as ref targets
 *
 * Does NOT handle (intentional, see spec §"Non-Goals"):
 *  - `if`/`then`/`else`, `dependentSchemas`
 *  - `patternProperties`, schema-form `additionalProperties`
 *  - `prefixItems` (JSON Schema draft/2020-12)
 *
 * Captures are deduplicated by `(pointer, value)` before return so that
 * multiple matching composite branches don't produce duplicate issues.
 *
 * No I/O: the closure was loaded already. No side effects.
 */

import type { ClosureRefs, SchemaClosure } from './schema-loader.js';
import { encodeJsonPointerSegment, formatJsonPointerAsDotted } from './utils.js';

const URI_FAMILY_FORMATS = new Set<UriFamilyFormat>([
  'uri-reference',
  'uri',
  'iri-reference',
  'iri',
]);

export type UriFamilyFormat = 'uri' | 'uri-reference' | 'iri' | 'iri-reference';

export interface FrontmatterUriCapture {
  /** Raw string value from frontmatter */
  value: string;
  /** RFC 6901 JSON Pointer to the value within the frontmatter document */
  pointer: string;
  /** Developer-friendly dotted form (e.g., adr-citations[0].adr) */
  dottedPath: string;
  /** The URI-family format keyword present on the schema node */
  format: UriFamilyFormat;
}

interface SchemaNode {
  type?: string | string[];
  format?: string;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode | SchemaNode[];
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  allOf?: SchemaNode[];
  $ref?: string;
  $dynamicRef?: string;
  // $defs / definitions / etc. are arbitrary root-level keys reached via $ref.
  [key: string]: unknown;
}

/**
 * What one walk carries: how refs resolve through the closure, the refs on the
 * stack (each with the data position it was taken at), the data objects being
 * descended through, the schema resources entered (the dynamic scope a
 * `$dynamicRef` searches), and what it captured.
 */
interface WalkContext {
  readonly refs: ClosureRefs;
  readonly visitedRefs: Set<string>;
  readonly dataAncestors: Set<object>;
  readonly scope: string[];
  readonly captures: FrontmatterUriCapture[];
}

/**
 * Walk a frontmatter document against a schema closure and return every value
 * whose schema position has a URI-family `format` keyword. A `$ref` is followed
 * into any file of the closure, as Ajv resolves it.
 */
export function walkFrontmatterUriReferences(
  data: unknown,
  closure: SchemaClosure,
): FrontmatterUriCapture[] {
  if (data === undefined || data === null) return [];
  const { refs } = closure;
  const context: WalkContext = { refs, visitedRefs: new Set<string>(), dataAncestors: new Set<object>(), scope: [], captures: [] };
  if (typeof data === 'object') context.dataAncestors.add(data);
  walk(data, refs.rootNode as SchemaNode, refs.rootBase, [], context);
  return dedupe(context.captures);
}

/** Walk `child`, a subschema of the node where `base` is in effect. */
function walkChild(data: unknown, child: unknown, base: string, pointerSegments: string[], context: WalkContext): void {
  walk(data, child as SchemaNode, context.refs.enter(base, child), pointerSegments, context);
}

/** Walk `childData`, one level down the data, against `child`; never into data that contains itself. */
function descend(childData: unknown, child: unknown, base: string, pointerSegments: string[], context: WalkContext): void {
  if (typeof childData !== 'object' || childData === null) {
    walkChild(childData, child, base, pointerSegments, context);
    return;
  }
  if (context.dataAncestors.has(childData)) return;
  context.dataAncestors.add(childData);
  walkChild(childData, child, base, pointerSegments, context);
  context.dataAncestors.delete(childData);
}

function walkComposites(
  data: unknown,
  node: SchemaNode,
  base: string,
  pointerSegments: string[],
  context: WalkContext,
): void {
  for (const branchList of [node.oneOf, node.anyOf, node.allOf]) {
    if (Array.isArray(branchList)) {
      for (const branch of branchList) {
        walkChild(data, branch, base, pointerSegments, context);
      }
    }
  }
}

function walkProperties(
  data: unknown,
  node: SchemaNode,
  base: string,
  pointerSegments: string[],
  context: WalkContext,
): void {
  if (!node.properties || data === null || typeof data !== 'object' || Array.isArray(data)) return;
  const dataObj = data as Record<string, unknown>;
  for (const [key, propSchema] of Object.entries(node.properties)) {
    if (key in dataObj) {
      descend(dataObj[key], propSchema, base, [...pointerSegments, encodeJsonPointerSegment(key)], context);
    }
  }
}

function walkItems(
  data: unknown,
  node: SchemaNode,
  base: string,
  pointerSegments: string[],
  context: WalkContext,
): void {
  if (!node.items || !Array.isArray(data)) return;
  if (Array.isArray(node.items)) {
    const tupleSchemas = node.items;
    for (const [i, itemValue] of data.entries()) {
      if (i >= tupleSchemas.length) break;
      descend(itemValue, tupleSchemas[i], base, [...pointerSegments, String(i)], context);
    }
  } else {
    for (const [i, itemValue] of data.entries()) {
      descend(itemValue, node.items, base, [...pointerSegments, String(i)], context);
    }
  }
}

/** The `$dynamicAnchor` a schema node declares, if any. */
function dynamicAnchorOf(node: unknown): string | undefined {
  const anchor = typeof node === 'object' && node !== null ? (node as { $dynamicAnchor?: unknown }).$dynamicAnchor : undefined;
  return typeof anchor === 'string' ? anchor : undefined;
}

/**
 * The node a `$dynamicRef` names, as JSON Schema (and Ajv) resolves it:
 * statically first; when that lands on a `$dynamicAnchor` of the same name, the
 * outermost resource on the dynamic scope declaring that anchor wins.
 */
function resolveDynamic(ref: string, base: string, context: WalkContext): ReturnType<ClosureRefs['resolve']> {
  const resolved = context.refs.resolve(base, ref);
  const name = ref.startsWith('#') ? ref.slice(1) : undefined;
  if (resolved === undefined || name === undefined || dynamicAnchorOf(resolved.node) !== name) return resolved;
  for (const resource of context.scope) {
    const outer = context.refs.resolve(resource, ref);
    if (outer !== undefined && dynamicAnchorOf(outer.node) === name) return outer;
  }
  return resolved;
}

/**
 * Walk the node `ref` (written where `base` is in effect) resolves to, unless
 * the same ref is already on the stack at the same data position: a recursive
 * schema is followed as deep as the data goes, and no deeper.
 */
function walkRef(data: unknown, ref: string, base: string, pointerSegments: string[], context: WalkContext, dynamic: boolean): void {
  const stackKey = `${base} ${ref} ${pointerSegments.join('/')}`;
  if (context.visitedRefs.has(stackKey)) return;
  const resolved = dynamic ? resolveDynamic(ref, base, context) : context.refs.resolve(base, ref);
  if (!resolved) return;
  context.visitedRefs.add(stackKey);
  walk(data, resolved.node as SchemaNode, resolved.base, pointerSegments, context);
  context.visitedRefs.delete(stackKey);
}

/** Walk `node`, a schema at which `base` is in effect. */
function walk(
  data: unknown,
  node: SchemaNode,
  base: string,
  pointerSegments: string[],
  context: WalkContext,
): void {
  if (!node || typeof node !== 'object') return;

  // Entering a new schema resource puts it on the dynamic scope.
  const resource = context.refs.resourceOf(base);
  const entered = context.scope.at(-1) !== resource;
  if (entered) context.scope.push(resource);
  walkNode(data, node, base, pointerSegments, context);
  if (entered) context.scope.pop();
}

/** Walk every keyword of `node`, a schema at which `base` is in effect. */
function walkNode(
  data: unknown,
  node: SchemaNode,
  base: string,
  pointerSegments: string[],
  context: WalkContext,
): void {
  // Resolve $ref (and $dynamicRef) through the closure, then fall through to
  // its siblings: Ajv 8 evaluates both (the "extend a shared base" shape).
  // Cycle protection: skip a ref already on the recursion stack at this data position.
  if (typeof node.$ref === 'string') walkRef(data, node.$ref, base, pointerSegments, context, false);
  if (typeof node.$dynamicRef === 'string') walkRef(data, node.$dynamicRef, base, pointerSegments, context, true);

  // Composite schemas: walk every branch. CRITICAL: do NOT short-circuit;
  // sibling `properties`/`items` are AND-combined with the composite.
  walkComposites(data, node, base, pointerSegments, context);

  // URI-family format leaf
  if (
    typeof node.format === 'string' &&
    URI_FAMILY_FORMATS.has(node.format as UriFamilyFormat) &&
    typeof data === 'string'
  ) {
    const pointer = pointerSegments.length === 0 ? '' : '/' + pointerSegments.join('/');
    context.captures.push({
      value: data,
      pointer,
      dottedPath: formatJsonPointerAsDotted(pointer),
      format: node.format as UriFamilyFormat,
    });
    // Fall through — schemas with both `format` and sibling object/array
    // structure are unusual but possible; let recursion proceed.
  }

  // Object recursion
  walkProperties(data, node, base, pointerSegments, context);

  // Array recursion
  walkItems(data, node, base, pointerSegments, context);

  // Intentionally NOT handled: if/then/else, dependentSchemas, patternProperties,
  // schema-form additionalProperties, prefixItems (draft/2020-12). See the module doc's "Does NOT handle".
}

/**
 * Remove duplicate captures by (pointer, value). Multiple matching branches
 * of `oneOf`/`anyOf`/`allOf` can produce duplicates; users should see one
 * issue per field, not one per branch.
 */
function dedupe(captures: FrontmatterUriCapture[]): FrontmatterUriCapture[] {
  const seen = new Set<string>();
  const out: FrontmatterUriCapture[] = [];
  for (const c of captures) {
    const key = c.pointer + ' ' + c.value;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}
