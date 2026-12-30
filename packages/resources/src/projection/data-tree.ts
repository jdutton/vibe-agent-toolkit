/**
 * The tree of a data file as it crosses into a map's context, where only text may go: numbers for the shape and the
 * places, and the texts apart. `modules/inside-context.ts` builds the nodes from it, as `DataNode` declares them.
 *
 * Every node is its {@link NODE_CODES} code, its start and end, its tag's number in `texts` (-1 for none), and one more:
 *
 * - an object, how many entries follow, each the number of its key's text ({@link KEY_IS_TEXT} when the key is a text and
 *   says it), then the key's node and the value's;
 * - an array, how many items follow;
 * - a string, the number of its text;
 * - a number, the number of its lexeme's text, then its value, or null and the number of the text that says it, for JSON
 *   spells no infinity and no NaN;
 * - a boolean, 1 or 0; a null, 0;
 * - an alias, which node it names, counted from 0 in this order. It is always an earlier one, and whole.
 */

import type { DataNode } from '@vibe-agent-toolkit/schema/module-types';
import type { Node as JsonNode } from 'jsonc-parser';

import { type LoneSurrogate, plainNumber } from './data-row-rules.js';

export interface PackedTree {
  readonly documents: number;
  readonly numbers: readonly (number | null)[];
  readonly texts: readonly string[];
}

/** What each type of node is written as. */
const NODE_CODES: Readonly<Record<DataNode['type'], number>> = { object: 0, array: 1, string: 2, number: 3, boolean: 4, null: 5, alias: 6 };

/** Each type's name, at its code. */
export const NODE_TYPES = Object.keys(NODE_CODES) as readonly DataNode['type'][];

const NO_TEXT = -1;
/** In place of the text of a key that is a text: the key's own node says it. */
const KEY_IS_TEXT = NO_TEXT;

interface Span {
  readonly start: number;
  readonly end: number;
  readonly tag: string | null;
}

/** Writes a {@link PackedTree}, a node before what it holds. */
export class TreePacker {
  readonly #numbers: (number | null)[] = [];
  readonly #texts: string[] = [];
  #nodes = 0;
  #documents = 0;

  document(): void {
    this.#documents += 1;
  }

  /** @returns Which node it is, and how to say where it ends once what it holds is written */
  container(type: 'object' | 'array', span: Span, count: number): { readonly ordinal: number; readonly endAt: (end: number) => void } {
    const at = this.#numbers.length;
    return { ordinal: this.#node(type, span, count), endAt: (end) => { this.#numbers[at + 2] = end; } };
  }

  /** @param text - What it is keyed by, or null for a key that is a text */
  key(text: string | null): void {
    this.#numbers.push(text === null ? KEY_IS_TEXT : this.#text(text));
  }

  alias(span: Span, target: number): void {
    this.#node('alias', span, target);
  }

  /** @returns Which node it is */
  scalar(value: string | number | boolean | null, lexeme: string | null, span: Span): number {
    if (typeof value === 'string') return this.#node('string', span, this.#text(value));
    if (typeof value === 'boolean') return this.#node('boolean', span, Number(value));
    if (value === null) return this.#node('null', span, 0);
    const ordinal = this.#node('number', span, this.#text(lexeme ?? String(value)));
    if (Number.isFinite(value)) this.#numbers.push(value);
    else this.#numbers.push(null, this.#text(String(value)));
    return ordinal;
  }

  /** The whole of it, as text. */
  packed(): string {
    return JSON.stringify({ documents: this.#documents, numbers: this.#numbers, texts: this.#texts } satisfies PackedTree);
  }

  #node(type: DataNode['type'], { start, end, tag }: Span, more: number): number {
    this.#numbers.push(NODE_CODES[type], start, end, tag === null ? NO_TEXT : this.#text(tag), more);
    this.#nodes += 1;
    return this.#nodes - 1;
  }

  #text(text: string): number {
    return this.#texts.push(text) - 1;
  }
}

/**
 * Writes one JSON text's tree, which nests no deeper than its reader allows.
 *
 * @param text - The document
 * @param base - Where it starts in its file
 * @returns The first key or string that holds a lone surrogate, its offset in `text`: the file is then refused
 */
export function packJson(root: JsonNode, text: string, base: number, packer: TreePacker): LoneSurrogate | undefined {
  let lone: LoneSurrogate | undefined;
  const pack = (node: JsonNode, inKey: boolean): void => {
    const { type, offset, length, children = [] } = node;
    const span = { start: base + offset, end: base + offset + length, tag: null };
    if (type === 'array') {
      packer.container(type, span, children.length);
      for (const child of children) pack(child, false);
    } else if (type === 'object') {
      packer.container(type, span, children.length);
      for (const { children: [key, value] = [] } of children) {
        packer.key(null);
        pack(key as JsonNode, true);
        pack(value as JsonNode, false);
      }
    } else if (type === 'number') {
      const lexeme = text.slice(offset, offset + length);
      packer.scalar(plainNumber(Number(lexeme)), lexeme, span);
    } else {
      const value = node.value as string | boolean | null;
      if (typeof value === 'string' && !value.isWellFormed()) lone ??= { inKey, offset };
      packer.scalar(value, null, span);
    }
  };
  packer.document();
  pack(root, false);
  return lone;
}
