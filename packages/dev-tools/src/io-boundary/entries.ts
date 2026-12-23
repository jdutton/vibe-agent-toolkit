/**
 * Who may use the I/O set outside the io module: {@link entryFindings} holds the two lists to the scan.
 *
 * - The temporary list (`temporary-entries.generated.ts`) is what has not moved yet. Its entries are
 *   being removed, each with its use, and the list is deleted when it is empty.
 * - The permanent list (`permanent.ts`) is what stays, each entry under a `debt.md` heading.
 *
 * An entry covers one file, kind and member, whatever the number of calls: a new member in a file
 * fails until it has an entry, and another call of a listed one is not seen. Nothing here compares a
 * list with what it held before, so an entry added to either passes: review judges it. Inside the io module only
 * the primitives and `env.ts` call Node, and the scan reports no use for those, so any use there is
 * a mistake that a temporary entry cannot excuse.
 */

import { toForwardSlash } from '@vibe-agent-toolkit/utils';

import { TEST_SUPPORT_LOAD } from './io-set.cjs';
import { NETWORK } from './network-set.cjs';
import type { Use, UseKind } from './scan-file.cjs';

/** Each file's temporary entries, as {@link labelOf} spells them. */
export type TemporaryEntries = Readonly<Record<string, readonly string[]>>;

/** A use that stays. */
export interface PermanentEntry {
  /** Repo-relative, forward slashes. */
  readonly file: string;
  readonly kind: UseKind;
  readonly member: string;
  /** Why this file does it itself. */
  readonly reason: string;
  /** The `###` heading in `docs/contributing/debt.md` that accounts for it. */
  readonly debt: string;
}

/** What {@link entryFindings} compares. */
export interface EntryInputs {
  /** Every use in scope (`scanSources`). */
  readonly uses: readonly Use[];
  readonly temporary: TemporaryEntries;
  readonly permanent: readonly PermanentEntry[];
  /** The text of `docs/contributing/debt.md`. */
  readonly debt: string;
}

const IO_MODULE = 'packages/utils/src/io/';
const OWNER = /^packages\/([^/]+)\//;
const DEBT_FILE = 'docs/contributing/debt.md';
const PERMANENT_MARK = '(permanent exception)';

/** Said of an empty scan, which would otherwise pass as a tree with no I/O. */
export const EMPTY_SCAN = 'io-boundary: the scan found no use, so nothing was checked; pass the scan of the real sources';

/** A use or an entry within its file: `<kind> <member>`. */
export function labelOf({ kind, member }: Pick<Use, 'kind' | 'member'>): string {
  return `${kind} ${member}`;
}

const NETWORK_NAMES = Object.values(NETWORK).flat();
const NAMED = /^(?:builtin|package|global) (?:node:)?([^#]+)/;

/** The name of `NETWORK` that `label` uses: `https` for `builtin node:https#get`. */
export function networkNameIn(label: string): string | undefined {
  const used = NAMED.exec(label)?.[1];
  return NETWORK_NAMES.find((name) => name === used);
}

const FILE_LINE = /^\S+$/;
const ENTRY_LINE = /^ {2}(\S+ \S.*)$/;

/**
 * The temporary entries from their committed text: a file on its own line, then each of its uses
 * indented by two spaces. Text, because hundreds of literals of one shape read as duplicated code.
 *
 * @throws {Error} naming the 1-based line that is neither, a file listed twice, or a file with no
 *   use: a list read as shorter than it is would hide what it lost
 */
export function parseTemporary(text: string): TemporaryEntries {
  const byFile = new Map<string, string[]>();
  let labels: string[] | undefined;
  const refuse = (index: number, why: string): never => {
    throw new Error(`temporary entries, line ${String(index + 1)}: ${why}`);
  };
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line === '') continue;
    const label = ENTRY_LINE.exec(line)?.[1];
    if (label !== undefined) (labels ?? refuse(index, `'${label}' is under no file`)).push(label);
    else if (!FILE_LINE.test(line)) refuse(index, `expected a file, or '  <kind> <member>', got '${line}'`);
    else if (byFile.has(line)) refuse(index, `'${line}' is listed twice; merge the two`);
    else {
      if (labels?.length === 0) refuse(index, 'the file above has no use left; delete it');
      labels = [];
      byFile.set(line, labels);
    }
  }
  if (labels?.length === 0) refuse(lines.length - 1, 'the last file has no use left; delete it');
  return Object.fromEntries(byFile);
}

/** What identifies a use or an entry across files. */
export function keyOf(file: string, label: string): string {
  return `${file} ${label}`;
}

