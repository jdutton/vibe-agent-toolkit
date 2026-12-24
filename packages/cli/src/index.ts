/**
 * @vibe-agent-toolkit/cli
 *
 * Command-line interface for vibe-agent-toolkit.
 * Provides resource scanning, validation, skill and plugin build, audit and RAG commands.
 */

// Public API exports (for programmatic use)
export { vatVersion, getVersionString, type VersionContext } from './version.js';

// Utilities (for programmatic use)
export { createLogger, type Logger, type LoggerOptions } from './utils/logger.js';
// A consumer that embeds these output helpers inherits the same `process.exit`
// truncation they were written to fix, and needs `makeStdioBlocking` to opt into
// the fix — it now lives in `@vibe-agent-toolkit/utils` (also reachable via the
// narrow `@vibe-agent-toolkit/utils/process` subpath), because the CLI sits at
// the top of the dependency chain and VAT's second published bin could not reach
// it here.
export {
  writeTestFormatError,
  writeStdoutSync,
} from './utils/output.js';
export { loadConfig } from './utils/config-loader.js';
// `ProjectConfigSchema`, `ProjectConfig`, `ResourcesConfig` and `CollectionConfig`
// are `@vibe-agent-toolkit/resources`' API and are imported from there. They were
// re-exported here (one under an alias) — the exact "re-export types for
// convenience" the pre-1.0 policy forbids, on the one barrel adopters import
// for programmatic use.
