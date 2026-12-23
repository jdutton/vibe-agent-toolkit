/**
 * One process of the test that shares a cache file between two. Told to go, it stores its own results
 * one after another; told again, it stores one more and ends. It says when it is ready and when
 * the results are stored, so its parent decides what overlaps and nothing waits on a clock.
 */

import { once } from 'node:events';

import { forEachInOrder } from '@vibe-agent-toolkit/utils';

import { ExternalLinkCache } from '../../src/external-link-cache.js';

const [cacheDir = '', name = '', count = '0'] = process.argv.slice(2);
const cache = new ExternalLinkCache(cacheDir);
const store = (which: number | 'last'): Promise<void> =>
  cache.set({ url: `https://${name}.example.com/${String(which)}`, headers: null }, 200);

/** Say `message` and wait for the parent's answer, listened for first so that it cannot be missed. */
async function say(message: string): Promise<void> {
  const answer = once(process, 'message');
  process.send?.(message);
  await answer;
}

await say('ready');
await forEachInOrder(Array.from({ length: Number(count) }, (_, index) => index), store);
await say('stored');
await store('last');
process.disconnect?.();
