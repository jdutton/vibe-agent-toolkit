/**
 * The `tsconfig` job on the parse pool, through the real built worker: it answers exactly what the
 * job computes in-process, the vendored TypeScript loading in the worker, and a config nested to
 * `outputDepth` parses there (TypeScript's JSON reader recurses; the worker's stack holds it).
 */

import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';
import { describe, expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';
import { parseTsconfigs, type TsconfigJobInput, type TsconfigTextLimits } from '../src/projection/tsconfig-parse.js';
import { NO_WORKSPACE_LINKS } from '../src/projection/workspace-links.js';
import { tsFacadeOver } from '../src/ts-facade.js';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

import { limitedPools, TIGHT_LIMITS } from './parse-limit-fixtures.js';

const limitedPool = limitedPools();

/** The limits a job runs under: the document ones of a parse limit set. */
function limitsOf(limits: typeof TIGHT_LIMITS): TsconfigTextLimits {
  return { inputBytes: limits.inputBytes, outputRows: limits.outputRows, outputBytes: limits.outputBytes, outputDepth: limits.outputDepth };
}

/** A job over `texts` and `listing`: each text's identity is its path. */
function jobOf(subjects: readonly string[], texts: Record<string, string>, listing: readonly string[], limits: TsconfigTextLimits, foldsCase = false): TsconfigJobInput {
  return {
    facts: { listing, links: NO_WORKSPACE_LINKS, foldsCase },
    subjects,
    texts,
    textIds: Object.fromEntries(Object.keys(texts).map((path) => [path, `rows:${path}`])),
    limits,
  };
}

/** One config, in the worker, and its document. */
async function documentOf(texts: Record<string, unknown>, listing: readonly string[], subject = 'tsconfig.json'): Promise<{ document: Record<string, unknown>; rootDependent: readonly string[] }> {
  const held = Object.fromEntries(Object.entries(texts).map(([path, value]) => [path, JSON.stringify(value)]));
  const answer = await limitedPool({ stackMb: DEFAULT_PARSE_LIMITS.stackMb }).tsconfig(jobOf([subject], held, listing, limitsOf(DEFAULT_PARSE_LIMITS)));
  if (answer.outcome !== 'parsed') throw new Error(`expected parsed, got ${JSON.stringify(answer)}`);
  const [only] = answer.subjects;
  if (only === undefined) throw new Error('no subject');
  return { document: only.document.document as unknown as Record<string, unknown>, rootDependent: only.rootDependent };
}


describe('a tsconfig parse on the parse pool', () => {
  it('answers exactly what the job computes in-process', async () => {
    const input = jobOf(
      ['pkg/tsconfig.json', 'tsconfig.json'],
      {
        'pkg/tsconfig.json': JSON.stringify({ extends: '../base.json', include: ['src'], references: [{ path: '..' }] }),
        'base.json': JSON.stringify({ compilerOptions: { outDir: '${configDir}/dist', strict: true } }),
        'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './pkg' }] }),
      },
      ['tsconfig.json', 'base.json', 'pkg/tsconfig.json', 'pkg/src/a.ts', 'pkg/dist/a.js'],
      limitsOf(TIGHT_LIMITS),
    );
    const inProcess = parseTsconfigs(tsFacadeOver(await loadVendoredTypeScript()), input);
    expect(inProcess.outcome).toBe('parsed');
    await expect(limitedPool().tsconfig(input)).resolves.toStrictEqual(inProcess);
  });

  it('parses a config nested to outputDepth, in objects and in arrays, in a worker at the default stack', async () => {
    // At the tight fixture's 1 MiB stack TypeScript's reader overflows on this depth (a `stackMb`
    // refusal); the default stack is the one a run gets.
    const pool = limitedPool({ stackMb: DEFAULT_PARSE_LIMITS.stackMb, outputDepth: DEFAULT_PARSE_LIMITS.outputDepth });
    const listing = ['tsconfig.json', 'a.ts'];
    for (const wrap of [(inner: unknown) => ({ a: inner }), (inner: unknown) => [inner]]) {
      let nested: unknown = 'x';
      for (let level = 0; level < DEFAULT_PARSE_LIMITS.outputDepth - 1; level += 1) nested = wrap(nested);
      const texts = { 'tsconfig.json': JSON.stringify({ files: ['a.ts'], deep: nested }) };
      await expect(pool.tsconfig(jobOf(['tsconfig.json'], texts, listing, limitsOf(DEFAULT_PARSE_LIMITS))))
        .resolves.toMatchObject({ outcome: 'parsed', subjects: [{ subject: 'tsconfig.json', document: { document: { path: 'tsconfig.json', fileNames: ['a.ts'], errors: [] } } }] });
    }
  });

  it('answers a miss as a request', async () => {
    await expect(limitedPool().tsconfig(jobOf(['tsconfig.json'], {}, ['tsconfig.json'], limitsOf(TIGHT_LIMITS))))
      .resolves.toMatchObject({ outcome: 'requests', texts: ['tsconfig.json'] });
  });

  it('classifies a files entry on another drive as outside the root, in the worker, whatever the host\'s path module', async () => {
    for (const entry of ['D:/x.ts', String.raw`D:\shared\x.ts`]) {
      const { document } = await documentOf({ 'tsconfig.json': { files: [entry] } }, ['tsconfig.json']);
      expect(document['outsideAsks'], entry).toContainEqual(expect.objectContaining({ call: 'files', phase: 'inputs' }));
      expect(document['fileNames'], entry).toEqual([]);
    }
  });

  it('marks an outDir and a paths target on another drive root dependent through the output, with no working-directory sentinel in the answer', async () => {
    const { document, rootDependent } = await documentOf({ 'tsconfig.json': { compilerOptions: { outDir: String.raw`C:\out`, paths: { '#l/*': ['D:/lib/*'] } }, files: [] } }, ['tsconfig.json']);
    expect(rootDependent).toContain('output');
    expect(JSON.stringify(document)).not.toContain(toForwardSlashAnyPlatform(process.cwd()));
    expect(JSON.stringify(document)).not.toContain('vat-root');
  });

  it('keeps an ancestor node_modules/@types probe out of the outside asks and out of root dependence', async () => {
    const { document, rootDependent } = await documentOf({ 'tsconfig.json': { include: ['src'] } }, ['tsconfig.json', 'src/a.ts']);
    expect(document['outsideAsks']).toEqual([]);
    expect(rootDependent).toEqual([]);
  });

  it('relativizes only a ${configDir}-prefixed paths entry, storing root-level ../shared/* and keeping every other target as written', async () => {
    const { document } = await documentOf({ 'tsconfig.json': { compilerOptions: { paths: { '#s/*': ['${configDir}/../shared/*'], '#p/*': ['/abs/p/*'], '#r/*': ['rel/*'] } }, files: [] } }, ['tsconfig.json']);
    expect((document['options'] as { paths: unknown }).paths).toEqual({ '#s/*': ['../shared/*'], '#p/*': ['/abs/p/*'], '#r/*': ['rel/*'] });
  });

  it('answers a package-name extends that is not a member as TS6053 parse errors, not a request', async () => {
    const { document } = await documentOf({ 'tsconfig.json': { extends: '@scope/nope/tsconfig.json', files: [] } }, ['tsconfig.json']);
    expect((document['errors'] as Array<{ code: number }>).map((error) => error.code)).toContain(6053);
  });

  it('records the limits, so a job under another limit set answers a different record', async () => {
    const texts = { 'tsconfig.json': JSON.stringify({ files: [] }) };
    const calls = async (limits: TsconfigTextLimits): Promise<string> => {
      const answer = await limitedPool().tsconfig(jobOf(['tsconfig.json'], texts, ['tsconfig.json'], limits));
      if (answer.outcome !== 'parsed') throw new Error('expected parsed');
      return answer.subjects[0]?.calls ?? '';
    };
    expect(await calls(limitsOf(TIGHT_LIMITS))).not.toBe(await calls({ ...limitsOf(TIGHT_LIMITS), outputRows: limitsOf(TIGHT_LIMITS).outputRows + 1 }));
  });
});
