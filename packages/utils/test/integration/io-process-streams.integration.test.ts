/**
 * What the process primitives do to a process of its own, from the built package: its standard input
 * and output, its threads and its current directory. Each needs a real child: the runner's are its own.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { canonicalPath } from '../../src/io.js';
import { safePath } from '../../src/path-core.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';

const built = (name: string): string => pathToFileURL(safePath.resolve(import.meta.dirname, '../../dist', name)).href;

const IMPORTS = `
  import { REPORT_OUTPUT, STANDARD_OUTPUT, startWorker, whenStandardInputEnds, writeOutput } from ${JSON.stringify(built('process.js'))};
  import { changeDirectory } from ${JSON.stringify(built('io.js'))};
  import { readWorkCounters } from ${JSON.stringify(built('index.js'))};
  const moved = () => Object.fromEntries(Object.entries(readWorkCounters()).filter(([, n]) => n !== 0));`;

const scratch = tempDirTracker('io-process-streams-');
let child: ChildProcess | undefined;

afterEach(() => {
  // One that did not end by itself is what a failure here looks like.
  child?.kill('SIGKILL');
  scratch.cleanupAll();
});

interface Started {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Its report's pipe. */
  readonly report: Readable;
  /** Its exit code. */
  readonly ended: Promise<unknown>;
}

function run(script: string): Started {
  const started = spawn(process.execPath, ['--input-type=module', '-e', `${IMPORTS}\n${script}`], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: 20_000 });
  child = started;
  const [stdin, stdout, stderr] = started.stdio;
  const report = started.stdio[3] as Readable;
  return { stdin, stdout, stderr, report, ended: once(started, 'exit').then(([code]) => code as unknown) };
}

describe('whenStandardInputEnds', () => {
  /** Says so each time it is called, and lets the process end two turns after its standard input closed. */
  const LISTEN = `
    const alive = setInterval(() => undefined, 1000);
    whenStandardInputEnds(() => console.log('ended'));
    process.stdin.on('close', () => setImmediate(() => setImmediate(() => clearInterval(alive))));`;

  it('calls once when it ends, past whatever arrived first', async () => {
    const { stdin, stdout, ended } = run(LISTEN);
    // More than any pipe holds: the end is reached only if all of it is taken.
    stdin.end(Buffer.alloc(1024 * 1024));
    expect([await text(stdout), await ended]).toEqual(['ended\n', 0]);
  });

  it.each([
    ['closes with no end', 'process.stdin.destroy();'],
    ['cannot be read', "process.stdin.destroy(new Error('refused'));"],
  ])('calls once when it %s', async (_how, sever) => {
    const { stdout, ended } = run(`${LISTEN}\n${sever}`);
    expect([await text(stdout), await ended]).toEqual(['ended\n', 0]);
  });

  it('never keeps the process alive while it stays open', async () => {
    const { stdout, ended } = run("whenStandardInputEnds(() => console.log('ended'));");
    expect([await text(stdout), await ended]).toEqual(['', 0]);
  });
});

describe('writeOutput', () => {
  it.each([
    ['STANDARD_OUTPUT', 'stdout', 'report'],
    ['REPORT_OUTPUT', 'report', 'stdout'],
  ] as const)('hands a slow reader of %s every byte before an exit, and counts one document', async (name, written, other) => {
    const { stderr, ended, ...outputs } = run(String.raw`
      process.stdout;
      process.stderr.write('writing\n');
      writeOutput(${name}, Buffer.from('0123456789abcdef'.repeat(65536)));
      process.stderr.write(JSON.stringify(moved()));
      process.exit(0);`);
    // Nothing is read until the child has begun, so its first writes fill the pipe.
    const [first] = (await once(stderr, 'data')) as [Buffer];
    const [output, nothing, rest, code] = await Promise.all([text(outputs[written]), text(outputs[other]), text(stderr), ended]);
    expect(output).toBe('0123456789abcdef'.repeat(65_536));
    expect(nothing).toBe('');
    expect([`${String(first)}${rest}`, code]).toEqual(['writing\n{"io.process.outputs":1}', 0]);
  });
});

describe('startWorker', () => {
  const threadModule = (): string => {
    const path = safePath.join(scratch.create(), 'thread.mjs');
    writeFileSync(path, "import { parentPort, workerData } from 'node:worker_threads'; parentPort.postMessage(workerData + 1);");
    return path;
  };

  it('refuses source text, which would run uncounted, and starts nothing', async () => {
    const { stdout, ended } = run(`
      try { startWorker('process.exit(3)', { eval: true }); } catch (error) { console.log(JSON.stringify([error.name, error.message, moved()])); }`);
    expect(JSON.parse(await text(stdout))).toEqual(['TypeError', expect.stringContaining('eval'), {}]);
    expect(await ended).toBe(0);
  });

  it('starts a thread with its data, and counts it at no place', async () => {
    const { stdout, ended } = run(`
      const worker = startWorker(${JSON.stringify(threadModule())}, { execArgv: [], workerData: 41 });
      worker.on('message', (answer) => console.log(JSON.stringify([answer, moved()])));`);
    expect(JSON.parse(await text(stdout))).toEqual([42, { 'io.process.threads': 1 }]);
    expect(await ended).toBe(0);
  });
});

describe('changeDirectory', () => {
  it('moves the process, and throws what Node throws for a directory that is not there', async () => {
    const to = scratch.create();
    const { stdout, ended } = run(`
      changeDirectory(${JSON.stringify(to)});
      const at = process.cwd();
      try { changeDirectory(${JSON.stringify(safePath.join(to, 'absent'))}); } catch (error) { console.log(JSON.stringify([at, error.code, moved()])); }`);
    const [at, ...others] = JSON.parse(await text(stdout)) as [string, ...unknown[]];
    expect(canonicalPath(at, at)).toBe(canonicalPath(to, to));
    expect(others).toEqual(['ENOENT', {}]);
    expect(await ended).toBe(0);
  });
});
