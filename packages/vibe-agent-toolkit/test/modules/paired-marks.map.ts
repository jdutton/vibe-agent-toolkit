import { defineMap } from 'vibe-agent-toolkit/authoring';

/** Every generated block that is opened and never closed, or closed and never opened. Blocks nest. */
export default defineMap({
  input: { kinds: ['raw'] },
  tables: { unpaired: { line: { type: 'integer' }, column: { type: 'integer' } } },
  map({ binary, text, positionAt }) {
    const open: number[] = [];
    const unpaired: number[] = [];
    for (const { 0: mark, index } of binary ? [] : text.matchAll(/(?:BEGIN|END) GENERATED/g)) {
      if (mark.startsWith('BEGIN')) open.push(index);
      else if (open.pop() === undefined) unpaired.push(index);
    }
    return { unpaired: [...unpaired, ...open].map((at) => positionAt(at)) };
  },
});
