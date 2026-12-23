import type ts = require('typescript');

/** How a use reaches I/O; see the header of `scan-file.cjs`. */
export type UseKind = 'builtin' | 'package' | 'global' | 'process' | 'value' | 'load';

/** One use of the I/O set. `file`, `kind` and `member` identify it; `line` is where it first appears. */
export interface Use {
  /** Repo-relative, forward slashes. */
  readonly file: string;
  readonly kind: UseKind;
  readonly member: string;
  /** 1-based, for a message. Never part of the identity. */
  readonly line: number;
}

/** What one file uses and loads. */
interface FileScanResult {
  /** One per kind and member, in the order met. */
  readonly uses: readonly Use[];
  /** Every non-relative specifier loaded at run time. */
  readonly specifiers: ReadonlySet<string>;
}

export declare function scanFile(file: string, source: ts.SourceFile): FileScanResult;
/** Whether `file` is part of `utils`' test support, as written or as built. */
export declare function isTestSupport(file: string): boolean;
