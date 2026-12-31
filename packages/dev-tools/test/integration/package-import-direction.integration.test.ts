/**
 * The `package-import-direction` check: a package's shipping code imports only the internal packages
 * the check's one list allows it, by specifier and by the target TypeScript resolves a reference to;
 * a workspace member the list does not name fails; an entry nothing uses fails. The repository itself
 * is held to it by `vat resources check` in the full validate tier.
 *
 * The check runs as shipped (its entry read from `vibe-agent-toolkit.config.yaml`) over a tree that
 * holds four of the packages its list names and one it does not. The packages the tree leaves out are
 * stale entries of the list there, so findings on the config file are asserted by the packages they name.
 *
 * Integration tier: it runs the built `vat`.
 */

import { describe, expect, it } from 'vitest';

import { configOfShippedChecks, expectExaminedNothing, portTempDirs, runCheck } from '../check-port-differential.js';

const CHECK = { name: 'package-import-direction', population: 'shipping' } as const;
const CONFIG = 'vibe-agent-toolkit.config.yaml';

/** One program over every package's `src`, with a `paths` alias onto the sources of `resources`. */
const TSCONFIG = {
  compilerOptions: { module: 'esnext', moduleResolution: 'bundler', noEmit: true, paths: { '@facts/*': ['./packages/resources/src/*'] } },
  include: ['packages/*/src/**/*.ts'],
};
/** A second program over the alias's file, where the same alias reaches another file of `resources`. */
const SECOND_TSCONFIG = {
  compilerOptions: { ...TSCONFIG.compilerOptions, paths: { '@facts/*': ['./packages/resources/src/again/*'] } },
  files: ['packages/utils/src/alias.ts'],
};
const ROOT_MANIFEST = {
  name: 'acme-root',
  private: true,
  workspaces: ['packages/*'],
  scripts: { typecheck: 'tsc -p tsconfig.json', 'typecheck:second': 'tsc -p tsconfig.second.json' },
};

function manifest(dir: string): Record<string, string> {
  const name = `@vibe-agent-toolkit/${dir}`;
  return { [`packages/${dir}/package.json`]: `${JSON.stringify({ name })}\n` };
}

const TREE: Readonly<Record<string, string>> = {
  [CONFIG]: configOfShippedChecks([CHECK.name]),
  'package.json': `${JSON.stringify(ROOT_MANIFEST)}\n`,
  'tsconfig.json': `${JSON.stringify(TSCONFIG)}\n`,
  'tsconfig.second.json': `${JSON.stringify(SECOND_TSCONFIG)}\n`,
  ...manifest('utils'),
  ...manifest('schema'),
  ...manifest('resources'),
  ...manifest('rag'),
  ...manifest('newcomer'),
  // Allowed, and the package's own files are never a finding.
  'packages/resources/src/index.ts': "import '@vibe-agent-toolkit/utils';\nimport './facts.js';\n",
  'packages/resources/src/facts.ts': 'export interface Fact { readonly id: string }\n',
  'packages/resources/src/again/facts.ts': 'export interface Fact { readonly id: number }\n',
  'packages/utils/src/index.ts': 'export const utils = 1;\n',
  // The specifier arm: by name, by subpath, type-only, and by a relative path both arms see (one finding).
  'packages/utils/src/by-name.ts': "export const before = 1;\nexport * from '@vibe-agent-toolkit/resources';\n",
  'packages/utils/src/by-subpath.ts': "export const load = () => import('@vibe-agent-toolkit/resources/deep');\n",
  'packages/utils/src/type-only.ts': "import type { Fact } from '@vibe-agent-toolkit/resources';\nexport type Kept = Fact;\n",
  'packages/schema/src/relative.ts': "import type { Fact } from '../../resources/src/facts.js';\nexport type Kept = Fact;\n",
  // Shipping code outside `src/`, in no program, so only the specifier arm sees it: by name and by relative path.
  'packages/utils/eslint/rule.cjs': "require('@vibe-agent-toolkit/schema');\nrequire('../../resources/src/facts.js');\n",
  // The resolved arm alone: the specifier names no package.
  'packages/utils/src/alias.ts': "import type { Fact } from '@facts/facts';\nexport type Kept = Fact;\n",
  // Named like a tool config, but shipping: only one directly in the package directory is exempt.
  'packages/utils/src/x.config.ts': "import '@vibe-agent-toolkit/resources';\n",
  // Not shipping: tests, build scripts and tool configs.
  'packages/utils/test/up.test.ts': "import '@vibe-agent-toolkit/resources';\n",
  'packages/utils/scripts/generate.ts': "import '@vibe-agent-toolkit/resources';\n",
  'packages/utils/vitest.config.ts': "import '@vibe-agent-toolkit/resources';\n",
  // `newcomer` has no entry, and imports nothing.
  'packages/newcomer/src/index.ts': 'export const newcomer = 1;\n',
};

describe('the package-import-direction check', () => {
  const tree = portTempDirs('vat-import-direction-', TREE, {});
  // The same files with no script that compiles a config, so no program.
  const uncompiled = portTempDirs('vat-import-direction-none-', { ...TREE, 'package.json': `${JSON.stringify({ ...ROOT_MANIFEST, scripts: {} })}\n` }, {});

  it('reports a forbidden import by specifier and by resolved target, a package with no entry, and a stale entry', async () => {
    const answer = await runCheck(tree.corpus, tree.cache, CHECK);

    expect(answer.runFindings).toStrictEqual([]);
    expect(answer.findings.filter((finding) => !finding.startsWith(CONFIG))).toStrictEqual([
      'packages/newcomer/package.json:?',
      'packages/schema/src/relative.ts:1',
      'packages/utils/eslint/rule.cjs:1',
      'packages/utils/eslint/rule.cjs:2',
      'packages/utils/src/alias.ts:1',
      'packages/utils/src/by-name.ts:2',
      'packages/utils/src/by-subpath.ts:1',
      'packages/utils/src/type-only.ts:1',
      'packages/utils/src/x.config.ts:1',
    ]);
    const saying = (text: string): number => answer.messages.filter((message) => message.includes(text)).length;
    expect(saying('"@facts/facts" (import), which TypeScript resolves under tsconfig.json to packages/resources/src/facts.ts')).toBe(1);
    // Stale both ways: `rag` imports nothing here, and no `cli` exists; an entry in use is quiet.
    expect(saying('lets packages/rag import packages/utils')).toBe(1);
    expect(saying('lets packages/resources import packages/schema')).toBe(1);
    expect(saying('names packages/vat-development-agents, which is not a workspace member')).toBe(1);
    expect(saying('lets packages/resources import packages/utils')).toBe(0);
    expect(saying('names packages/utils,')).toBe(0);
    expect(answer.population).toStrictEqual([
      'packages/newcomer/src/index.ts',
      'packages/resources/src/again/facts.ts',
      'packages/resources/src/facts.ts',
      'packages/resources/src/index.ts',
      'packages/schema/src/relative.ts',
      'packages/utils/eslint/rule.cjs',
      'packages/utils/src/alias.ts',
      'packages/utils/src/by-name.ts',
      'packages/utils/src/by-subpath.ts',
      'packages/utils/src/index.ts',
      'packages/utils/src/type-only.ts',
      'packages/utils/src/x.config.ts',
    ]);
    expect(answer.examined).toBe(answer.population.length);
  });

  it('examines nothing, and so fails, over a tree with no program', async () => {
    expectExaminedNothing(await runCheck(uncompiled.corpus, uncompiled.cache, CHECK));
  });
});
