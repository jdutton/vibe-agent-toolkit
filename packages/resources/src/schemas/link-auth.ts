/**
 * Zod schema for `resources.linkAuth` config.
 *
 * Validates the shape of an adopter's linkAuth configuration: providers
 * (each either a `use: <macro>` reference or a full inline provider). The block
 * itself is **strict**, like the config blocks around it, so the config reader
 * warns about a setting VAT does not have, by name, and loads the rest. A provider
 * and everything in it is **passthrough**: an unknown field there is kept, and
 * nothing is said about it.
 *
 * Provider entries accept EITHER:
 *   - `{ use: <name>, ...overrides }` — reference a shipped macro by name;
 *     override fields are deep-merged on top at expansion time.
 *   - A full inline `{ match, rewrite, auth, token, check }` — every required
 *     field present, with declared-field types still enforced (passthrough
 *     only relaxes unknown-key handling, not type checking on known fields).
 *
 * Mirrors the runtime types in this package's `link-auth/` module. Keep these
 * aligned: a config that parses here must satisfy the `Provider` /
 * `LinkAuthConfig` interfaces over there.
 *
 * Per the linkAuth design §4 (vocabulary) and §5 (macros), and the repo
 * CLAUDE.md Postel's Law rule for adopter-facing configs.
 */

import { keyedRecord, wholeNumber } from '@vibe-agent-toolkit/schema';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Leaf types
// ---------------------------------------------------------------------------

export const ProviderMatchSchema = z
  .looseObject({
    host: z.string().min(1).describe('Glob matched against URL hostname'),
    excludeHost: z
      .array(z.string().min(1))
      .optional()
      .describe('Globs that, if any match the hostname, exclude this provider'),
  })
  .describe('Provider selection — match.host + optional excludeHost globs');

export const RewriteRuleSchema = z
  .looseObject({
    when: z.string().min(1).describe('Regex source (RFC-style, JavaScript-compatible) matched against the URL'),
    vars: keyedRecord(z.string(), z.string())
      .optional()
      .describe('Computed variables, each a template that references captures from `when`'),
    to: z.string().min(1).describe('URL template — interpolates ${capture} and ${var}'),
  })
  .describe('A single rewrite rule (one entry in a provider\'s ordered rewrite list)');

export const ProviderAuthSchema = z
  .looseObject({
    headers: keyedRecord(z.string(), z.string())
      .describe('Header name → value template. Values interpolate ${token} and any capture/var.'),
  })
  .describe('Auth headers attached to the authenticated fetch');

/**
 * Optional fetch-mode header overrides (§6.2). Same shape as ProviderAuth,
 * different role: `auth.headers` covers the health-check request; `fetch.headers`
 * covers content retrieval (e.g. GitHub `application/vnd.github.raw` instead of
 * `application/vnd.github+json`). Both templates expand against the same context.
 */
export const ProviderFetchSchema = z
  .looseObject({
    headers: keyedRecord(z.string(), z.string())
      .describe('Header name → value template, same templating as auth.headers.'),
  })
  .describe('Optional content-fetch header overrides — distinct from health-check headers');

export const TokenSourceSchema = z
  .union([
    z.looseObject({ env: z.string().min(1) }),
    z
      .looseObject({
        command: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
      }),
  ])
  .describe('A single token source — env var, or argv command (preferred), or convenience string');

export const ProviderCheckSchema = z
  .looseObject({
    method: z.enum(['GET', 'HEAD']),
    aliveStatus: z
      .array(wholeNumber().min(100).max(599))
      .min(1)
      .describe('HTTP status codes meaning the URL is alive (per host semantics)'),
    notFoundMeaning: z
      .enum(['ambiguous', 'dead'])
      .describe(
        'Per-host: does 404 mean "dead" (honest 404 host like Graph) or "ambiguous" (masking host like GitHub)?',
      ),
  })
  .describe('Status-to-outcome classifier (consumed by the resources layer, not the pure engine)');

// ---------------------------------------------------------------------------
// Provider entry (inline OR macro reference)
// ---------------------------------------------------------------------------

export const InlineProviderSchema = z
  .looseObject({
    match: ProviderMatchSchema,
    rewrite: z.array(RewriteRuleSchema).min(1).describe('Ordered rewrite rules — first matching wins'),
    auth: ProviderAuthSchema,
    fetch: ProviderFetchSchema
      .optional()
      .describe('Optional fetch-mode header override (§6.2) — content retrieval, distinct from health-check'),
    token: z.array(TokenSourceSchema).describe('Ordered token sources — first non-empty wins'),
    check: ProviderCheckSchema,
  });

const MacroProviderSchema = z
  .looseObject({
    use: z.string().min(1).describe('Macro name (e.g. "github", "sharepoint")'),
  })
  .describe(
    'Reference a shipped macro by name. Override fields (match/rewrite/auth/token/check) deep-merge on top at expansion time.',
  );

export const ProviderEntrySchema = z
  .union([MacroProviderSchema, InlineProviderSchema])
  .describe('A provider entry — either { use: <macro>, ...overrides } or a full inline provider');

// ---------------------------------------------------------------------------
// Top-level linkAuth config
// ---------------------------------------------------------------------------

export const LinkAuthConfigSchema = z
  .strictObject({
    providers: z
      .array(ProviderEntrySchema)
      .describe('Ordered list of providers — first claiming-by-host wins'),
  })
  .describe('`resources.linkAuth` — authenticated external link resolution config');

/**
 * Adopter-facing config shape — what an `vibe-agent-toolkit.config.yaml`
 * parses to. Distinct from the engine's `LinkAuthConfig` in `link-auth/
 * resolve.ts` (fully-expanded providers only). The bridge function
 * `buildLinkAuthEngineConfig` converts between the two.
 */
export type LinkAuthProjectConfig = z.infer<typeof LinkAuthConfigSchema>;
export type ProviderEntry = z.infer<typeof ProviderEntrySchema>;

/**
 * ⚠️ `RewriteRule` and `TokenSource` are each declared TWICE in this package: here as the
 * adopter-facing config shape, and in `link-auth/rewrite.ts` / `link-auth/resolve-token.ts` as the
 * engine shape. Both live in `resources`, so the two names now collide within one package.
 *
 * Nothing breaks today only because `index.ts` exports the engine pair and does NOT re-export this
 * module. Adding `export * from './schemas/link-auth.js'` to that barrel is a duplicate-export
 * error for both names — rename one side first, the way `LinkAuthProjectConfig` above is already
 * renamed away from the engine's `LinkAuthConfig`.
 */
export type RewriteRule = z.infer<typeof RewriteRuleSchema>;
export type TokenSource = z.infer<typeof TokenSourceSchema>;
