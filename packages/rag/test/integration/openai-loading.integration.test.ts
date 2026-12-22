/**
 * How OpenAIEmbeddingProvider loads its optional `openai` package under real Node.
 *
 * Each case runs the built provider in a Node child process, from a project whose only `openai` is
 * a stub (or none), because Vitest supplies a `require` that a plain ES module does not have. No
 * case reaches the network.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BUILT_PROVIDER = safePath.resolve(import.meta.dirname, '../../dist/embedding-providers/openai-embedding-provider.js');
const UTILS_PACKAGE = safePath.resolve(import.meta.dirname, '../../../utils');
const NOT_INSTALLED = 'OpenAI SDK not installed';

const WORKING_SDK = `export class OpenAI {
  constructor({ apiKey }) { this.apiKey = apiKey; }
  embeddings = { create: async ({ input }) => ({ data: [input].flat().map((text) => ({ embedding: [text.length, this.apiKey.length] })) }) };
}`;

/** Prints what one embed and one batch gave, or the error the provider threw. */
const DRIVER = `import { OpenAIEmbeddingProvider } from './provider.js';
try {
  const provider = new OpenAIEmbeddingProvider({ apiKey: 'key' });
  const one = await provider.embed('hello');
  const batch = await provider.embedBatch(['a', 'bb']);
  console.log(JSON.stringify({ one, batch }));
} catch (error) {
  console.log(JSON.stringify({ message: error.message }));
}`;

const capability = symlinkCapability();

describe.skipIf(capability === null)('OpenAIEmbeddingProvider under Node', () => {
  let project: string;

  beforeEach(() => {
    if (capability === null) return;
    project = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-openai-load-'));
    const scope = safePath.join(project, 'node_modules', '@vibe-agent-toolkit');
    mkdirSyncReal(scope, { recursive: true });
    createSymlink(capability, UTILS_PACKAGE, safePath.join(scope, 'utils'), 'junction');
    writeFileSync(safePath.join(project, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(safePath.join(project, 'driver.js'), DRIVER);
    copyFileSync(BUILT_PROVIDER, safePath.join(project, 'provider.js'));
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  /** Install a stub `openai` whose entry holds `source`, or names a file that is not there. */
  function installOpenai(source: string | null): void {
    const dir = safePath.join(project, 'node_modules', 'openai');
    mkdirSyncReal(dir);
    writeFileSync(safePath.join(dir, 'package.json'), JSON.stringify({ name: 'openai', type: 'module', exports: './index.js' }));
    if (source !== null) writeFileSync(safePath.join(dir, 'index.js'), source);
  }

  function runDriver(): unknown {
    const { stdout, stderr } = spawnSync(NODE_EXECUTABLE, ['driver.js'], { cwd: project, encoding: 'utf-8' });
    expect(stderr).toBe('');
    return JSON.parse(stdout);
  }

  it('embeds through an installed openai package', () => {
    installOpenai(WORKING_SDK);

    expect(runDriver()).toEqual({ one: [5, 3], batch: [[1, 3], [2, 3]] });
  });

  it('says openai is not installed when it is the missing package', () => {
    expect(runDriver()).toEqual({ message: `${NOT_INSTALLED}. Install with: bun add openai` });
  });

  it.each([
    ['a package openai itself needs is missing', `import 'openai-needs-this';\n${WORKING_SDK}`, 'openai-needs-this'],
    ['its entry file is missing', null, 'index.js'],
    ['its module throws while loading', "throw new Error('broken at load');", 'broken at load'],
    ['its client constructor throws', "export class OpenAI { constructor() { throw new Error('bad key'); } }", 'bad key'],
  ])('surfaces the cause when %s', (_label, source, cause) => {
    installOpenai(source);

    const { message } = runDriver() as { message: string };
    expect(message).toContain(cause);
    expect(message).not.toContain(NOT_INSTALLED);
  });
});
