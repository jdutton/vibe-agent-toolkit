/**
 * What the dispatcher asks its pool when it sizes a run, and when it asks again.
 *
 * The pool prices the bytes left from what its own parses cost (`parse-pool-width.test.ts` pins that
 * arithmetic). The dispatcher's half is the question: how many bytes of each kind are left, projected
 * from the documents this run has read and discounted by its hit rate, asked again as the run parses
 * more. The pools here state the width they afford, so nothing depends on how fast this machine is.
 */

import { describe, expect, it } from 'vitest';

import { NO_PARSER_KIND, type ParsableContent, type ParserKind } from '../src/content-key.js';
import { ParseDispatcher, type ParsableRemainder, tallyParsable } from '../src/parse-dispatcher.js';
import { defaultParsePoolSize, type ParsePool } from '../src/parse-pool.js';
import { testContentKey } from '../src/testing.js';

import { missingCache, sizingPool, type SizingPool } from './parse-dispatcher-fixture.js';

/** Bytes of every sampled document. */
const DOCUMENT_BYTES = 20_000;

/** Documents of one kind still to come. */
const LONG_TAIL = 300;

/** The pool's bound in every case. */
const POOL_SIZE = 4;

/** One document of a given kind. */
function sampleDocument(kind: 'markdown' | 'html'): ParsableContent {
  return {
    content: '',
    decoding: { encoding: 'utf-8', encodingSource: 'assumed', replacementCharacters: 0 },
    key: testContentKey(kind, 'sample'),
    parserKind: kind,
    byteLength: DOCUMENT_BYTES,
  };
}

/** A zeroed remainder, so a case names only the kind it is about. */
function remainderOf(counts: Partial<ParsableRemainder>): ParsableRemainder {
  return { markdown: 0, html: 0, ...counts };
}

/** A cold run, driven one parse at a time. */
interface Run {
  dispatcher: ParseDispatcher;
  /** Parse this many markdown documents, every one a miss, offering the decision after each. */
  parse(documents: number): Promise<void>;
  /** How many times the documents left were counted. */
  scans(): number;
}

/** Start a run on a pool; its first sizing is due at the first miss unless `missThreshold` says otherwise. */
function startRun({ pool }: SizingPool, policy: { missThreshold?: number; size?: number } = {}): Run {
  let scans = 0;
  const dispatcher = new ParseDispatcher(missingCache().cache, { missThreshold: 1, ...policy, createPool: (): ParsePool => pool });
  return {
    dispatcher,
    parse: async (documents) => {
      for (let index = 0; index < documents; index += 1) {
        await dispatcher.parse(sampleDocument('markdown'));
        dispatcher.considerActivation(() => {
          scans += 1;
          return remainderOf({ markdown: LONG_TAIL });
        });
      }
    },
    scans: () => scans,
  };
}

describe('what the dispatcher asks its pool to price', () => {
  it('is the documents left at the mean size this run has read, by kind', async () => {
    const sizing = sizingPool(POOL_SIZE, () => 1);
    const { dispatcher } = startRun(sizing);
    await dispatcher.parse(sampleDocument('markdown'));
    dispatcher.considerActivation(() => remainderOf({ markdown: LONG_TAIL, html: LONG_TAIL }));

    // No HTML document has been read, so there is no size to project onto the ones left.
    expect(sizing.asked).toStrictEqual([{ markdown: LONG_TAIL * DOCUMENT_BYTES, html: 0 }]);
  });

  it('is discounted by the run\'s own cache hit rate', async () => {
    // A warm run reaches the miss threshold and still has almost nothing to parse.
    const sizing = sizingPool(POOL_SIZE, () => 1);
    const { cache, accrue } = missingCache();
    const dispatcher = new ParseDispatcher(cache, { missThreshold: 1, createPool: (): ParsePool => sizing.pool });
    await dispatcher.parse(sampleDocument('markdown'));
    accrue({ hits: 75, misses: 25 });
    dispatcher.considerActivation(() => remainderOf({ markdown: LONG_TAIL }));

    expect(sizing.asked).toStrictEqual([{ markdown: (LONG_TAIL * DOCUMENT_BYTES) / 4, html: 0 }]);
  });
});

