/**
 * What start-up needs from the install around it. A command that runs a project's own install needs
 * no package manifest, and the CLI that does run needs its own; a missing dependency ends with 2.
 *
 * Each manifest case runs a COPY of the built CLI, so its manifest can be broken. Broken here means a
 * directory stands in its place: Node starts the entry as if there were no manifest, on every
 * platform, and VAT's own read of it is refused. A manifest that is not JSON would prove nothing:
 * Node refuses to start a module beside one.
 */

import type { SpawnSyncReturns } from 'node:child_process';
import { createRequire } from 'node:module';

import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, it } from 'vitest';

import { describe, expect, fs, getMonorepoRoot, safePath, spawnSync } from './test-common.js';
import { createTestTempDir } from './test-helpers/index.js';

const PACKAGES = safePath.join(getMonorepoRoot(import.meta.url), 'packages');
const CLI_NAME = '@vibe-agent-toolkit/cli';
const LOCAL_RAN = 'the local install ran';

/**
 * Put what `workspacePackage` depends on into `nodeModules`, each package linked to its real directory and one
 * already there left alone. A link to a whole `node_modules` is not enough: on Windows a package inside is itself a link,
 * which need not hold from elsewhere.
 */
function linkDependencies(workspacePackage: string, nodeModules: string): void {
  const manifest = safePath.join(PACKAGES, workspacePackage, 'package.json');
  const { dependencies } = JSON.parse(fs.readFileSync(manifest, 'utf-8')) as { readonly dependencies: Readonly<Record<string, string>> };
  for (const name of Object.keys(dependencies)) {
    const installed = (createRequire(manifest).resolve.paths(name) ?? []).map((dir) => safePath.join(dir, name)).find((dir) => fs.existsSync(dir));
    if (installed === undefined) throw new Error(`${name} is not installed for ${manifest}`);
    const link = safePath.join(nodeModules, name);
    if (fs.existsSync(link)) continue;
    fs.mkdirSync(safePath.join(link, '..'), { recursive: true });
    fs.symlinkSync(fs.realpathSync(installed), link, 'junction');
  }
}

