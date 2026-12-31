/**
 * Every `ts` example in the README of a published package compiles against the package as it is, and every field of
 * a package's type that a README shows is a field of that type. Whether it is optional, and its own type, are not compared.
 *
 * Integration tier: it reads every package's build and runs the TypeScript compiler, once for all blocks.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { type Block, blocksIn, READMES, refusalsOf } from '../readme-blocks.js';

const BLOCKS = [...READMES].flatMap(([dir, text]) => blocksIn(dir, text));

/** What a README could go stale in, in the same program: that each is refused is what shows the rest are looked at. */
const PLANTED = blocksIn('discovery', `
\`\`\`ts
import { detectFormat } from '@vibe-agent-toolkit/discovery';
const format: number = String(detectFormat('a.md'));
\`\`\`
\`\`\`ts
format.toFixed();
nowhere.toFixed();
\`\`\`
\`\`\`ts
interface ScanResult { path: string; gone?: string }
\`\`\`
\`\`\`ts
interface ScanResult { path: number }
\`\`\`
\`\`\`ts
interface Unheard { path: string }
\`\`\`
`, 'planted');

let refused: ReadonlyMap<Block, readonly string[]>;
beforeAll(() => { refused = refusalsOf([...BLOCKS, ...PLANTED]); });
const refusedOf = (blocks: readonly Block[]): string[] => blocks.flatMap((block) => refused.get(block) ?? ['not looked at']);

describe('the `ts` blocks of every published README', () => {
  it('are all found', () => {
    const fences = [...READMES.values()].flatMap((text) => text.split('\n')).filter((line) => /^\s*(?:```+|~~~+)\s*(?:ts|typescript|tsx|mts)\b/i.test(line));
    expect(BLOCKS).toHaveLength(fences.length);
    expect(new Set(BLOCKS.map(({ dir }) => dir))).toContain('vibe-agent-toolkit');
  });

  it('compile, and show the types the package has', () => {
    expect(refusedOf(BLOCKS.filter(({ reason }) => reason === undefined))).toStrictEqual([]);
  });

  it('do not compile where the README says so, and says why', () => {
    expect(BLOCKS.filter((block) => block.reason !== undefined && refusedOf([block]).length === 0).map(({ readme, line }) => `${readme}:${String(line)}`)).toStrictEqual([]);
  });

  it('are refused at their line for a wrong type, a name no earlier block has, and a type the package has otherwise or not at all', () => {
    expect(refusedOf(PLANTED)).toStrictEqual([
      "packages/discovery/README.md:4: Type 'string' is not assignable to type 'number'.",
      "packages/discovery/README.md:8: Cannot find name 'nowhere'.",
      "packages/discovery/README.md:11: 'ScanResult' has no 'gone'",
      "packages/discovery/README.md:14: 'ScanResult' is not of the type the package has: ScanResult",
      "packages/discovery/README.md:17: no entry point exports a type 'Unheard'",
    ]);
  });
});
