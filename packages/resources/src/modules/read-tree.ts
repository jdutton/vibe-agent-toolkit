/** What has a file parsed for the maps of one job, or a fence of it. Each parser is given: this loads none. */

import type { DataKind, TsKind } from '@vibe-agent-toolkit/schema/module-types';

import type { ParseLimits } from '../parse-limits.js';
import type { DataTreeRead, readDataTree } from '../projection/data-extractor.js';

import type { ReadScript } from './closed-typescript.js';
import type { DataJob, MarkdownJob, TsJob } from './jobs.js';
import type { ReadMarkdown } from './markdown-tree.js';

/** Every kind a fence may be parsed as, and the job that parses a file of it. */
export const FENCE_KINDS: Readonly<Record<DataKind | TsKind, 'data' | 'ts'>> = { json: 'data', jsonc: 'data', jsonl: 'data', yaml: 'data', ts: 'ts', tsx: 'ts', dts: 'ts', js: 'ts' };

/** What says how a text is to be parsed. */
export type ToRead = Pick<DataJob, 'task' | 'kind' | 'content'> | Pick<TsJob, 'task' | 'kind' | 'content'> | Pick<MarkdownJob, 'task' | 'content'>;
/** Parses a text, or says why it cannot be read. */
export type ReadTree = (of: ToRead) => DataTreeRead | ReturnType<ReadScript> | ReturnType<ReadMarkdown>;

/** The parsers of one job, which has those it may need. */
interface TreeReaders {
  readonly data?: typeof readDataTree | undefined;
  readonly markdown?: ReadMarkdown | undefined;
  /** Opens a TypeScript the first time, which only a script is worth. */
  readonly script?: (() => ReadScript) | undefined;
}

/** @param parsing - Runs each parse, and nothing else */
export function readTreeBy({ data, markdown, script }: TreeReaders, limits: ParseLimits, parsing: <Read>(parse: () => Read) => Read): ReadTree {
  const given = <Reader>(reader: Reader | undefined, task: string): Reader => {
    if (reader === undefined) throw new Error(`This job has no parser for \`${task}\``);
    return reader;
  };
  return (of) => {
    if (of.task === 'markdown') {
      const read = given(markdown, of.task);
      return parsing(() => read(of.content, limits));
    }
    if (of.task === 'data') {
      const read = given(data, of.task);
      return parsing(() => read(of.content, of.kind, limits));
    }
    const read = given(script, of.task)();
    return parsing(() => read(of.content, of.kind, limits));
  };
}
