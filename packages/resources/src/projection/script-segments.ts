/**
 * A `package.json` script cut into its commands and their words: what a POSIX shell would run one
 * after another (never `cmd`), for the reader of `tsconfig_invocations`. Pure, and not a shell parser.
 *
 * Read: the separators `&&`, `||`, `;`, `&`, `|`, `|&` and a newline; single and double quotes, and a
 * backslash before a quote, a blank or an operator, none of which splits; a comment; a redirection
 * (`2>&1`, `>&2`, `&>`, `<`, `>>` ...), dropped with its target; an arithmetic `$((1<<2))`, one word. A backslash before anything else is
 * kept: it separates a Windows path.
 *
 * Not read, and returned as `unread` from the start of the command that holds it: a here-document or
 * here-string, a process substitution (`<(...)`) and a quote that never closes. A command substitution, a variable
 * and a parenthesis stay in their word as written.
 */

/** One command of a script: its words, quotes and escapes removed, redirections dropped. */
export type ScriptSegment = readonly string[];

/** A script as read. */
interface SegmentedScript {
  /** Its commands that hold a word, in order */
  readonly segments: readonly ScriptSegment[];
  /** The text from the start of the first command that cannot be read; empty when all of it was */
  readonly unread: string;
}

/** What a piece of a script is; a word is made of one or more of the last four. */
type PieceKind = 'blank' | 'unreadable' | 'redirection' | 'separator' | 'single' | 'double' | 'escaped' | 'plain';

/** Each kind of piece, tried in order at a position; none matching is a quote that never closes. */
const PIECES: ReadonlyArray<readonly [PieceKind, RegExp]> = [
  ['blank', /[^\S\n]+|\\\r?\n|(?<![^\s;&|])#[^\n]*/uy],
  ['unreadable', /<<|[<>]\(/uy],
  ['redirection', /&>>?|\d*(?:<>|<&|>>|>&|>\||[<>])/uy],
  ['separator', /&&|\|\||\|&|[;&|\n]/uy],
  ['single', /'[^']*'/uy],
  ['double', /"[^]*?(?<!\\)(?:\\\\)*"/uy],
  ['escaped', /\\[\s'"\\;&|<>]/uy],
  ['plain', /\$\(\([^()]*\)\)|[^\s'"\\;&|<>$]+|[\\$]/uy],
];

/** @returns The piece at a position, or undefined when a quote opens there and never closes */
function pieceAt(script: string, at: number): { readonly kind: PieceKind; readonly text: string } | undefined {
  for (const [kind, pattern] of PIECES) {
    pattern.lastIndex = at;
    const text = pattern.exec(script)?.[0];
    if (text !== undefined) return { kind, text };
  }
  return undefined;
}

/** @returns What a piece adds to its word */
function wordText(kind: PieceKind, text: string): string {
  if (kind === 'single') return text.slice(1, -1);
  if (kind === 'double') return text.slice(1, -1).replaceAll(/\\(["\\])/gu, '$1');
  return kind === 'escaped' ? text.slice(1) : text;
}

/** The words of the command being read. */
class Words {
  readonly #done: string[] = [];
  #word: string | undefined;
  /** The word being read is a redirection's target. */
  #target = false;

  add(text: string): void {
    this.#word = (this.#word ?? '') + text;
  }

  /** End the word being read, if one is. */
  end(): void {
    if (this.#word === undefined) return;
    if (!this.#target) this.#done.push(this.#word);
    this.#target = false;
    this.#word = undefined;
  }

  /** The next word is a redirection's target, not an argument. */
  redirect(): void {
    this.end();
    this.#target = true;
  }

  /** @returns The command's words */
  close(): ScriptSegment {
    this.end();
    return this.#done;
  }
}

/**
 * @param script - The script's text
 * @returns Its commands, and the text from the first it cannot read
 */
export function segmentsOf(script: string): SegmentedScript {
  const segments: ScriptSegment[] = [];
  let words = new Words();
  let start = 0;
  const close = (): void => {
    const segment = words.close();
    if (segment.length > 0) segments.push(segment);
    words = new Words();
  };
  for (let at = 0; at < script.length;) {
    const piece = pieceAt(script, at);
    if (piece === undefined || piece.kind === 'unreadable') return { segments, unread: script.slice(start) };
    at += piece.text.length;
    if (piece.kind === 'separator') {
      close();
      start = at;
    } else if (piece.kind === 'redirection') words.redirect();
    else if (piece.kind === 'blank') words.end();
    else words.add(wordText(piece.kind, piece.text));
  }
  close();
  return { segments, unread: '' };
}