/** The directory under `packages/` that owns `file`. */
export function packageOf(file: string): string {
  return OWNER.exec(file)?.[1] ?? file;
}

/** Whether `file` is one of the io module's own. */
export function isInIoModule(file: string): boolean {
  return toForwardSlash(file).startsWith(IO_MODULE);
}

/** Why `label` may not be a temporary entry of `file`: it loads test support, or `file` is in the io module. */
export function temporaryRefusal(file: string, label: string): string | undefined {
  if (label === labelOf({ kind: 'load', member: TEST_SUPPORT_LOAD })) {
    return `${file}: loads ${TEST_SUPPORT_LOAD}, which does raw I/O and is for tests only; move what it needs into src, no temporary entry excuses it`;
  }
  if (!isInIoModule(file)) return undefined;
  return `${file}: '${label}' is inside the io module, which takes no temporary entry; call it from the area's primitives.ts`;
}

/** One row of either list. */
interface Row {
  readonly file: string;
  readonly label: string;
  readonly isTemporary: boolean;
}

function rowsOf({ temporary, permanent }: EntryInputs): Row[] {
  return [
    ...Object.entries(temporary).flatMap(([file, labels]) => labels.map((label) => ({ file, label, isTemporary: true }))),
    ...permanent.map((entry) => ({ file: entry.file, label: labelOf(entry), isTemporary: false })),
  ];
}

/** Every use is listed, and one that takes no temporary entry is listed as permanent. */
function unlistedUses(uses: readonly Use[], listed: ReadonlySet<string>): string[] {
  return uses.filter((use) => !listed.has(keyOf(use.file, labelOf(use)))).map((use) => {
    const label = labelOf(use);
    return temporaryRefusal(use.file, label) ?? `${use.file}:${String(use.line)}: uses '${label}' and has no entry; do it through @vibe-agent-toolkit/utils/io instead, or a network request through @vibe-agent-toolkit/utils/net`;
  });
}

function staleEntry({ file, label, isTemporary }: Row): string {
  return isTemporary
    ? `${file}: the temporary entry '${label}' matches no use; delete it`
    : `${file}: the permanent entry '${label}' matches no use; delete it from permanent.ts`;
}

/** Every entry has a use, and every use one entry. */
function wrongRows(rows: readonly Row[], uses: readonly Use[]): string[] {
  const used = new Set(uses.map((use) => keyOf(use.file, labelOf(use))));
  const seen = new Set<string>();
  const findings = new Set<string>();
  for (const row of rows) {
    const key = keyOf(row.file, row.label);
    if (seen.has(key)) findings.add(`${row.file}: '${row.label}' has more than one entry; keep one`);
    seen.add(key);
    if (!used.has(key)) findings.add(staleEntry(row));
    const refusal = row.isTemporary ? temporaryRefusal(row.file, row.label) : undefined;
    if (refusal !== undefined) findings.add(refusal);
  }
  return [...findings];
}

/** How many temporary entries each package has. */
export function countByPackage(temporary: TemporaryEntries): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [file, labels] of Object.entries(temporary)) {
    counts.set(packageOf(file), (counts.get(packageOf(file)) ?? 0) + labels.length);
  }
  return counts;
}

/** Every permanent entry names a permanent exception in `debt.md`, and every one of those has an entry. */
function debtFindings(permanent: readonly PermanentEntry[], debt: string): string[] {
  const headings = debt.split('\n').map((line) => line.trim())
    .filter((line) => line.startsWith('### ') && line.endsWith(PERMANENT_MARK))
    .map((line) => line.slice('### '.length).trim());
  const named = new Set(permanent.map((entry) => entry.debt));
  return [
    ...permanent.filter((entry) => !headings.includes(entry.debt)).map((entry) =>
      `${entry.file}: the permanent entry '${labelOf(entry)}' names '${entry.debt}', which is no "${PERMANENT_MARK}" heading of ${DEBT_FILE}`),
    ...headings.filter((heading) => !named.has(heading)).map((heading) =>
      `${DEBT_FILE}: the heading '${heading}' has no entry in permanent.ts; delete it, or list what it excuses`),
  ];
}

/**
 * Where the two lists and `debt.md` disagree with the uses.
 *
 * @returns One finding per disagreement, each naming the file, the use and the fix; empty when they agree
 */
export function entryFindings(inputs: EntryInputs): string[] {
  const { uses, permanent, debt } = inputs;
  if (uses.length === 0) return [EMPTY_SCAN];
  const rows = rowsOf(inputs);
  return [
    ...unlistedUses(uses, new Set(rows.map((row) => keyOf(row.file, row.label)))),
    ...wrongRows(rows, uses),
    ...debtFindings(permanent, debt),
  ];
}
