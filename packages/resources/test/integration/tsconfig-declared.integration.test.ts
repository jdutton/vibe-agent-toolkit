/**
 * `resources.typescript.configs` against a real disk, where the spelling is the claim: only the
 * analysis root and the config file's directory are compared by real path; the rest of an entry is
 * kept as written, as a `tsc -p` argument is. So a root reached through a link joins, a committed
 * link is read by its own name, an entry through a `node_modules` link stays under `node_modules`,
 * and a case-only misspelling names no git content on any volume, as it does in the invoked lane.
 * Over the stored-reduce corpus's runner (`runStage`): the in-memory tree, the real data stage, git
 * content and the demand, relocated onto a real temp directory that holds the links. Joining, the
 * refusals, their order, and serving warm are unit tests (`projection-tsconfig-step.test.ts`,
 * `stored-reduce.test.ts`).
 */

// First, before any module of src/: the corpus installs its `vi.mock` seams, which bind only the modules imported after it.
import '../helpers/stored-reduce-corpus.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TsconfigRows } from '../../src/projection/tsconfig-step.js';
import { json, runStage, type Files, type RunResult } from '../helpers/stored-reduce-corpus.js';

const NODENEXT = { module: 'nodenext', moduleResolution: 'nodenext' } as const;
const NO_EMIT = { ...NODENEXT, noEmit: true } as const;
const APP = 'packages/app/tsconfig.json';
const LIB = 'packages/lib/tsconfig.build.json';
const REF = 'packages/ref/tsconfig.json';
const DECLARED_LIB = `./${LIB}`;

/**
 * A workspace: an app the root script compiles (`tsc -p` of the app unless `build` is given), a
 * library whose build config (referencing `ref`) no script names, and the project config declaring
 * `configs`.
 */
function tree(configs: readonly string[], extra: Files = {}, build = `tsc -p ${APP}`): Files {
  return {
    'package.json': json({ name: 'root', private: true, packageManager: 'yarn@4.1.0', workspaces: ['packages/*'], scripts: { build } }),
    'vibe-agent-toolkit.config.yaml': json({ resources: { typescript: { configs } } }),
    'packages/app/package.json': json({ name: '@acme/app', private: true }),
    'packages/lib/package.json': json({ name: '@acme/lib', private: true }),
    [APP]: json({ compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
    'packages/app/src/index.ts': 'export const app = 1;\n',
    [LIB]: json({ compilerOptions: NO_EMIT, files: ['src/index.ts'], references: [{ path: '../ref' }] }),
    'packages/lib/src/index.ts': 'export const lib = 1;\n',
    [REF]: json({ compilerOptions: { ...NODENEXT, composite: true, outDir: 'dist', rootDir: 'src' }, files: ['src/r.ts'] }),
    'packages/ref/src/r.ts': 'export const r = 1;\n',
    ...extra,
  };
}

/** @returns The tsconfig rows a run published, failing on a refusal */
function tsconfigRows(result: RunResult): TsconfigRows {
  const rows = result.rows.tsconfig as TsconfigRows | { refused: string; message: string };
  if ('refused' in rows) throw new Error(`refused ${rows.refused}: ${rows.message}`);
  return rows;
}

/** @returns The configs of a run's `tsconfig_configs` rows */
function configsOf(result: RunResult): string[] {
  return tsconfigRows(result).configs.map((row) => row.path);
}

/** @returns The code a run's tsconfig family refused with */
function refusalOf(result: RunResult): { readonly refused?: string } {
  return result.rows.tsconfig as { refused?: string };
}

/** @returns One tsconfig-only run, store off */
function cold(files: Files, options: Partial<Parameters<typeof runStage>[0]> = {}): Promise<RunResult> {
  return runStage({ files, demand: 'tsconfig', store: undefined, ...options });
}

describe('a declared entry\'s spelling on a real disk', () => {
  let scratch: string;
  let real: string;
  beforeAll(() => {
    scratch = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-declared-spelling-'));
    real = safePath.join(scratch, 'real');
    mkdirSyncReal(safePath.join(real, 'packages', 'lib'), { recursive: true });
    mkdirSyncReal(safePath.join(real, 'node_modules', '@acme'), { recursive: true });
    // On disk only for the link targets and the case probe: the run reads the in-memory tree.
    writeFileSync(safePath.join(real, LIB), '{}\n');
  });
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('a root and a config directory spelled through a link the test made join, either way round', async (context) => {
    const capability = symlinkCapability();
    if (capability === null) {
      context.skip('this host cannot create a directory link');
      return;
    }
    const link = safePath.join(scratch, 'link');
    createSymlink(capability, real, link, 'junction');
    const files = tree([DECLARED_LIB]);
    expect(configsOf(await cold(files, { rootPath: real, configDir: link }))).toEqual([APP, LIB, REF]);
    expect(configsOf(await cold(files, { rootPath: link, configDir: real }))).toEqual([APP, LIB, REF]);
  });

  it('an entry naming a committed link to a config is read by its own name, never as the config the link names', async (context) => {
    const capability = symlinkCapability();
    if (capability === null) {
      context.skip('this host cannot create a file link');
      return;
    }
    const alias = 'packages/lib/tsconfig.alias.json';
    createSymlink(capability, 'tsconfig.build.json', safePath.join(real, alias), 'file');
    // The committed link is listed; its text (here the in-memory tree's) is what the walk reads.
    const result = await cold(tree([`./${alias}`], { [alias]: json({ compilerOptions: NO_EMIT, files: ['src/index.ts'] }) }), { rootPath: real });
    expect(configsOf(result)).toEqual([APP, alias]);
  });

  it('an entry through a node_modules link to a workspace member stays under node_modules: TSCONFIG_DECLARED_MISSING', async (context) => {
    const capability = symlinkCapability();
    if (capability === null) {
      context.skip('this host cannot create a directory link');
      return;
    }
    createSymlink(capability, safePath.join(real, 'packages', 'lib'), safePath.join(real, 'node_modules', '@acme', 'lib'), 'junction');
    const result = await cold(tree(['./node_modules/@acme/lib/tsconfig.build.json']), { rootPath: real });
    expect(refusalOf(result)).toMatchObject({ refused: 'TSCONFIG_DECLARED_MISSING' });
  });

  it('a case-only misspelling of an existing config misses on every volume, as the same `tsc -p` argument does', async () => {
    const misspelled = 'PACKAGES/lib/TSCONFIG.build.json';
    expect(refusalOf(await cold(tree([`./${misspelled}`]), { rootPath: real }))).toMatchObject({ refused: 'TSCONFIG_DECLARED_MISSING' });
    // The invoked lane: the script's project is not git content, so it names no config (a condition, not a refusal).
    const invoked = tsconfigRows(await cold(tree([], {}, `tsc -p ${misspelled}`), { rootPath: real }));
    expect(invoked.invocations.map((row) => row.config)).toEqual([null]);
    expect(invoked.conditions.map((row) => row.code)).toEqual(['TSCONFIG_INVOKED_MISSING']);
  });
});
