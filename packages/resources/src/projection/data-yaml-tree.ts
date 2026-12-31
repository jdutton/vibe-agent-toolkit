/**
 * Writes a YAML stream's tree for a map, from the documents `data-yaml.ts` composes for `data` too. What refuses a stream
 * there refuses it here, but for the caps on rows: a tree has none.
 *
 * It runs in the parse worker only: `data-extractor.ts` is its one importer.
 */

import { isAlias, isMap, isScalar, isSeq, type Pair, type Scalar } from '@vibe-agent-toolkit/utils/yaml';

import type { OutputLimitName, ParseLimits } from '../parse-limits.js';

import type { UnreadData } from './data-extractor.js';
import type { TreePacker } from './data-tree.js';
import { type ComposedYaml, keyContext, type KeyContext, memberKey, offsetOf, readScalar, type Slot, typed, type ValueNode } from './data-yaml.js';

/** What a slot came to: how many containers deep it goes, and just past its last character. */
interface Packed {
  readonly depth: number;
  readonly end: number;
}

/**
 * Writes every document of a stream.
 *
 * @returns Why the stream is refused, or nothing: what `packer` then holds is of no use
 */
export function packYaml(text: string, { documents, lines }: ComposedYaml, { outputDepth }: Pick<ParseLimits, OutputLimitName>, packer: TreePacker): UnreadData | undefined {
  for (const { contents, schema } of documents) {
    const root = contents as Slot;
    const keys = keyContext(text, lines, root, schema);
    if ('outcome' in keys) return keys;
    const refused = unreadableValue(root, keys, lines);
    if (refused !== undefined) return refused;
    packer.document();
    const { depth } = new DocumentPacker(packer, keys).pack(root, 0);
    if (depth > outputDepth) return { outcome: 'breach', limit: 'outputDepth', found: outputDepth + 1 };
  }
  return undefined;
}

/**
 * The first key or value `data` would refuse, in the order it reads them: what an alias names counts where it stands, and
 * what only a key holds does not. Each node is entered once, by an explicit stack.
 */
function unreadableValue(root: Slot, keys: KeyContext, lines: readonly number[]): UnreadData | undefined {
  const entered = new Set<ValueNode>();
  const stack: { readonly slot: Slot; readonly key: string | null; readonly offset: number }[] = [{ slot: root, key: null, offset: root === null ? 0 : offsetOf(root) }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const node = keys.resolve(next.slot);
    const read = readScalar(next, node, lines);
    if ('outcome' in read) return read;
    if (node === null || isScalar(node) || entered.has(node)) continue;
    entered.add(node);
    const below = isMap(node)
      ? (node.items as Pair[]).map((pair) => ({ slot: pair.value as Slot, ...memberKey(pair, keys) }))
      : (node.items as Slot[]).map((slot) => ({ slot, key: null, offset: slot === null ? 0 : offsetOf(slot) }));
    for (const each of below.reverse()) stack.push(each);
  }
  return undefined;
}

/** Writes one document. It calls itself no deeper than the document is written, which its reader holds to `outputDepth`. */
class DocumentPacker {
  readonly #packer: TreePacker;
  readonly #keys: KeyContext;
  readonly #ordinals = new Map<ValueNode, number>();
  /** How deep each node goes, once it is whole. */
  readonly #depths = new Map<ValueNode, number>();

  constructor(packer: TreePacker, keys: KeyContext) {
    this.#packer = packer;
    this.#keys = keys;
  }

  /** @param absent - Where a value that is not written would stand */
  pack(slot: Slot, absent: number): Packed {
    if (slot === null) {
      this.#packer.scalar(null, null, { start: absent, end: absent, tag: null });
      return { depth: 0, end: absent };
    }
    const [start, written] = slot.range ?? [absent, absent];
    if (isAlias(slot)) {
      const target = this.#keys.resolve(slot) as ValueNode;
      this.#packer.alias({ start, end: written, tag: null }, this.#ordinals.get(target) as number);
      // One that is not whole yet holds this very alias, so it has no end.
      return { depth: this.#depths.get(target) ?? Number.POSITIVE_INFINITY, end: written };
    }
    const packed = isScalar(slot) ? this.#scalar(slot, start, written) : this.#container(slot, start, written);
    this.#depths.set(slot, packed.depth);
    return packed;
  }

  #scalar(node: Scalar, start: number, written: number): Packed {
    // Not `readScalar`, which refuses half a surrogate pair: in a key that is a list, `data` lets one by.
    const read = typed(node);
    if (read === undefined) throw new Error('A scalar of no type was let by.');
    const { value, lexeme } = read;
    const end = node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED' ? blockEnd(this.#keys.text, start, written) : written;
    this.#ordinals.set(node, this.#packer.scalar(value, lexeme, { start, end, tag: node.tag ?? null }));
    return { depth: 0, end };
  }

  #container(node: Exclude<ValueNode, Scalar>, start: number, written: number): Packed {
    const { ordinal, endAt } = this.#packer.container(isMap(node) ? 'object' : 'array', { start, end: written, tag: node.tag ?? null }, node.items.length);
    this.#ordinals.set(node, ordinal);
    let deepest = 0;
    let end = start;
    const within = ({ depth, end: last }: Packed): void => {
      deepest = Math.max(deepest, depth);
      end = last;
    };
    if (isSeq(node)) for (const item of node.items as Slot[]) within(this.pack(item, end));
    else {
      for (const pair of node.items as Pair[]) {
        const { key, nonString } = memberKey(pair, this.#keys);
        this.#packer.key(nonString ? key : null);
        within(this.pack(pair.key as Slot, end));
        within(this.pack(pair.value as Slot, end));
      }
    }
    // The parser counts what follows a block's last value as the block's.
    if (node.flow === true || node.items.length === 0) end = written;
    endAt(end);
    return { depth: deepest + 1, end };
  }
}

/** Just past the last line of a text in a block, or past its header when no line of it holds anything. */
function blockEnd(text: string, start: number, written: number): number {
  const last = start + text.slice(start, written).trimEnd().length;
  const line = text.slice(last, written).search(/[\r\n]/);
  return line === -1 ? written : last + line;
}
