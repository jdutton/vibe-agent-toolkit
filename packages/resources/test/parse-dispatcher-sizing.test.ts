/**
 * What the dispatcher asks its pool when it sizes a run, and when it asks.
 *
 * The pool prices the documents left from what its own parses cost (`parse-pool-width.test.ts` pins
 * that arithmetic). The dispatcher's half is the question: how many documents of each kind are left,
 * discounted by the run's hit rate, asked after every parse once the run has shown it is cold. The
 * pools here state the width they afford, so nothing depends on how fast this machine is.
 */

import { describe, expect, it } from 'vitest';

import { NO_PARSER_KIND, type ParsableContent, type ParserKind } from '../src/content-key.js';
import { ParseDispatcher, tallyParsable } from '../src/parse-dispatcher.js';
import type { ParsableRemainder } from '../src/parse-pool-width.js';
import { defaultParsePoolSize, type ParsePool } from '../src/parse-pool.js';
import { testContentKey } from '../src/testing.js';

import { missingCache, sizingPool, type SizingPool } from './parse-dispatcher-fixture.js';

/** Documents of one kind still to come. */
const LONG_TAIL = 300;

/** The pool's bound in every case. */
const POOL_SIZE = 4;

/** One markdown document. */
const DOCUMENT: ParsableContent = {
  content: '',
  decoding: { encoding: 'utf-8', encodingSource: 'assumed', replacementCharacters: 0 },
  key: testContentKey('markdown', 'sample'),
  parserKind: 'markdown',
  byteLength: 20_000,
};

/** A zeroed remainder, so a case names only the kind it is about. */
function remainderOf(counts: Partial<ParsableRemainder>): ParsableRemainder {
  return { markdown: 0, html: 0, ...counts };
}

/** A cold run, driven one parse at a time. */
interface Run {
  dispatcher: ParseDispatcher;
  /** Parse this many markdown documents, every one a miss, offering the decision after each. */
  parse(documents: number): Promise<void>;
  /** How many times the documents left were asked for. */
  tallies(): number;
}

/** Start a run on a pool; its first sizing is due at the first miss unless `missThreshold` says otherwise. */
function startRun({ pool }: SizingPool, policy: { missThreshold?: number; size?: number } = {}): Run {
  let tallies = 0;
  const dispatcher = new ParseDispatcher(missingCache().cache, { missThreshold: 1, ...policy, createPool: (): ParsePool => pool });
  return {
    dispatcher,
    parse: async (documents) => {
      for (let index = 0; index < documents; index += 1) {
        await dispatcher.parse(DOCUMENT);
        dispatcher.considerActivation(() => {
          tallies += 1;
          return remainderOf({ markdown: LONG_TAIL });
        });
      }
    },
    tallies: () => tallies,
  };
}

describe('what the dispatcher asks its pool to price', () => {
  it('is the documents left, by kind, from the width it has reached', async () => {
    const sizing = sizingPool(POOL_SIZE, () => 2);
    const { dispatcher } = startRun(sizing);
    const left = remainderOf({ markdown: LONG_TAIL, html: 7 });
    await dispatcher.parse(DOCUMENT);
    dispatcher.considerActivation(() => left);
    dispatcher.considerActivation(() => left);

    expect(sizing.asked).toStrictEqual([{ remaining: left, width: 1 }, { remaining: left, width: 2 }]);
  });

  it('is discounted by the run\'s own cache hit rate', async () => {
    // A warm run reaches the miss threshold and still has almost nothing to parse.
    const sizing = sizingPool(POOL_SIZE, () => 1);
    const { cache, accrue } = missingCache();
    const dispatcher = new ParseDispatcher(cache, { missThreshold: 1, createPool: (): ParsePool => sizing.pool });
    await dispatcher.parse(DOCUMENT);
    accrue({ hits: 75, misses: 25 });
    dispatcher.considerActivation(() => remainderOf({ markdown: LONG_TAIL, html: 8 }));

    expect(sizing.asked).toStrictEqual([{ remaining: { markdown: LONG_TAIL / 4, html: 2 }, width: 1 }]);
  });
});

