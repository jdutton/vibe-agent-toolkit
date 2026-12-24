/**
 * What an API key looks like, and an answer without it. A server, or something in front of it, can
 * send the key it was given back, and an answer is quoted in errors and printed.
 */

/** The characters an API key is made of: those of a bearer token (RFC 6750, section 2.1). */
const KEY_CHARACTERS = /^[\w.~+/=-]+$/u;

/**
 * Whether `text` can be an API key. Node refuses a header it cannot send with an error like a lost
 * connection's, so a caller that would ask again after one refuses such a key first.
 *
 * @param text - The key as it would be sent; an error about it must not quote it
 * @returns False for an empty one too
 */
export function isKeyText(text: string): boolean {
  return KEY_CHARACTERS.test(text);
}

/** An ASCII character or a slash as JSON may escape it, also inside a string of JSON, where each backslash is doubled. */
const JSON_ESCAPE = /\\{1,8}(?:u00([2-7][\dA-Fa-f])|\/)/gu;

/**
 * `text` without `key`. JSON can spell a character of the key as an escape, so it is looked for with
 * those undone. Never by parsing: writing deeply nested JSON anew overflows the stack.
 *
 * @param text - What a server sent
 * @param key - The key it was sent, without the spaces around it; `undefined` when it was sent none
 * @returns Text without the key as it was sent, or with those escapes undone and `(the API key)` in the key's place
 */
export function withoutKey(text: string, key: string | undefined): string {
  if (key === undefined) return text;
  const plain = text.replaceAll(JSON_ESCAPE, (escape, hex?: string) => {
    const character = hex === undefined ? '/' : String.fromCodePoint(Number.parseInt(hex, 16));
    return isKeyText(character) ? character : escape;
  });
  return plain.includes(key) ? plain.replaceAll(key, '(the API key)') : text;
}
