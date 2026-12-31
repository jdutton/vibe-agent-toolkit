import { createHash } from 'node:crypto';

import { type ContentKey, type FileDecision, formatContentKey, keyContent, type KeyedContent, type ParserKind } from '../content-key.js';

/**
 * A well-formed `sha256` content key for a test fixture: the one way a suite writes a key it did
 * not compute from bytes, so no fixture spells the key format by hand.
 *
 * @param kind - The parser kind the key names
 * @param seed - Any string; equal seeds give equal keys, distinct seeds distinct keys
 * @returns `<kind>.sha256.<SHA-256 of the seed>`
 */
export function testContentKey(kind: ParserKind, seed: string): ContentKey {
  return formatContentKey({ parserKind: kind, keyKind: 'sha256', hex: createHash('sha256').update(seed, 'utf-8').digest('hex') });
}

/** A decision a suite states for itself, as `decided` in the router makes every other one. */
export function testDecision<K extends ParserKind>(path: string, parserKind: K, filedAs: ParserKind = parserKind): FileDecision<K> {
  return { path, parserKind, filedAs } as FileDecision<K>;
}

/** Text a suite made up, keyed as a file of `parserKind`. */
export function testKeyed<K extends ParserKind>(text: string, parserKind: K): KeyedContent<K> {
  return keyContent(text, testDecision('in-memory', parserKind));
}