describe('when the width is decided', () => {
  it('asks nothing before the miss threshold', async () => {
    const run = startRun(sizingPool(POOL_SIZE, () => POOL_SIZE), { missThreshold: 5 });
    await run.parse(4);

    expect(run.dispatcher.width).toBe(1);
    expect(run.tallies()).toBe(0);

    await run.parse(1);

    expect(run.dispatcher.width).toBe(POOL_SIZE);
  });

  it('is decided again at every parse, so work that turns dear late in a run still buys a thread', async () => {
    let affords = 1;
    const run = startRun(sizingPool(POOL_SIZE, () => affords));
    await run.parse(65);
    expect(run.dispatcher.width).toBe(1);

    affords = 2;
    await run.parse(1);
    expect(run.dispatcher.width).toBe(2);

    affords = POOL_SIZE;
    await run.parse(1);
    expect(run.dispatcher.width).toBe(POOL_SIZE);
  });

  it('stops asking once it is as wide as the pool', async () => {
    const run = startRun(sizingPool(POOL_SIZE, () => POOL_SIZE));
    await run.parse(64);

    expect(run.tallies()).toBe(1);
  });

  it('leaves an explicitly sized pool alone, and never tallies the documents left for it', async () => {
    const NAMED_WIDTH = 6;
    const run = startRun(sizingPool(NAMED_WIDTH, () => 1), { size: NAMED_WIDTH });
    await run.parse(4);

    expect(run.dispatcher.width).toBe(NAMED_WIDTH);
    expect(run.tallies()).toBe(0);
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
    expect(tallyParsable(['a.md', 'b.html', 'c.md', 'd.html', 'e.html'], kindOfName)(0)).toStrictEqual(
      { markdown: 2, html: 3 },
    );
  });

  it('excludes what reaches no parser at all', () => {
    // Those targets never touch the pool, so counting them would size it against
    // work it will never be given. On this repository that is not a rounding
    // error: 6,967 of 8,713 documents route to `none`.
    expect(tallyParsable(['a.md', 'b.ts', 'c.json', 'd.lock'], kindOfName)(0)).toStrictEqual({
      markdown: 1,
      html: 0,
    });
  });

  it('counts from the given index onwards, never from the head', () => {
    // Targets before it are claimed or emitted already; buying threads for work
    // that is in flight is buying threads for work that will be done first.
    expect(tallyParsable(['a.md', 'b.md', 'c.md', 'd.html'], kindOfName)(2)).toStrictEqual({
      markdown: 1,
      html: 1,
    });
  });

  it('reads each target at most twice however often it is asked, and none before it is', () => {
    // It is asked after every emission: a scan of what is left each time would be quadratic.
    const items = Array.from({ length: 100 }, (_unused, index) => (index % 2 === 0 ? 'a.md' : 'b.html'));
    let reads = 0;
    const tally = tallyParsable(items, (name) => {
      reads += 1;
      return kindOfName(name);
    });
    expect(reads).toBe(0);

    const answers = Array.from({ length: 90 }, (_unused, index) => tally(index + 11));

    expect(answers[0]).toStrictEqual({ markdown: 44, html: 45 });
    expect(answers[1]).toStrictEqual({ markdown: 44, html: 44 });
    expect(answers.at(-1)).toStrictEqual({ markdown: 0, html: 0 });
    expect(reads).toBe(2 * 89);
  });

  it('answers every kind at zero rather than omitting it', () => {
    // An absent kind and an empty one must never have to be told apart — the
    // estimate reads every kind unconditionally.
    expect(tallyParsable([], kindOfName)(0)).toStrictEqual({ markdown: 0, html: 0 });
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
