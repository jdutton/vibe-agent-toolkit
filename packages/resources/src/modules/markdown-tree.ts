/** Parses a Markdown file for its maps, by the one processor VAT has, and finds where each line of a fenced block's text lies in the file. */

import type { Code, Nodes } from 'mdast';

import { createMarkdownProcessor } from '../markdown-processor.js';
import type { OutputLimitName, ParseLimits } from '../parse-limits.js';
import { lineStarts, positionOf } from '../projection/line-index.js';

/** A fenced block, whose text the file has only in lines, each past the marks of the lists and quotes around it. */
export interface FenceInFile {
  readonly text: string;
  /** @returns The place in the file of a place in `text` */
  readonly toFile: (offset: number) => number;
}
export interface ParsedMarkdown {
  readonly outcome: 'markdown';
  /** The `tree`, and the `info` and `text` of its `fences`, as JSON. */
  readonly packed: string;
  readonly fences: readonly FenceInFile[];
}
/** The only thing that a Markdown file is refused for: no text is broken Markdown. */
export interface TooDeep { readonly outcome: 'breach'; readonly limit: 'outputDepth'; readonly found: number }
export type ReadMarkdown = (text: string, limits: Pick<ParseLimits, OutputLimitName>) => ParsedMarkdown | TooDeep;

export const readMarkdown: ReadMarkdown = (text, { outputDepth }) => {
  const tree = createMarkdownProcessor().parse(text);
  const starts = lineStarts(text);
  const blocks: Code[] = [];
  const waiting: [node: Nodes, depth: number][] = [[tree, 0]];
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    const [node, depth] = next;
    if (depth > outputDepth) return { outcome: 'breach', limit: 'outputDepth', found: depth };
    if (node.type === 'code' && isFenced(node, text, starts)) blocks.push(node);
    if ('children' in node) for (const child of node.children.toReversed()) waiting.push([child, depth + 1]);
  }
  const packed = JSON.stringify({ tree, fences: blocks.map((node) => ({ info: infoOf(node), text: node.value })) });
  return { outcome: 'markdown', packed, fences: blocks.map((node) => fenceIn(text, starts, node)) };
};

/** The line it opens on, counted from 0. Offsets are not used: the parser drops a second byte-order mark, and does not count it. */
const openingLine = ({ position }: Code): number => (position?.start.line ?? 1) - 1;

/** An indented block is `code` too. */
function isFenced(node: Code, text: string, starts: readonly number[]): boolean {
  const line = openingLine(node);
  const dropped = line === 0 && text.startsWith('\uFEFF') ? 1 : 0;
  const mark = text.charAt((starts[line] as number) + dropped + (node.position?.start.column ?? 1) - 1);
  return mark === '`' || mark === '~';
}

function infoOf({ lang, meta }: Code): string {
  return [lang, meta].filter((words) => typeof words === 'string').join(' ');
}

/** Line `line` of `text`, without what ends it. */
const lineOf = (text: string, starts: readonly number[], line: number): string => text.slice(starts[line] as number, starts[line + 1] ?? text.length).replace(/(?:\r\n|\r|\n)$/u, '');

function fenceIn(file: string, fileStarts: readonly number[], node: Code): FenceInFile {
  const { value: text } = node;
  const opening = openingLine(node);
  const textStarts = lineStarts(text);
  /** Where each line that was asked about starts in the file, and how many spaces of it the file does not have: the rest of a tab that a list took a part of. */
  const placed = new Map<number, readonly [start: number, spaces: number]>();
  const placeOf = (line: number): readonly [start: number, spaces: number] => {
    const written = lineOf(file, fileStarts, opening + line).replaceAll('\0', '\uFFFD');
    const read = lineOf(text, textStarts, line - 1);
    let spaces = 0;
    while (!written.endsWith(read.slice(spaces))) spaces += 1;
    return [(fileStarts[opening + line] as number) + written.length - read.length + spaces, spaces];
  };
  return {
    text,
    toFile: (offset) => {
      if (text === '') return (fileStarts[opening] as number) + lineOf(file, fileStarts, opening).length;
      const { line, column } = positionOf(offset, textStarts);
      const place = placed.get(line) ?? placeOf(line);
      placed.set(line, place);
      const [start, spaces] = place;
      return column > spaces ? start + column - 1 - spaces : start - 1;
    },
  };
}
