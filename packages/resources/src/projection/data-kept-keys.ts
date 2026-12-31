/**
 * What the `data` instance keeps of the credentials files it reads, by variant: the reviewed lists of the only
 * top-level keys kept of an `.npmrc` (`ini`) and a `.yarnrc.yml` (`yarnrc`). Anything else in either file may be a
 * credential, so adding a key is a code change reviewed as one.
 *
 * The extractors filter by these lists (`data-ini.ts`, `data-yarnrc.ts`), and the store's write point holds their rows
 * to them again (`withheld-rows.ts`): naming the variant exempts nothing. No import, as the parse worker loads it.
 */

/** The only top-level `.npmrc` keys kept. */
export const NPMRC_ALLOWED_KEYS: readonly string[] = ['link-workspace-packages'];

/** The only top-level `.yarnrc.yml` keys kept. */
const YARNRC_ALLOWED_KEYS: readonly string[] = [
  'checksumBehavior',
  'compressionLevel',
  'defaultSemverRangePrefix',
  'enableGlobalCache',
  'enableImmutableInstalls',
  'enableScripts',
  'enableStrictSsl',
  'enableTelemetry',
  'nmHoistingLimits',
  'nmMode',
  'nodeLinker',
  'npmPublishAccess',
  'npmPublishRegistry',
  'npmRegistries',
  'npmRegistryServer',
  'npmScopes',
  'packageExtensions',
  'plugins',
  'pnpMode',
  'supportedArchitectures',
  'yarnPath',
];

/** Yarn's auth settings all start so (`npmAuthToken`, `npmAuthIdent`): dropped at any depth. */
export const AUTH_KEY_PREFIX = 'npmAuth';

/** The keys kept, as the docs state them: generated from {@link YARNRC_ALLOWED_KEYS}, never retyped. */
export const YARNRC_KEPT_KEYS_PROSE: string = YARNRC_ALLOWED_KEYS.map((key) => '`' + key + '`').join(', ');

/** The variants that keep something of a credentials file, each with the top-level keys it keeps. */
export const KEPT_KEYS = {
  ini: new Set(NPMRC_ALLOWED_KEYS),
  yarnrc: new Set(YARNRC_ALLOWED_KEYS),
} as const satisfies Readonly<Record<string, ReadonlySet<string>>>;
