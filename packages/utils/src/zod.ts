/**
 * @vibe-agent-toolkit/utils/zod
 *
 * Zod 4 type introspection via duck typing on a schema's own definition, so it
 * works when library and consumer resolve different installed copies of Zod.
 * Pure — reaches no Node builtin, and does not import Zod.
 */

export * from './zod-introspection.js';