describe('manifests at start-up (system test)', () => {
  let root: string;
  let cli: string;
  let project: string;
  let outside: string;

  const write = (path: string, content: string): void => {
    fs.mkdirSync(safePath.join(path, '..'), { recursive: true });
    fs.writeFileSync(path, content);
  };

  const run = (entry: string, cwd: string, env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> =>
    spawnSync(NODE_EXECUTABLE, [entry, '--version'], {
      encoding: 'utf-8',
      cwd,
      env: { ...process.env, VAT_BIN: '', VAT_ROOT_DIR: '', VAT_TEST_ROOT: '', VAT_DEBUG: '', ...env },
    });

  beforeAll(() => {
    root = createTestTempDir('vat-start-up-manifests-');
    cli = safePath.join(root, 'cli');
    fs.cpSync(safePath.join(PACKAGES, 'cli/dist'), safePath.join(cli, 'dist'), { recursive: true });
    linkDependencies('cli', safePath.join(cli, 'node_modules'));
    fs.mkdirSync(safePath.join(cli, 'package.json'));

    outside = safePath.join(root, 'outside');
    fs.mkdirSync(outside);

    project = safePath.join(root, 'project');
    write(safePath.join(project, 'package.json'), '{"name":"adopter"}');
    const local = safePath.join(project, 'node_modules', CLI_NAME);
    write(safePath.join(local, 'package.json'), JSON.stringify({ name: CLI_NAME, version: '0.0.1', type: 'module' }));
    write(safePath.join(local, 'dist/bin.js'), `console.log(${JSON.stringify(LOCAL_RAN)}, JSON.stringify(process.env.PATH));\n`);
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs a local install whatever the manifest of the vat that was started looks like', () => {
    const result = run(safePath.join(cli, 'dist/bin/vat.js'), project);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(LOCAL_RAN);
    expect(result.status).toBe(0);
  });

  it('says so when VAT_DEBUG asks for the versions and that manifest cannot be read, and runs it all the same', () => {
    const result = run(safePath.join(cli, 'dist/bin/vat.js'), project, { VAT_DEBUG: '1' });
    expect(result.stderr).toMatch(/Global version: unreadable: .*EISDIR/);
    expect(result.stderr).toContain('Local version: 0.0.1');
    expect(result.stdout).toContain(LOCAL_RAN);
    expect(result.status).toBe(0);
  });

  // Windows spells the variable `Path`: a copy that lost it would leave the child finding no program.
  it('hands the child the same PATH, however this host spells it', () => {
    const result = run(safePath.join(PACKAGES, 'cli/dist/bin/vat.js'), project);
    expect(result.stdout).toContain(`${LOCAL_RAN} ${JSON.stringify(process.env['PATH'])}`);
  });

  it('ends with 2 when the manifest of the CLI that runs cannot be read', () => {
    const result = run(safePath.join(cli, 'dist/bin.js'), outside);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('EISDIR');
    expect(result.status).toBe(2);
  });

  // Node ends a failed static import with 1, which CI reads as findings; an install that lost a package is not a verdict.
  describe('an install that lost a package', () => {
    const LOADED_AT_START = [
      ['schema', safePath.join(PACKAGES, 'schema/dist')],
      ['utils', safePath.join(PACKAGES, 'utils/dist')],
      ['cli', safePath.join(PACKAGES, 'cli/dist')],
    ] as const;
    let nodeModules: string;

    beforeAll(() => {
      nodeModules = safePath.join(root, 'flat/node_modules');
      // Copies, so that Node looks for their dependencies here and not in this workspace.
      for (const [name, built] of LOADED_AT_START) {
        const copy = safePath.join(nodeModules, '@vibe-agent-toolkit', name);
        fs.cpSync(built, safePath.join(copy, 'dist'), { recursive: true });
        fs.copyFileSync(safePath.join(PACKAGES, name, 'package.json'), safePath.join(copy, 'package.json'));
      }
      for (const [name] of LOADED_AT_START) linkDependencies(name, nodeModules);
      const umbrella = safePath.join(nodeModules, 'vibe-agent-toolkit');
      fs.cpSync(safePath.join(PACKAGES, 'vibe-agent-toolkit/bin'), safePath.join(umbrella, 'bin'), { recursive: true });
      fs.copyFileSync(safePath.join(PACKAGES, 'vibe-agent-toolkit/package.json'), safePath.join(umbrella, 'package.json'));
    });

    describe.each([
      ['the cli', '@vibe-agent-toolkit/cli/dist/bin/vat.js'],
      ['the umbrella', 'vibe-agent-toolkit/bin/vat'],
    ])('started by %s', (_name, wrapper) => {
      it('runs while it is whole', () => {
        const result = run(safePath.join(nodeModules, wrapper), outside);
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
      });

      // `which` is the wrapper's own dependency; the CLI it starts loads the others.
      it.each(['yaml', 'zod', 'commander', 'which'])('ends with 2 and names %s', (missing) => {
        const installed = safePath.join(nodeModules, missing);
        const away = safePath.join(root, `away-${missing}`);
        fs.renameSync(installed, away);
        try {
          const result = run(safePath.join(nodeModules, wrapper), outside);
          expect(result.stderr).toContain(`Cannot find package '${missing}'`);
          expect(result.stdout).toBe('');
          expect(result.status).toBe(2);
        } finally {
          fs.renameSync(away, installed);
        }
      });
    });
  });

  describe('the umbrella package', () => {
    const umbrellaWith = (name: string, ...dependencies: string[]): string => {
      const umbrella = safePath.join(root, name);
      fs.cpSync(safePath.join(PACKAGES, 'vibe-agent-toolkit/bin'), safePath.join(umbrella, 'bin'), { recursive: true });
      fs.copyFileSync(safePath.join(PACKAGES, 'vibe-agent-toolkit/package.json'), safePath.join(umbrella, 'package.json'));
      fs.mkdirSync(safePath.join(umbrella, 'node_modules/@vibe-agent-toolkit'), { recursive: true });
      for (const dependency of dependencies) {
        fs.symlinkSync(safePath.join(PACKAGES, dependency), safePath.join(umbrella, 'node_modules/@vibe-agent-toolkit', dependency), 'junction');
      }
      return safePath.join(umbrella, 'bin/vat');
    };

    it('runs the cli it depends on', () => {
      const result = run(umbrellaWith('whole', 'schema', 'cli'), outside);
      expect(result.stderr).toBe('');
      expect(result.stdout).toMatch(/^\d+\.\d+\.\d+/);
      expect(result.status).toBe(0);
    });

    it('ends with 2 when that cli is not installed', () => {
      const result = run(umbrellaWith('without-cli', 'schema'), outside);
      expect(result.stderr).toContain(CLI_NAME);
      expect(result.status).toBe(2);
    });
  });
});
