/**
 * The resolution host: the `ModuleResolutionHost` a resolve subject hands TypeScript's
 * `resolveModuleName`. It is a **virtual isolated install**: the tree an isolated (pnpm) install
 * would present, built from the root's git content, its workspace link table, the output map's keys
 * and the served `package.json` texts, with nothing third-party in it. Nothing reads disk, and every
 * answer is synchronous, because TypeScript's resolution is.
 *
 * The host holds no tree of its own. Every member translates TypeScript's synthetic question
 * (`/vat/vat-root/...`) to a root-relative one and asks {@link ResolveHostCalls}, which the handle
 * records; the answers come from `resolveTreeAnswers` and the root's tree, so a computation and a
 * replay of its recorded calls ask the same functions.
 *
 * - `fileExists`: the path, mapped through a link, is git content or an output-map key.
 * - `directoryExists`: a git-content file or an output key lies beneath it (mapped through a link);
 *   or it is `<D>/node_modules` with a link, or `<D>/node_modules/@scope` with a link `@scope/...`.
 *   Without the output clause TypeScript's `directoryProbablyExists` fails before it asks `fileExists`.
 * - `readFile`: only a git-content `package.json`, mapped through a link, served by the caller.
 * - `realpath`: through a link, as the symlink would; identity otherwise.
 * - `getDirectories`: never asked; it throws {@link ResolveHostUnasked}.
 * - Anything outside the synthetic root answers absent (`realpath`: the path as asked) and is
 *   reported once to `outside`.
 */

import { VatError } from '@vibe-agent-toolkit/utils';

import type { ResolveSubjectHost } from './subject-handle.js';
import { SYNTHETIC_ROOT, type SyntheticPaths } from './synthetic-root.js';

const PACKAGE_JSON = 'package.json';

/** Thrown by a host member TypeScript is not expected to call, so a TypeScript that starts calling it fails loudly. */
export class ResolveHostUnasked extends VatError {
  constructor(member: string) {
    super('RESOLVE_HOST_UNASKED', `TypeScript called the resolve host's ${member}, which the resolve step never expects: the host answers nothing for it.`);
  }
}

/** What the host asks, root-relative; the handle records each. */
export interface ResolveHostCalls {
  readonly paths: SyntheticPaths;
  readonly foldsCase: boolean;
  fileExists(relative: string): boolean;
  directoryExists(relative: string): boolean;
  /** @returns The root-relative real path */
  realpath(relative: string): string;
  /** @returns The listed spelling of git content, or null */
  contentPath(relative: string): string | null;
  /** @returns The served text of a listed `package.json`, or undefined when it has none */
  packageText(listed: string): string | undefined;
  /** Something outside the synthetic root was asked. */
  outside(asked: string): void;
}

/** @returns Whether a listed path is a `package.json` */
function isPackageJson(path: string): boolean {
  return path === PACKAGE_JSON || path.endsWith(`/${PACKAGE_JSON}`);
}

/**
 * The host over recorded calls.
 *
 * @param calls - What the host asks
 * @returns The host
 */
export function resolveSubjectHostOver(calls: ResolveHostCalls): ResolveSubjectHost {
  const { paths } = calls;
  /** Runs `answer` on the root-relative spelling; an outside question is reported and answers `otherwise`. */
  const inside = <Answer>(asked: string, otherwise: Answer, answer: (relative: string) => Answer): Answer => {
    const relative = paths.inside(asked);
    if (relative === undefined) {
      calls.outside(asked);
      return otherwise;
    }
    return answer(relative);
  };
  return {
    useCaseSensitiveFileNames: !calls.foldsCase,
    getCurrentDirectory: () => SYNTHETIC_ROOT,
    fileExists: (asked) => inside(asked, false, (relative) => calls.fileExists(relative)),
    directoryExists: (asked) => inside(asked, false, (relative) => calls.directoryExists(relative)),
    readFile: (asked) => inside<string | undefined>(asked, undefined, (relative) => {
      const listed = calls.contentPath(relative);
      return listed === null || !isPackageJson(listed) ? undefined : calls.packageText(listed);
    }),
    realpath: (asked) => inside(asked, asked, (relative) => paths.synthetic(calls.realpath(relative))),
    getDirectories: () => {
      throw new ResolveHostUnasked('getDirectories');
    },
  };
}
