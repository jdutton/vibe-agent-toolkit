/**
 * The two bans that keep an elapsed value out of VAT's answers (`WORKER_IO` and `IO_TIMER` in
 * `eslint.config.js`), fired on fixtures: `utils/worker-io` is for the two ends of the parse pool's
 * reply, and `io/place/io-timing.js` for the io module, its exit dump and the worker reply.
 *
 * `bun run lint` proves the tree holds no other import today. This proves each ban can fire, on a
 * static import and on a dynamic one, and that its exemptions are exactly those files.
 */

import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { BAN_RULES, banLinter } from '../eslint-clean-files.js';

const [STATIC_BAN, DYNAMIC_BAN] = BAN_RULES;
const findingsOf = banLinter(resolveFromImportMeta(import.meta.url, '..', '..', '..', '..'));

const WORKER_IO = '@vibe-agent-toolkit/utils/worker-io';
const TIMER = './io/place/io-timing.js';
const PARSE_POOL = 'packages/resources/src/parse-pool.ts';
const GLOB = 'packages/utils/src/glob.ts';

const taken = (from: string): string => `import { taken } from '${from}';\nexport const x = taken;\n`;
const passedOn = (from: string): string => `export { taken } from '${from}';\n`;
const lazy = (from: string): string => `export const load = (): Promise<unknown> => import('${from}');\n`;
const required = (from: string): string => `import { createRequire } from 'node:module';\nexport const x: unknown = createRequire(import.meta.url)('${from}');\n`;

describe('the bans on elapsed values', () => {
  it.each<readonly [what: string, file: string, code: string, rule: string]>([
    ['the worker entry in product source', 'packages/resources/src/parse-timing.ts', taken(WORKER_IO), STATIC_BAN],
    ['the worker entry passed on', 'packages/resources/src/parse-timing.ts', passedOn(WORKER_IO), STATIC_BAN],
    ['the worker entry loaded lazily', 'packages/cli/src/bin.ts', lazy(WORKER_IO), DYNAMIC_BAN],
    ['the worker entry required', 'packages/cli/src/bin.ts', required(WORKER_IO), DYNAMIC_BAN],
    ['the worker entry loaded lazily by an end of the reply', PARSE_POOL, lazy(WORKER_IO), DYNAMIC_BAN],
    ['the worker entry in a test', 'packages/resources/test/parse-pool.test.ts', taken(WORKER_IO), STATIC_BAN],
    ['the worker entry in the archive primitives', 'packages/utils/src/io/archive/primitives.ts', taken(WORKER_IO), STATIC_BAN],
    ['the worker entry lazily in the archive primitives', 'packages/utils/src/io/archive/primitives.ts', lazy(WORKER_IO), DYNAMIC_BAN],
    ['the timer in utils outside io', GLOB, taken(TIMER), STATIC_BAN],
    ['the timer passed on by the barrel', 'packages/utils/src/index.ts', passedOn(TIMER), STATIC_BAN],
    ['the timer loaded lazily', GLOB, lazy(TIMER), DYNAMIC_BAN],
    ['the timer required', GLOB, required(TIMER), DYNAMIC_BAN],
    ['the timer in a test support module', 'packages/utils/src/testing/worker-io-fixture.ts', taken('../io/place/io-timing.js'), STATIC_BAN],
    ['the timer reached from another package', PARSE_POOL, taken('../../utils/src/io/place/io-timing.js'), STATIC_BAN],
  ])('fire on %s', async (_what, file, code, rule) => {
    const findings = await findingsOf(file, code);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(`${rule}: `);
    expect(findings[0]).toContain('exit dump');
  });

  it.each<readonly [what: string, file: string, code: string]>([
    ['the parse pool take the worker entry', PARSE_POOL, taken(WORKER_IO)],
    ['the parse worker take the worker entry', 'packages/resources/src/parse-worker.ts', taken(WORKER_IO)],
    ['an io module take the timer', 'packages/utils/src/io/fs/primitives.ts', taken('../place/io-timing.js')],
    ['the exit dump take the timer', 'packages/utils/src/exit-dumps.ts', taken(TIMER)],
    ['the worker reply take the timer', 'packages/utils/src/worker-io.ts', taken(TIMER)],
    ['the timer\'s own tests take it', 'packages/utils/test/io-timing.test.ts', taken('../src/io/place/io-timing.js')],
    ['a module take what only looks like either', GLOB, taken('./io-timing-dump.js') + lazy('./worker-io-notes.js')],
  ])('let %s', async (_what, file, code) => {
    expect(await findingsOf(file, code)).toEqual([]);
  });

  it.each([PARSE_POOL, 'packages/utils/src/exit-dumps.ts'])('lift nothing else in an exempt file: %s', async (file) => {
    expect(await findingsOf(file, taken('js-yaml'))).toEqual([expect.stringContaining(`${STATIC_BAN}: `)]);
    expect(await findingsOf(file, lazy('tar'))).toEqual([expect.stringContaining(`${DYNAMIC_BAN}: `)]);
  });
});
