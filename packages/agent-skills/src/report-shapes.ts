/**
 * `@vibe-agent-toolkit/agent-skills/report-shapes`: the schemas of the documents this package makes and the
 * CLI publishes. A subpath of its own because the CLI's registry of published shapes loads with every command
 * that writes a report, and most of them use nothing else of this package.
 */

export { InventorySerializedSchema, type InventorySerialized } from './inventory/serialize.js';
export { FrictionReportSchema } from './skill-test/friction-schema.js';
