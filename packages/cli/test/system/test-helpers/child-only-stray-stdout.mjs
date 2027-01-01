/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): a supervised CHILD writes lines that are
 * no part of its report to its stdout, as it starts and again as it ends. Each time its own code
 * writes one, native code one (V8's own print, which no JavaScript sees), and a process it starts one:
 * `stray <code|native|process> <first|last>`.
 *
 * Acts only in the process whose argv carries `--supervised-by` (the supervised child). VAT's source
 * gains no knob for this.
 */
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInThisContext } from 'node:vm';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.argv.includes('--supervised-by')) {
  const printNatively = (text) => {
    setFlagsFromString('--allow-natives-syntax');
    // eslint-disable-next-line sonarjs/code-eval -- the text is this file's own; V8's print has no other caller
    runInThisContext(`%GlobalPrint(${JSON.stringify(text)})`);
    setFlagsFromString('--no-allow-natives-syntax');
  };
  const write = (when) => {
    writeSync(1, `stray code ${when}\n`);
    printNatively(`stray native ${when}\n`);
    spawnSync(process.execPath, ['-e', `console.log('stray process ${when}')`], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, NODE_OPTIONS: '' },
    });
  };
  write('first');
  process.once('exit', () => write('last'));
}
