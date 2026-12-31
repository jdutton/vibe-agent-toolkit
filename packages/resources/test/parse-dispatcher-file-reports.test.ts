/**
 * A run's dispatcher tells its listener of every file it settles, answered or refused, whichever job
 * read it: how a supervised run that computes its rows again shows it is still working.
 */

import { describe, expect, it } from 'vitest';

import { formatContentKey } from '../src/content-key.js';
import { ParseCache } from '../src/parse-cache.js';
import { ParseDispatcher, type ParsePoolPolicy } from '../src/parse-dispatcher.js';
import type { ParsePool } from '../src/parse-pool.js';
import { testKeyed } from '../src/testing/test-content-key.js';

const REFUSED = new Error('refused');

/** A dispatcher whose pool answers every job but a harness read, which it refuses: a run's own when given `content`. */
function dispatcher(content?: ParsePoolPolicy['content'], parse = (): Promise<never> => Promise.resolve({} as never)): ParseDispatcher {
  const pool: Pick<ParsePool, 'parse' | 'rowSets' | 'harnessFacts' | 'tsconfig' | 'runModuleJob'> = {
    parse,
    rowSets: () => Promise.resolve([]),
    harnessFacts: () => Promise.reject(REFUSED),
    tsconfig: () => Promise.resolve({} as never),
    runModuleJob: () => Promise.reject(REFUSED),
  };
  return new ParseDispatcher(new ParseCache({ env: { VAT_CACHE: '0' } }), { createPool: () => pool as ParsePool, ...(content === undefined ? {} : { content }) });
}

const FILE = { content: '{}', byteLength: 2, decoding: { encodingSource: 'default' } } as never;

/** Every kind of job, asked of a dispatcher. */
const JOBS: Readonly<Record<string, (parses: ParseDispatcher) => Promise<unknown>>> = {
  parse: (parses) => parses.parse({ ...testKeyed('# One\n', 'markdown'), byteLength: 6 }),
  harnessFacts: (parses) => parses.harnessFacts('claude-code' as never, FILE),
  rowSets: (parses) => parses.rowSets({} as never, FILE),
  tsconfig: (parses) => parses.tsconfig({} as never),
};

/** A dispatcher's methods that hand no file to its pool. */
const NOT_JOBS = new Set(['constructor', 'reportFilesTo', 'warm', 'considerActivation', 'shutdown']);

describe('ParseDispatcher.reportFilesTo', () => {
  it('is held to every job a dispatcher has', () => {
    const methods = Object.entries(Object.getOwnPropertyDescriptors(ParseDispatcher.prototype)).filter(([, { value }]) => typeof value === 'function');
    expect(new Set(methods.map(([name]) => name).filter((name) => !NOT_JOBS.has(name)))).toEqual(new Set(Object.keys(JOBS)));
  });

  it.each(Object.keys(JOBS))('reports a file of the %s job once, answered or refused, and only once it has settled', async (kind) => {
    const parses = dispatcher();
    let reported = 0;
    parses.reportFilesTo(() => { reported += 1; });

    const job = JOBS[kind]?.(parses);
    expect(reported, 'not before it settles').toBe(0);
    await job?.catch((error: unknown) => { expect(error).toBe(REFUSED); });
    expect(reported).toBe(1);
  });

  it('says which files an adopter\'s maps ran on: a map\'s own load is none', async () => {
    const parses = dispatcher();
    const reported: boolean[] = [];
    parses.reportFilesTo((isMapped) => reported.push(isMapped));

    await parses.rowSets({} as never, FILE);
    for (const task of ['raw', 'data', 'ts', 'describe', 'compile']) await expect(parses.moduleJob({ task } as never, 2)).rejects.toBe(REFUSED);
    expect(reported).toEqual([false, true, true, true, false, false]);
  });

  it('reports a file git holds once for each parse it runs, and never while a parse is stuck', async () => {
    const document = { ...testKeyed('# One\n', 'markdown'), key: formatContentKey({ parserKind: 'markdown', keyKind: 'git-sha1', hex: 'a'.repeat(40) }), byteLength: 6 };
    const parses = dispatcher({} as never);
    let reported = 0;
    parses.reportFilesTo(() => { reported += 1; });

    await Promise.all([parses.parse(document), parses.parse(document)]);
    expect(reported, 'asked together').toBe(1);
    await parses.parse(document);
    expect(reported, 'asked again').toBe(2);

    const stuck = dispatcher({} as never, () => new Promise(() => {}));
    let toldWhileStuck = 0;
    stuck.reportFilesTo(() => { toldWhileStuck += 1; });
    for (let ask = 0; ask < 3; ask += 1) stuck.parse(document).catch(() => undefined);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(toldWhileStuck).toBe(0);
  });

  it('reports a document a run asks for twice once', async () => {
    const parses = dispatcher({} as never);
    let reported = 0;
    parses.reportFilesTo(() => { reported += 1; });

    expect(await JOBS['parse']?.(parses)).toBe(await JOBS['parse']?.(parses));
    expect(reported).toBe(1);
  });

  it('gives the job its own answer when a report fails, and reports the next file', async () => {
    const parses = dispatcher();
    let asked = 0;
    parses.reportFilesTo(() => {
      asked += 1;
      if (asked < 3) throw new Error('ENOSPC');
    });

    await expect(parses.rowSets({} as never, FILE)).resolves.toEqual([]);
    await expect(parses.harnessFacts('claude-code' as never, FILE)).rejects.toBe(REFUSED);
    await parses.rowSets({} as never, FILE);
    expect(asked).toBe(3);
  });

  it('reports a document that was refused before any parser saw it', async () => {
    const parses = dispatcher();
    let reported = 0;
    parses.reportFilesTo(() => { reported += 1; });

    await expect(parses.parse({ ...testKeyed('# Two\n', 'markdown'), byteLength: Number.MAX_SAFE_INTEGER })).rejects.toMatchObject({ limit: 'inputBytes' });
    expect(reported).toBe(1);
  });
});
