/** Every name that reaches the network directly. */
export declare const NETWORK: {
  /** Node built-ins, spelled without `node:`. */
  readonly builtins: readonly string[];
  /** npm packages. One nothing here depends on is refused by the scan as unclassified, so it has no row in `io-set.cjs`. */
  readonly packages: readonly string[];
  readonly globals: readonly string[];
};
