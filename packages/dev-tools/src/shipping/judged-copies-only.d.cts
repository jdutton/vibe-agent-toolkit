import type { Rule } from 'eslint';

export declare const rule: Rule.RuleModule;
/** Each name it reports. */
export declare const WRITES: readonly string[];
/** The `files` and `ignores` of the block that turns the rule on. */
export declare const SHIPPING_FILES: { readonly files: string[]; readonly ignores: string[] };
/** By repo-relative file, the functions in it that may write. */
export declare const SHIPPING_FUNCTIONS: Readonly<Record<string, readonly string[]>>;
