import { describe, expect, it } from 'vitest';

import { heldCompiled } from '../src/modules/compiled-modules.js';
import type { ModuleJob, ModuleJobAnswer } from '../src/modules/jobs.js';
import type { CompileAnswer, CompiledModule } from '../src/modules/program.js';
import { ParseCache } from '../src/parse-cache.js';
import { ParseDispatcher } from '../src/parse-dispatcher.js';
import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';
import type { ParsePool } from '../src/parse-pool.js';

import { inertPool } from './parse-dispatcher-fixture.js';

const compiledFrom = (code: string): CompileAnswer => ({ ok: true, compiled: { code, mappings: '', specifiers: ['./a.ts'], imports: [], exports: [], stars: [] } satisfies CompiledModule });

/** A thread that answers each compile with the text it was given, and the jobs it ran. */
function threadOf(answered: (content: string) => CompileAnswer = compiledFrom) {
  const ran: ModuleJob[] = [];
  const asked = <Job extends ModuleJob>(job: Job, limits = DEFAULT_PARSE_LIMITS): Promise<ModuleJobAnswer<Job>> => held(job, limits, () => {
    ran.push(job);
    return Promise.resolve((job.task === 'compile' ? answered(job.content) : { outcome: 'stopped' }) as ModuleJobAnswer<Job>);
  });
  return { ran, asked };
}
let { held, size } = heldCompiled(10_000);
const fresh = (most: number): void => { ({ held, size } = heldCompiled(most)); };
const compile = (content: string, path = 'm.ts'): ModuleJob & { task: 'compile' } => ({ task: 'compile', path, content });

describe('the modules a process has compiled', () => {
  it('are compiled once for a path and a text, and again for either other one', async () => {
    fresh(10_000);
    const { ran, asked } = threadOf();
    const first = await asked(compile('one'));
    expect(await asked(compile('one'))).toBe(first);
    expect(first).toEqual(compiledFrom('one'));
    expect(await asked(compile('two'))).toEqual(compiledFrom('two'));
    expect(await asked(compile('one', 'm.js'))).toEqual(compiledFrom('one'));
    expect(await asked(compile('one'))).toBe(first);
    expect(ran).toEqual([compile('one'), compile('two'), compile('one', 'm.js')]);
  });

  it('cannot be changed by who is given one', async () => {
    fresh(10_000);
    const { asked } = threadOf();
    const answer = await asked(compile('one'));
    if (!answer.ok) throw new Error('It did not compile.');
    expect(() => { (answer.compiled.specifiers as string[]).push('./b.ts'); }).toThrow(TypeError);
  });

  it('are compiled again under other limits, which might stop them', async () => {
    fresh(10_000);
    const { ran, asked } = threadOf();
    await asked(compile('one'));
    await asked(compile('one'), { ...DEFAULT_PARSE_LIMITS, timeMs: 1 });
    expect(ran).toHaveLength(2);
  });

  it('do not include one that was refused or stopped', async () => {
    fresh(10_000);
    const refused = threadOf(() => ({ ok: false, line: 1, problem: 'It does not parse', threw: false }));
    const stopped = threadOf(() => { throw new Error('Its thread died'); });
    for (const turn of [1, 2]) {
      expect(await refused.asked(compile('one'))).toMatchObject({ ok: false });
      await expect(Promise.resolve().then(() => stopped.asked(compile('two')))).rejects.toThrow('died');
      expect([refused.ran.length, stopped.ran.length]).toEqual([turn, turn]);
    }
    expect(size()).toBe(0);
  });

  it('are forgotten, the longest unused first, past what they may hold together', async () => {
    fresh(10_000);
    await threadOf().asked(compile('aaaa'));
    const one = size();
    fresh(2 * one + 1);
    const { ran, asked } = threadOf();
    for (const content of ['aaaa', 'bbbb', 'aaaa', 'cccc']) await asked(compile(content));
    expect(size()).toBe(2 * one);
    await asked(compile('aaaa'));
    expect(ran).toHaveLength(3);
    await asked(compile('bbbb'));
    expect(ran).toHaveLength(4);
    // One too large to hold at all is answered all the same, and takes no other's place.
    const large = 'd'.repeat(2 * one);
    expect(await asked(compile(large))).toEqual(compiledFrom(large));
    expect(size()).toBe(2 * one);
  });

  it('are measured with what holds each, and at the two bytes a character may take', async () => {
    fresh(1_000_000);
    const { asked } = threadOf();
    await asked(compile(''));
    const one = size();
    expect(one).toBeGreaterThan(600);
    await asked(compile('\u4e00'.repeat(1000)));
    expect(size()).toBeGreaterThanOrEqual(2 * one + 2000);
  });

  it.each(['specifiers', 'imports', 'exports', 'stars'] as const)('are measured with their %s, however little code they have', async (list) => {
    const names = Array.from({ length: 500 }, (_, at) => `name_${String(at)}`);
    const lists = { specifiers: names, stars: names, exports: names.map((name) => ({ name, from: './a.ts', as: name })), imports: [{ specifier: './a.ts', names, line: 1 }] };
    const { asked } = threadOf((content) => ({ ok: true, compiled: { code: content, mappings: '', specifiers: [], imports: [], exports: [], stars: [], [list]: lists[list] } }));
    fresh(1_000_000);
    await asked(compile('one'));
    const one = size();
    // Each name is an object of the engine's own, beside its characters.
    expect(one).toBeGreaterThanOrEqual(2 * JSON.stringify(lists[list]).length + 100 * names.length);
    fresh(one);
    await asked(compile('one'));
    await asked(compile('two'));
    expect(size()).toBe(one);
  });

  it('are the only jobs held: a module runs every time it is asked to', async () => {
    fresh(10_000);
    const { ran, asked } = threadOf();
    const describeIt: ModuleJob = { task: 'describe', program: { id: 'same', bytes: new SharedArrayBuffer(1) } };
    await asked(describeIt);
    await asked(describeIt);
    expect(ran).toHaveLength(2);
  });
});

it('are shared by every dispatcher of the process, and none that is too large for its run is answered', async () => {
  const asked: ModuleJob[] = [];
  const runModuleJob = ((job: ModuleJob) => { asked.push(job); return Promise.resolve(compiledFrom('code')); }) as unknown as ParsePool['runModuleJob'];
  const ask = async (over = 0): Promise<unknown> => {
    const dispatcher = new ParseDispatcher(new ParseCache({ enabled: false }), { createPool: () => ({ ...inertPool(), runModuleJob, shutdown: () => Promise.resolve() }) });
    try {
      return await dispatcher.moduleJob(compile('export {};', 'only/this-test.ts'), dispatcher.inputBytes + over);
    } finally {
      await dispatcher.shutdown();
    }
  };
  const first = await ask();
  expect(first).toEqual(compiledFrom('code'));
  expect(await ask()).toBe(first);
  await expect(ask(1)).rejects.toMatchObject({ limit: 'inputBytes' });
  expect(asked).toHaveLength(1);
});
