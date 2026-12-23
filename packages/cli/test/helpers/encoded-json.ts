/**
 * One JSON document as each encoding an editor or a shell writes: what the readers of an adopter's
 * `package.json` and `plugin.json` are asked to parse alike. A file that ships as it is, such as
 * `hooks.json`, is asked for the first alone.
 */

type Encode = (text: string) => Buffer;

const utf8: Encode = (text) => Buffer.from(text, 'utf-8');
const utf16le: Encode = (text) => Buffer.from(text, 'utf16le');
const utf16be: Encode = (text) => utf16le(text).swap16();
/** `encode`, after a byte-order mark. */
const marked = (encode: Encode): Encode => (text) => encode(`\uFEFF${text}`);

/** Every encoding by name, with the bytes it gives a text. */
export const TEXT_ENCODINGS: ReadonlyArray<readonly [name: string, encode: Encode]> = [
  ['UTF-8', utf8],
  ['UTF-8 with a byte-order mark', marked(utf8)],
  ['UTF-16LE with a byte-order mark', marked(utf16le)],
  ['UTF-16BE with a byte-order mark', marked(utf16be)],
];

/** Those a file that ships as it is is refused in, each with the name a refusal gives it. */
export const ENCODINGS_REFUSED_AS_SHIPPED: ReadonlyArray<readonly [name: string, encode: Encode, named: string]> = [
  ['UTF-8 with a byte-order mark', marked(utf8), 'UTF-8 with a byte-order mark'],
  ['UTF-16LE with a byte-order mark', marked(utf16le), 'UTF-16'],
  ['UTF-16BE with a byte-order mark', marked(utf16be), 'UTF-16'],
  ['UTF-16LE with no mark', utf16le, 'UTF-16'],
];
