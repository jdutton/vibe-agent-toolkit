/**
 * `vibe-agent-toolkit/authoring` as an adopter's compiler and Node meet it: through the package's own
 * `exports` and built output, from a package outside this workspace.
 *
 * Integration tier: it reads the build and runs the TypeScript compiler.
 */

import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, resolveFromImportMeta, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PACKAGE = resolveFromImportMeta(import.meta.url, '../..');
const MODULE_FILES = ['paired-marks.map.ts', 'types.ts', 'now-only.ts'];

const linking = symlinkCapability();
let adopter = '';

beforeAll(() => {
  adopter = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-authoring-'));
  mkdirSyncReal(safePath.join(adopter, 'node_modules'));
  if (linking !== null) createSymlink(linking, PACKAGE, safePath.join(adopter, 'node_modules/vibe-agent-toolkit'), 'junction');
  writeFileSync(safePath.join(adopter, 'package.json'), '{ "name": "acme", "private": true, "type": "module" }\n');
  for (const name of MODULE_FILES) cpSync(safePath.join(PACKAGE, 'test/modules', name), safePath.join(adopter, name));
});

afterAll(() => {
  rmSync(adopter, { recursive: true, force: true });
});

describe.skipIf(linking === null)('vibe-agent-toolkit/authoring', () => {
  // Library declarations are checked too: a type the package cannot reach is then an error, not a silent `any`.
  it('compiles a map, and refuses what the types refuse, from a package linked to this one', () => {
    const program = ts.createProgram(MODULE_FILES.map((name) => safePath.join(adopter, name)), {
      strict: true, noEmit: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, skipLibCheck: false, types: [],
      target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    });
    expect(ts.getPreEmitDiagnostics(program).map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, ' '))).toStrictEqual([]);
  });

  it('is found by Node, beside the manifest the launcher looks for, and offers one function', async () => {
    const require = createRequire(safePath.join(adopter, 'package.json'));
    const authoring: unknown = await import(pathToFileURL(require.resolve('vibe-agent-toolkit/authoring')).href);

    expect(Object.keys(authoring as object)).toStrictEqual(['defineMap']);
    expect(require('vibe-agent-toolkit/package.json')).toMatchObject({ name: 'vibe-agent-toolkit' });
    expect(() => require.resolve('vibe-agent-toolkit/bin/vat')).toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }));
  });
});
