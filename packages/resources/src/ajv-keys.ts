/**
 * The keys Ajv stores and looks schemas up under, computed over Ajv's public
 * `uriResolver` option rather than by importing Ajv's internal
 * `ajv/dist/compile/resolve.js` (which Ajv does not list as API: a minor that
 * adds an `exports` map would break every import of it). Each mirrors the Ajv
 * function of the same role; `test/ajv-keys.test.ts` checks them against Ajv's own.
 */

import type { Ajv } from 'ajv';

/** Ajv's `uriResolver` option: `parse`, `serialize` and `resolve`. */
export type UriResolver = Ajv['opts']['uriResolver'];

/** A trailing empty fragment or `#/`, which Ajv drops from every id. */
const TRAILING_SLASH_HASH = /#\/?$/;

/** An id as Ajv compares it: without a trailing `#` or `#/`; `''` for none. */
export function normalizeId(id: string | undefined): string {
  return id ? id.replace(TRAILING_SLASH_HASH, '') : '';
}

/** `ref` resolved against `base`, as Ajv resolves a `$ref` or a nested `$id`. */
export function resolveRef(resolver: UriResolver, base: string, ref: string): string {
  return resolver.resolve(base, normalizeId(ref));
}

/** The key Ajv stores a schema under for `uri`: the URI serialized without its fragment. */
export function ajvKey(resolver: UriResolver, uri: string): string {
  return resolver.serialize(resolver.parse(normalizeId(uri))).split('#', 1)[0] ?? '';
}
