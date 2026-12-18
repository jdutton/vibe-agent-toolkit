/**
 * A project whose `cfg` collection claims data files for a data schema: the one config the claim
 * tests share, as a parsed config or as its data routing.
 */

import { type DataRouting, dataRoutingFor } from '../../src/projection/router.js';
import { type ProjectConfig, ProjectConfigSchema } from '../../src/schemas/project-config.js';

/** What varies between the claiming configs the tests build. */
export interface ClaimingOptions {
  /** The `cfg` collection's include globs (default `['config/**']`). */
  readonly include?: readonly string[];
  /** Whether `cfg` declares `validation.dataSchema` (default `true`); without it, it claims nothing. */
  readonly dataSchema?: boolean;
  /** The `resources.extractors.data` block, when given. */
  readonly data?: Record<string, unknown> | undefined;
}

/** The parsed config of a project whose `cfg` collection claims `include` for schema `s.json`. */
function claimingConfig({ include = ['config/**'], dataSchema = true, data }: ClaimingOptions = {}): ProjectConfig {
  const cfg = { include: [...include], ...(dataSchema ? { validation: { dataSchema: 's.json' } } : {}) };
  return ProjectConfigSchema.parse({ resources: { collections: { cfg }, ...(data === undefined ? {} : { extractors: { data } }) } });
}

/** The data routing of {@link claimingConfig}. */
export function claimingRouting(options: ClaimingOptions = {}): DataRouting {
  return dataRoutingFor(claimingConfig(options));
}
