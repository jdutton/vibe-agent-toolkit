/** This repository's own files, each name in them compared with the checker. */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import ts from 'typescript';

import { compareFile, compareText, type Compared, nothingCompared } from './names-checker.js';

const PACKAGES = safePath.resolve(import.meta.dirname, '../../..');
/** Text that is input for other tests, much of it no program at all. */
const FIXTURE = /(?:^|\/)(?:dist|node_modules|vendor|fixtures?|test-fixtures|corpus|snapshots?|__snapshots__)(?:\/|$)/;

function kindOf(path: string): TsKind {
  if (/\.d\.[cm]?ts$/.test(path)) return 'dts';
  if (path.endsWith('.tsx')) return 'tsx';
  return /\.[cm]?ts$/.test(path) ? 'ts' : 'js';
}

/** They ship nothing, so a change in one runs none of these tests: `turbo.json` leaves them out too. */
const PRIVATE = new Set(['dev-tools', 'lab']);

/** The path of each file the packages ship: their source, and the lint rules, which are plain JavaScript. */
export const shippedFiles = (): string[] => shippedPaths().map((path) => safePath.join(PACKAGES, path));
function shippedPaths(): string[] {
  return readdirSync(PACKAGES).filter((name) => !PRIVATE.has(name)).flatMap((name) => ['src', 'eslint'].flatMap((folder) => {
    const root = safePath.join(PACKAGES, name, folder);
    return existsSync(root) ? readdirSync(root, { recursive: true, encoding: 'utf8' }).map((path) => `${name}/${folder}/${toForwardSlash(path)}`) : [];
  })).filter((path) => /\.[cm]?[jt]sx?$/.test(path) && !FIXTURE.test(path));
}

/** About one of every `parts` files, by its path alone, so that a new file changes no other's turn. Each is read alone, with nothing it imports. `exporting` is how many write `module.exports =`. */
export function compareShippedFiles(parts: number): Compared & { readonly files: number; readonly exporting: number } {
  const sum = nothingCompared();
  const files = shippedPaths().filter((path) => createHash('sha256').update(path).digest().readUInt32BE() % parts === 0);
  let exporting = 0;
  for (const path of files) {
    const before = sum.faults.length;
    const text = readFileSync(safePath.join(PACKAGES, path), 'utf8');
    compareText(sum, kindOf(path), text);
    exporting += Number(/^module\.exports = /m.test(text));
    for (let index = before; index < sum.faults.length; index += 1) sum.faults[index] = `${path}: ${String(sum.faults[index])}`;
  }
  return { ...sum, files: files.length, exporting };
}

/** Every file of one package's program, with what it imports resolved. */
export function comparePackage(name: string): Compared {
  const root = safePath.join(PACKAGES, name);
  const config = ts.getParsedCommandLineOfConfigFile(safePath.join(root, 'tsconfig.json'), { noEmit: true }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: ({ messageText }) => { throw new Error(ts.flattenDiagnosticMessageText(messageText, ' ')); },
  });
  if (config === undefined) throw new Error(`No configuration for ${name}`);
  const program = ts.createProgram(config.fileNames, config.options);
  const sum = nothingCompared();
  const checker = program.getTypeChecker();
  for (const path of config.fileNames) if (!FIXTURE.test(safePath.relative(root, path))) compareFile(sum, checker, program.getSourceFile(path) as ts.SourceFile, kindOf(path));
  return sum;
}
