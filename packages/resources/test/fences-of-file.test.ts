/** Reading YAML has its parser's expressions in use (`utils/yaml`), and a map may ask for a fence where that would be too late. */

import { expect, it } from 'vitest';

import { fencesOfFile } from '../src/modules/fences.js';
import type { ReadTree, ToRead } from '../src/modules/read-tree.js';

const kindsReadBefore = (fences: Parameters<typeof fencesOfFile>[0]): string[] => {
  const kinds: string[] = [];
  const readTree: ReadTree = (of: ToRead) => { kinds.push('kind' in of ? of.kind : of.task); return { outcome: 'tree', packed: '' }; };
  fencesOfFile(fences, () => [0], readTree);
  return kinds;
};

it('reads YAML before the maps of a file that has fences, and nothing for one without', () => {
  expect(kindsReadBefore([{ text: 'a' } as Parameters<typeof fencesOfFile>[0][number]])).toEqual(['yaml']);
  expect(kindsReadBefore([])).toEqual([]);
});
