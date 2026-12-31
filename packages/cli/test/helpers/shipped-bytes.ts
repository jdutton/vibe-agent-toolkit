/** What a bundle may hold: made-up files that say which they are, links to them, and what a run says and ships. */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, type SymlinkCapability, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { expect } from 'vitest';
import * as yaml from 'yaml';

import { executeCli, getBinPath, writeFileTree } from '../system/test-common.js';

/** How this machine makes a link, or null: the tests that need one are skipped. */
export const LINKS = symlinkCapability();
export const IGNORED = 'LINK_TO_GITIGNORED_FILE';
export const OUTSIDE = 'LINK_OUTSIDE_PROJECT';
/** In every file that may not ship. Made up. */
export const SECRET = 'made-up-secret';
/** In every file that may. */
export const OPEN = 'open-text';

export const skillText = (name: string, body: string): string => `---\nname: ${name}\ndescription: Use when testing one thing in a small made-up project.\n---\n# ${name}\n\n${body}\n`;

/** Every file under `dir` with a mark in it, and which. */
function marksIn(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const found: Record<string, string> = {};
  for (const { name, parentPath } of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = safePath.join(parentPath, name);
    if (!statSync(file).isFile()) continue;
    const mark = new RegExp(`${SECRET}|${OPEN}`).exec(readFileSync(file, 'utf8'));
    if (mark !== null) found[safePath.relative(dir, file)] = mark[0];
  }
  return found;
}

/** What each skill of a `dist/` holds, as `<skill>: <mark>`. */
export function marksBySkill(shipped: Readonly<Record<string, string>>): Set<string> {
  return new Set(Object.entries(shipped).flatMap(([path, mark]) => {
    const skill = /^skills\/([^/]+)\//.exec(path)?.[1];
    return skill === undefined ? [] : [`${skill}: ${mark}`];
  }));
}

/** What `marksBySkill` says of these skills when each holds only what it may. */
export const openFor = (skills: readonly string[]): Set<string> => new Set(skills.map((skill) => `${skill}: ${OPEN}`));

/** Makes the links of `links` beneath `root`: where each is, and what it says. A target with an extension is a file. */
export function makeLinks(capability: SymlinkCapability, root: string, links: Readonly<Record<string, string>>): void {
  for (const [at, target] of Object.entries(links)) {
    const path = safePath.join(root, at);
    mkdirSyncReal(safePath.join(path, '..'), { recursive: true });
    createSymlink(capability, target, path, /[^/.]\.\w+$|LICENSE$|swapped$|\.git\/.*config$/.test(target) ? 'file' : 'dir');
  }
}

/** Writes `files` beneath `root`, then makes `links` there. */
export function plantTree(root: string, files: Readonly<Record<string, string>>, links: Readonly<Record<string, string>>): void {
  writeFileTree(root, files);
  if (LINKS !== null) makeLinks(LINKS, root, links);
}

/** Gives the project this config, in place of the one it had. */
export const configure = (project: string, config: string): void => { writeFileTree(project, { 'vibe-agent-toolkit.config.yaml': config }); };

export interface Said {
  readonly severity: string;
  readonly code: string;
  readonly message: string;
  readonly location?: string;
  readonly link?: string;
  readonly fix?: string;
}

/** The findings of a report. */
function findingsOf(stdout: string): readonly Said[] {
  const report = yaml.parseAllDocuments(stdout)[0]?.toJSON() as { findings?: Said[] } | null | undefined;
  return report?.findings ?? [];
}

export interface Run {
  readonly status: number | null;
  readonly findings: readonly Said[];
  /** All it printed. */
  readonly said: string;
  /** The marks under the folder it wrote to. */
  readonly shipped: Readonly<Record<string, string>>;
}

/** Run the built CLI in `cwd`, and read what it said and what it left under `out`. */
export async function runVat(args: string[], { cwd, out, cache }: { cwd: string; out: string; cache: string }): Promise<Run> {
  const { status, stdout, stderr } = await executeCli(getBinPath(import.meta.url), args, { cwd, env: { VAT_CACHE_DIR: cache, HOME: cache, USERPROFILE: cache, CLAUDE_CONFIG_DIR: safePath.join(cache, 'claude') } });
  return { status, findings: findingsOf(stdout), said: stdout + stderr, shipped: marksIn(out) };
}

/** Runs `vat` in the folder `project` of `temp`, whose build is in its `dist`. */
export function runInProject(temp: string, args: string[]): Promise<Run> {
  const cwd = safePath.join(temp, 'project');
  return runVat(args, { cwd, out: safePath.join(cwd, 'dist'), cache: safePath.join(temp, 'cache') });
}

/** The run ended with `status`, and neither what it wrote nor what it said holds a file that may not ship. */
export function expectRefused({ status, said, shipped }: Run, code: number): void {
  expect(status, said).toBe(code);
  expect(Object.values(shipped)).not.toContain(SECRET);
  expect(said).not.toContain(SECRET);
}
