/** A module judged member by member: the members on the named side, every other member on the other. */
export type MemberRule = { readonly io: readonly string[] } | { readonly pure: readonly string[] };

/** One table of module names, each in exactly one column. */
export interface ModuleColumns {
  /** Every member does I/O. */
  readonly io: readonly string[];
  /** No member does I/O. */
  readonly pure: readonly string[];
  /** Judged member by member. */
  readonly perMember: Readonly<Record<string, MemberRule>>;
}

/** The I/O set. */
export interface IoSet {
  /** Node built-ins, spelled without `node:`. */
  readonly builtins: ModuleColumns;
  /** npm packages, by package name. */
  readonly packages: ModuleColumns;
  /** Globals that do I/O. Nothing closes this list: a global that is not in it reads as pure, so a new one goes here by hand. */
  readonly globals: readonly string[];
}

/** TypeScript's I/O members, as literals: `typescript-io.test.ts` holds them to the vendored type and to the list itself. */
export declare const TYPESCRIPT_IO: readonly [
  'sys', 'setSys', 'server', 'createCompilerHost', 'createIncrementalCompilerHost', 'createProgram',
  'createIncrementalProgram', 'createWatchProgram', 'createWatchCompilerHost', 'createSolutionBuilder',
  'createSolutionBuilderHost', 'createSolutionBuilderWithWatch', 'createSolutionBuilderWithWatchHost',
  'findConfigFile', 'readConfigFile', 'readJsonConfigFile', 'getParsedCommandLineOfConfigFile',
];

/** Every script the published packages ship as written, as globs from the root; extensionless bins aside. */
export declare const SHIPPING_SCRIPTS: readonly string[];

/** Every name that reaches the network directly. */
export declare const NETWORK: {
  /** Node built-ins, spelled without `node:`. */
  readonly builtins: readonly string[];
  /** npm packages. One nothing here depends on has no row in {@link IO_SET}, and its use is refused all the same. */
  readonly packages: readonly string[];
  readonly globals: readonly string[];
};

export declare const IO_SET: IoSet;

/** A shipping file that may use the I/O set. */
export interface IoFile {
  /** Repo-relative, forward slashes. */
  readonly file: string;
  /** Every use it makes, as `<kind> <member>`. */
  readonly uses: readonly string[];
  /** Why it does this itself. */
  readonly reason: string;
}

export declare const IO_FILES: readonly IoFile[];

/** The `load` use that reaching `utils`' test support is: raw I/O that no run may make. */
export declare const TEST_SUPPORT_LOAD: string;

/** What the I/O set says about one module: its table, its name there, and its column. */
export interface ClassifiedModule {
  readonly table: 'builtins' | 'packages';
  /** The built-in without `node:`, or the package name without a subpath. */
  readonly name: string;
  /** Every member, no member, one rule per member; `undefined` when no column holds the name. */
  readonly rule: 'io' | 'pure' | MemberRule | undefined;
}

export declare function classifyModule(specifier: string): ClassifiedModule;
export declare function memberDoesIo(rule: MemberRule, member: string): boolean;