describe('when the width is decided', () => {
  it('takes the width the pool says the bytes left afford', async () => {
    const run = startRun(sizingPool(POOL_SIZE, () => 3));
    await run.parse(1);

    expect(run.dispatcher.width).toBe(3);
  });

  it('asks nothing before the miss threshold', async () => {
    const run = startRun(sizingPool(POOL_SIZE, () => POOL_SIZE), { missThreshold: 5 });
    await run.parse(4);

    expect(run.dispatcher.width).toBe(1);
    expect(run.scans()).toBe(0);

    await run.parse(1);

    expect(run.dispatcher.width).toBe(POOL_SIZE);
  });

  it('widens after a first answer of one thread, once the parses since say it pays', async () => {
    let affords = 1;
    const run = startRun(sizingPool(POOL_SIZE, () => affords), { missThreshold: 2 });
    await run.parse(2);
    expect(run.dispatcher.width).toBe(1);

    affords = 2;
    await run.parse(2);
    expect(run.dispatcher.width).toBe(2);

    affords = POOL_SIZE;
    await run.parse(4);
    expect(run.dispatcher.width).toBe(POOL_SIZE);
  });

  it('never narrows: a thread already started is paid for', async () => {
    let affords = 3;
    const run = startRun(sizingPool(POOL_SIZE, () => affords));
    await run.parse(1);

    affords = 1;
    await run.parse(3);

    expect(run.dispatcher.width).toBe(3);
  });

  it('counts the documents left only each time the parses double', async () => {
    // Each count is O(remaining), and the decision is offered after every emission.
    const run = startRun(sizingPool(POOL_SIZE, () => 1));
    await run.parse(64);

    // At 1, 2, 4, 8, 16, 32 and 64 misses.
    expect(run.scans()).toBe(7);
  });

  it('stops asking once it is as wide as the pool', async () => {
    const run = startRun(sizingPool(POOL_SIZE, () => POOL_SIZE));
    await run.parse(64);

    expect(run.scans()).toBe(1);
  });

  it('leaves an explicitly sized pool alone, and never counts the documents left for it', async () => {
    const NAMED_WIDTH = 6;
    const run = startRun(sizingPool(NAMED_WIDTH, () => 1), { size: NAMED_WIDTH });
    await run.parse(4);

    expect(run.dispatcher.width).toBe(NAMED_WIDTH);
    expect(run.scans()).toBe(0);
  });
});

describe('tallyParsable — the remainder both lanes supply', () => {
  /** A path-shaped target, routed the way the registry lane routes one. */
  const kindOfName = (name: string): ParserKind => {
    if (name.endsWith('.md')) return 'markdown';
    return name.endsWith('.html') ? 'html' : NO_PARSER_KIND;
  };

  it('keeps the kinds APART, because they are not the same work', () => {
    // 🔑 The tally is the only place the corpus's kind mix reaches the sizing,
    // and the two kinds cost very different amounts per byte. A tally that collapsed
    // them would price an HTML corpus as markdown and open a pool for the exact tree
    // the pool was measured to make 5.5% SLOWER.
    expect(tallyParsable(['a.md', 'b.html', 'c.md', 'd.html', 'e.html'], 0, kindOfName)).toStrictEqual(
      { markdown: 2, html: 3 },
    );
  });

  it('excludes what reaches no parser at all', () => {
    // Those targets never touch the pool, so counting them would size it against
    // work it will never be given. On this repository that is not a rounding
    // error: 6,967 of 8,713 documents route to `none`.
    expect(tallyParsable(['a.md', 'b.ts', 'c.json', 'd.lock'], 0, kindOfName)).toStrictEqual({
      markdown: 1,
      html: 0,
    });
  });

  it('counts from the given index onwards, never from the head', () => {
    // Targets before it are claimed or emitted already; buying threads for work
    // that is in flight is buying threads for work that will be done first.
    expect(tallyParsable(['a.md', 'b.md', 'c.md', 'd.html'], 2, kindOfName)).toStrictEqual({
      markdown: 1,
      html: 1,
    });
  });

  it('answers every kind at zero rather than omitting it', () => {
    // An absent kind and an empty one must never have to be told apart — the
    // estimate reads every kind unconditionally.
    expect(tallyParsable([], 0, kindOfName)).toStrictEqual({ markdown: 0, html: 0 });
  });
});

describe('the pool width cap', () => {
  it('stops at four, which is where the measured width curve knees', async () => {
    // Measured on a 10-core box, cold `vat resources validate` on a 103-skill
    // adopter: 3 -> 4 buys a real 528 ms (2.0x the 261 ms noise floor), 4 -> 8
    // buys 83 ms (0.3x it, indistinguishable). Four threads is where the curve
    // stops paying, and every thread past it is a remark heap and a module load
    // bought for nothing.
    expect(defaultParsePoolSize()).toBeLessThanOrEqual(4);
  });
});
