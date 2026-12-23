/**
 * The editor plugin set up as the README says, in the TypeScript server an editor runs. The server answers each
 * request by its number, so the test waits for answers and never for a time.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createInterface, type Interface } from 'node:readline';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PACKAGE = '@vibe-agent-toolkit/resource-compiler';
const PACKAGE_DIR = safePath.join(import.meta.dirname, '../..');
const LINES = [
  "import Core from 'prompts/core.md';",
  "import * as Whole from 'prompts/core.md';",
  "import Mapped from 'mapped/core.md';",
  'const plain = 1;',
  'const shadowed = (Core: { fragments: { other: string } }): string => Core.fragments.other;',
  'export const text = [shadowed, Core.fragments.second, Whole.fragments.second, Mapped.fragments.first, plain];',
];
const FRAGMENTS = '{ readonly first: string; readonly second: string }';
const DECLARATION = `export declare const fragments: ${FRAGMENTS};\ndeclare const core: { readonly fragments: ${FRAGMENTS} };\nexport default core;\n`;
const DEFINITION_REQUESTS = ['definition', 'definitionAndBoundSpan'];

interface Definition { file: string; start: { line: number } }

const capability = symlinkCapability();
const scratch = tempDirTracker('tsserver-plugin-');
let root = '';
let server: ChildProcessWithoutNullStreams;
let printed: Interface;
let asked = 0;

/** What an install of the package holds: what its `files` list, and nothing else of it. Its directories are links, so its own dependencies are found. */
function install(into: string): void {
  if (capability === null) throw new Error('skipped without links');
  mkdirSyncReal(into, { recursive: true });
  const { files } = JSON.parse(readFileSync(safePath.join(PACKAGE_DIR, 'package.json'), 'utf-8')) as { files: string[] };
  for (const name of ['package.json', ...files]) {
    const [from, to] = [safePath.join(PACKAGE_DIR, name), safePath.join(into, name)];
    if (statSync(from).isDirectory()) createSymlink(capability, from, to, 'dir');
    else copyFileSync(from, to);
  }
}

/**
 * TypeScript's server in the project, as an editor uses it: a copy, since a linked one looks for plugins beside the file
 * it links to, and would find this repository's own package.
 */
function installServer(): string {
  const from = safePath.join(PACKAGE_DIR, '../../node_modules/typescript/lib');
  const to = safePath.join(root, 'node_modules/typescript/lib');
  mkdirSyncReal(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (['tsserver.js', '_tsserver.js', 'typescript.js'].includes(name) || /^lib\..*\.d\.ts$/.test(name)) copyFileSync(safePath.join(from, name), safePath.join(to, name));
  }
  return safePath.join(to, 'tsserver.js');
}

function send(command: string, given: object): number {
  asked += 1;
  server.stdin.write(`${JSON.stringify({ seq: asked, type: 'request', command, arguments: { file: safePath.join(root, 'index.ts'), ...given } })}\n`);
  return asked;
}

/** The server's answer: it prints each message on a line of its own, among others we did not ask for. */
function ask(command: string, given: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ended = (): void => { reject(new Error('the server ended')); };
    const seq = send(command, given);
    const listen = (line: string): void => {
      const message = line.startsWith('{') ? JSON.parse(line) as { request_seq?: number; body?: unknown } : undefined;
      if (message?.request_seq !== seq) return;
      printed.off('line', listen);
      server.off('close', ended);
      resolve(message.body);
    };
    printed.on('line', listen);
    server.once('close', ended);
  });
}

/** Where `text` is first found in the file, `into` characters further. */
function at(text: string, into = 0): { line: number; offset: number } {
  const line = LINES.findIndex((one) => one.includes(text));
  return { line: line + 1, offset: (LINES[line] ?? '').indexOf(text) + 1 + into };
}

async function definitions(command: string, where: object): Promise<Definition[]> {
  const body = await ask(command, where);
  return Array.isArray(body) ? body as Definition[] : (body as { definitions: Definition[] }).definitions;
}

describe.skipIf(capability === null)('the editor plugin, named in tsconfig.json', () => {
  beforeAll(() => {
    root = scratch.create();
    plantFiles(root, {
      'index.ts': LINES.join('\n'),
      'node_modules/prompts/core.md': '# Core\n\n## First\n\nOne.\n\n## Second\n\nTwo.\n',
      'node_modules/prompts/core.md.d.ts': DECLARATION,
      'node_modules/mapped/package.json': JSON.stringify({ name: 'mapped', exports: { './core.md': { types: './dist/core.md.d.ts', default: './dist/core.md.js' } } }),
      'node_modules/mapped/dist/core.md.d.ts': DECLARATION,
      'node_modules/mapped/dist/core.md.js': '',
      'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', types: [], plugins: [{ name: `${PACKAGE}/language-service` }] }, files: ['index.ts'] }),
    });
    install(safePath.join(root, 'node_modules', PACKAGE));
    server = spawn(NODE_EXECUTABLE, [installServer(), '--disableAutomaticTypingAcquisition'], { cwd: root });
    server.stderr.resume();
    printed = createInterface({ input: server.stdout });
    send('open', {});
  });

  afterAll(async () => {
    if (server.exitCode === null) {
      const closed = new Promise((resolve) => { server.once('close', resolve); });
      server.kill('SIGKILL');
      await closed;
    }
    scratch.cleanupAll();
  });

  it.each(DEFINITION_REQUESTS)('answers %s with the document, not its declaration', async (command) => {
    const document = safePath.join(root, 'node_modules/prompts/core.md');
    expect(await definitions(command, at('prompts/core.md'))).toMatchObject([{ file: document, start: { line: 1 } }]);
    for (const name of ['Core.fragments.', 'Whole.fragments.']) {
      expect(await definitions(command, at(`${name}second`, name.length)), name).toMatchObject([{ file: document, start: { line: 7 } }]);
    }
  });

  it.each(DEFINITION_REQUESTS)('leaves %s of what is no document to TypeScript', async (command) => {
    expect(await definitions(command, at(', plain', 2))).toMatchObject([{ file: safePath.join(root, 'index.ts'), start: { line: 4 } }]);
    expect(await definitions(command, at('mapped/core.md'))).toMatchObject([{ file: safePath.join(root, 'node_modules/mapped/dist/core.md.d.ts') }]);
  });

  it('shows the text of a fragment under the cursor, and what TypeScript says of anything else', async () => {
    expect(JSON.stringify(await ask('quickinfo', at('Core.fragments.second', 15)))).toContain('Two.');
    expect(await ask('quickinfo', at('Mapped.fragments.', 17))).toMatchObject({ displayString: '(property) first: string' });
    expect(await ask('quickinfo', at(', plain', 2))).toMatchObject({ displayString: 'const plain: 1' });
  });

  it.each(['Core.fragments.', 'Whole.fragments.'])('offers each fragment of %s once', async (name) => {
    const { entries } = await ask('completionInfo', at(`${name}second`, name.length)) as { entries: { name: string }[] };
    expect(entries.map((entry) => entry.name).filter((entry) => ['first', 'second'].includes(entry))).toEqual(['first', 'second']);
  });

  it('finds nothing wrong with an import its package maps to a module, nor with a parameter of the same name as an import', async () => {
    expect(await ask('semanticDiagnosticsSync', {})).toEqual([]);
  });
});
