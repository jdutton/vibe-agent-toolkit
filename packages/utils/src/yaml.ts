/**
 * @vibe-agent-toolkit/utils/yaml
 *
 * The `yaml` library as VAT uses it, and byte-surgical YAML value updates that
 * replace or insert without reflowing the surrounding document. Pure with
 * respect to Node builtins, but it pulls in `yaml` — roughly 271KB bundled.
 * Quarantined behind its own subpath.
 */

export * from './yaml/library.js';
export * from './yaml/surgical-yaml.js';
