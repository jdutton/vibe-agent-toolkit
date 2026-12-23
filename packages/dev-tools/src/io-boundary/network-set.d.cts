/** Every name that reaches the network directly. */
export declare const NETWORK: {
  /** Node built-ins, spelled without `node:`. */
  readonly builtins: readonly string[];
  /** npm packages. One nothing here depends on is refused by the scan as unclassified, so it has no row in `io-set.ts`. */
  readonly packages: readonly string[];
  readonly globals: readonly string[];
};

/** A file that still holds a temporary entry for a network use. */
export interface NetworkExemption {
  /** Repo-relative, forward slashes. */
  readonly file: string;
  /** The names of {@link NETWORK} it has an entry for, and no other. */
  readonly names: readonly string[];
}

/**
 * The network uses among the temporary entries.
 *
 * @param text - The source of `temporary-entries.generated.ts`, which plain Node cannot import
 * @throws {Error} When it holds no list
 */
export declare function networkExemptions(text: string): NetworkExemption[];
