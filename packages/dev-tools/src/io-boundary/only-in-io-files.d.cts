import type { Rule } from 'eslint';

import type { IoFile } from './io-set.cjs';
import type { Use } from './scan-file.cjs';

/** One disagreement between a file and its row. */
interface IoFileFinding {
  /** 1-based. */
  readonly line: number;
  /** Starts with the use, in backticks. */
  readonly message: string;
}

export declare function isInIoModule(file: string): boolean;
export declare function labelOf(use: Pick<Use, 'kind' | 'member'>): string;
export declare function networkNameIn(label: string): string | undefined;
export declare function ioFileFindings(file: string, uses: readonly Use[], ioFiles: readonly IoFile[]): IoFileFinding[];
/** `options` is `pathToFileURL`'s, so that a Windows name can be read anywhere. */
export declare function spelled(path: string, options?: { readonly windows?: boolean }): string;
export declare const rule: Rule.RuleModule;
