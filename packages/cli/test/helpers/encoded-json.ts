/**
 * One JSON document as each encoding an editor or a shell writes: what the readers of an adopter's
 * `package.json`, `plugin.json`, `hooks.json` and `.mcp.json` are asked to parse alike.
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
