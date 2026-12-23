/**
 * The editor plugin set up as the README says, in the TypeScript server an editor runs. The server answers each
 * request by its number, so the test waits for answers and never for a time.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

const PACKAGE = '@vibe-agent-toolkit/resource-compiler';
const CODE = "import Core from 'prompts/core.md';\nexport const text = Core.fragments.second;\n";
const MARKDOWN = '# Core\n\n## First\n\nOne.\n\n## Second\n\nTwo.\n';
const DECLARATION = 'declare const core: { readonly fragments: { readonly first: string; readonly second: string } };\nexport default core;\n';

const capability = symlinkCapability();
const scratch = tempDirTracker('tsserver-plugin-');
let server: ChildProcessWithoutNullStreams | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running?.exitCode === null) {
    const closed = new Promise((resolve) => { running.once('close', resolve); });
    running.kill('SIGKILL');
    await closed;
  }
  scratch.cleanupAll();
});

interface Definition { file: string; start: { line: number } }

/** The server's answer to `command`: it prints each message on a line of its own, among others we did not ask for. */
function ask(running: ChildProcessWithoutNullStreams, seq: number, command: string, given: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let printed = '';
    const listen = (chunk: string): void => {
      printed += chunk;
      const answer = printed.split('\n').filter((line) => line.endsWith('}') || line.endsWith('}\r'))
        .map((line) => JSON.parse(line) as { request_seq?: number; body?: unknown }).find((message) => message.request_seq === seq);
      if (answer === undefined) return;
      running.stdout.off('data', listen);
      resolve(answer.body);
    };
    running.stdout.on('data', listen);
    running.once('close', () => { reject(new Error(`the server ended: ${printed}`)); });
    running.stdin.write(`${JSON.stringify({ seq, type: 'request', command, arguments: given })}\n`);
  });
}

describe.skipIf(capability === null)('the editor plugin, named in tsconfig.json', () => {
  it.each(['definition', 'definitionAndBoundSpan'])('answers %s with the document, not its declaration', async (command) => {
    if (capability === null) throw new Error('skipped without links');
    const root = scratch.create();
    plantFiles(root, {
      'index.ts': CODE,
      'node_modules/prompts/core.md': MARKDOWN,
      'node_modules/prompts/core.md.d.ts': DECLARATION,
      'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', types: [], plugins: [{ name: `${PACKAGE}/language-service` }] }, files: ['index.ts'] }),
    });
    mkdirSyncReal(safePath.join(root, 'node_modules/@vibe-agent-toolkit'), { recursive: true });
    createSymlink(capability, safePath.join(import.meta.dirname, '../..'), safePath.join(root, 'node_modules', PACKAGE), 'dir');

    const tsserver = createRequire(import.meta.url).resolve('typescript/lib/tsserver.js');
    // Where an editor tells the server to look for plugins: the project's own node_modules.
    const running = spawn(NODE_EXECUTABLE, [tsserver, '--disableAutomaticTypingAcquisition', '--pluginProbeLocations', root], { cwd: root });
    server = running;
    running.stdout.setEncoding('utf-8');
    running.stderr.resume();

    const file = safePath.join(root, 'index.ts');
    running.stdin.write(`${JSON.stringify({ seq: 1, type: 'request', command: 'open', arguments: { file } })}\n`);
    const definitionsAt = async (seq: number, line: number, text: string): Promise<Definition[]> => {
      const body = await ask(running, seq, command, { file, line, offset: (CODE.split('\n')[line - 1] ?? '').indexOf(text) + 1 });
      return Array.isArray(body) ? body as Definition[] : (body as { definitions: Definition[] }).definitions;
    };

    const document = safePath.join(root, 'node_modules/prompts/core.md');
    expect(await definitionsAt(2, 1, 'prompts/core.md')).toMatchObject([{ file: document, start: { line: 1 } }]);
    expect(await definitionsAt(3, 2, 'second')).toMatchObject([{ file: document, start: { line: 7 } }]);
  });
});
