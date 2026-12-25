/**
 * The helper thread of `open-ahead.ts`, which starts it by path and never imports it.
 *
 * It opens what nobody has taken yet ({@link openUntaken}) and hands its io to the thread that
 * started it as it ends.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { deferWorkerIo, takeWorkerIo } from '../../worker-io.js';
import { withPlaceRoot } from '../place/root-store.js';

import { openUntaken } from './open-ahead-untaken.js';
import type { OpenAheadData } from './open-ahead.js';

const { paths, states, rootSpellings, timed } = workerData as OpenAheadData;

deferWorkerIo(timed);
const openThem = (): void => { openUntaken(paths, states); };
if (rootSpellings === null) openThem();
else withPlaceRoot({ spellings: rootSpellings, failure: null }, openThem);
parentPort?.postMessage(takeWorkerIo());
