/** What the host of a map's context answers for the fences of the Markdown file it maps. */

import type { DataKind, TsKind } from '@vibe-agent-toolkit/schema/module-types';

import { positionOf } from '../projection/line-index.js';

import type { ContextHost, InsideScript } from './inside-context.js';
import type { FenceInFile } from './markdown-tree.js';
import { FENCE_KINDS, type ReadTree, type ToRead } from './read-tree.js';
import { attempt } from './thrown.js';

export interface FencesOfFile {
  readonly host: Pick<ContextHost, 'locateInFence' | 'parseFence'>;
  /** What a parser threw on a fence, if it did. */
  readonly failed: () => { readonly error: unknown } | undefined;
  /** What TypeScript threw in a map's question about a name of a fence, if it did. */
  readonly threw: InsideScript['names']['threw'];
}

type Made = ReturnType<ContextHost['parseFence']>;

/** Each fence is parsed once as each kind, for all the maps of the file. */
export function fencesOfFile(fences: readonly FenceInFile[], starts: () => readonly number[], readTree: ReadTree): FencesOfFile {
  // A map may ask from deep in its own calls. Reading YAML here has the parser's expressions in use by then (`utils/yaml`).
  if (fences.length > 0) readTree({ task: 'data', kind: 'yaml', content: '' });
  const parsed = new Map<string, Made>();
  let failure: { readonly error: unknown } | undefined;
  const parse = (fence: number, kind: DataKind | TsKind): Made => {
    // A parser that threw is unfit to read more.
    if (failure !== undefined) throw failure.error;
    const read = attempt(() => readTree({ task: FENCE_KINDS[kind], kind, content: (fences[fence] as FenceInFile).text } as ToRead));
    if (!read.ok) {
      failure = { error: read.thrown };
      throw read.thrown;
    }
    let made: Made = null;
    if (read.value.outcome === 'tree') made = read.value.packed;
    if (read.value.outcome === 'script') made = read.value.script;
    return made;
  };
  return {
    host: {
      locateInFence: (fence, offset) => {
        const { line, column } = positionOf((fences[fence] as FenceInFile).toFile(offset), starts());
        return [line, column];
      },
      parseFence: (fence, kind) => {
        const key = `${String(fence)} ${kind}`;
        const held = parsed.get(key);
        const made = held === undefined ? parse(fence, kind as DataKind | TsKind) : held;
        parsed.set(key, made);
        return made;
      },
    },
    failed: () => failure,
    threw: () => [...parsed.values()].map((made) => (typeof made === 'object' ? made?.names.threw() : undefined)).find((threw) => threw !== undefined),
  };
}
