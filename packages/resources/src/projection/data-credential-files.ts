/**
 * The credentials file kinds: the `data` instance never stores one whole, whatever glob matches it; a map that keeps
 * free text is never given one; no module of a map is one; and every other lane stores nothing of its text (the parser
 * kind `withheld`, decided by `router.ts`'s `decided`, and refused again where the store is written). This module is the ONE place that names them, decides
 * each kind's stance for `data`, and holds the one case rule (case-insensitive) every kind is matched under.
 *
 * ## What the rule is, and what it is not
 *
 * A data row set is stored in the projection store under the cache root, which CI saves to its
 * cache, and every row is answerable by any statement. Routing reads every member of the
 * population, and an untracked file no ignore rule covers is a member, so a token a tool wrote into
 * the working tree (and that was never committed) would otherwise be stored the moment a glob
 * matched its file.
 *
 * The list is CLOSED and matches by path name only. It covers the named kinds, and nothing else: a
 * secret in a file under any other name (a `secrets.yml`, a hard link to a
 * listed file, which no name check can detect) is routed like any ordinary file, and its values
 * become rows. The rule is "keep secrets out of files a glob routes", and this list is the backstop
 * for the common tool-written ones. A URL's login or query in a file off the list is stored as written: a link check
 * has to ask the real URL.
 *
 * Each kind has one stance:
 *
 * - **`ini`**: an `.npmrc`. Always routed by its name, whatever the globs say (only `exclude`
 *   removes it), to the `ini` variant, whose extractor keeps only a reviewed key allowlist
 *   (`data-ini.ts`) and drops every other key and section before any row is built.
 * - **`yarnrc`**: a `.yarnrc.yml` or `.yarnrc.yaml`. Routed, when a glob matches it, to the
 *   `yarnrc` variant, whose extractor keeps only a reviewed list of keys and drops every auth key
 *   and every URL that can carry a credential (`data-yarnrc.ts`).
 * - **`refuse`**: the file holds nothing but credentials, or its format interleaves them with
 *   settings line by line, so it is never routed. A path a glob would have routed is the
 *   `DATA_CREDENTIAL_FILE_NOT_ROUTED` warning, naming it, so a check author learns why its rows are
 *   absent. Only its path is ever named; its content is never parsed or stored (the population
 *   hashes an untracked file's bytes to key it, as it does every file).
 *
 * Some kinds are named by their folder (`.docker/config.json`), and a project may lie in that very
 * folder, so a file is judged by its absolute path: {@link credentialFileOf} takes its root with it. It is judged by
 * its own name, by where its links lead and by the path given to the command as its argument, and by no other: the name
 * of a link in the middle of a chain is not seen, nor, except on Windows, of one reached by `cd` or `--cwd`.
 *
 * Matched case-insensitively, dot files as ordinary segments, at any depth. Adding an entry is a
 * code change reviewed as one.
 */

import { createHash } from 'node:crypto';

import { isAbsoluteAnyPlatform, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import picomatch from 'picomatch';

import type { KEPT_KEYS } from './data-kept-keys.js';
import { canonicalJson } from './digest.js';
import type { PlacedPath } from './extent-roots.js';

/** What the data instance does with one credentials file kind. */
type CredentialFileStance = keyof typeof KEPT_KEYS | 'refuse';

/** One credentials file kind: the globs that name it, what it is, and the stance. */
interface CredentialFileKind {
  readonly globs: readonly string[];
  /** What the file is, for a message: never anything read from it. */
  readonly what: string;
  readonly stance: CredentialFileStance;
}

/** The credentials files, in the order they are asked; the first match decides. */
const CREDENTIAL_FILE_KINDS: readonly CredentialFileKind[] = [
  { globs: ['**/.yarnrc.yml', '**/.yarnrc.yaml'], what: 'Yarn settings, which can hold npmAuthToken and npmAuthIdent', stance: 'yarnrc' },
  { globs: ['**/.npmrc'], what: 'npm settings, which hold registry auth tokens', stance: 'ini' },
  { globs: ['**/.yarnrc'], what: 'Yarn 1 settings, which hold registry auth tokens', stance: 'refuse' },
  { globs: ['**/.netrc', '**/_netrc'], what: 'machine logins and passwords', stance: 'refuse' },
  { globs: ['**/.git-credentials'], what: 'git credential-store passwords', stance: 'refuse' },
  { globs: ['**/.pypirc'], what: 'Python package index passwords', stance: 'refuse' },
  { globs: ['**/.env', '**/.env.*', '**/*.env', '**/.envrc'], what: 'environment variables, conventionally secrets', stance: 'refuse' },
  { globs: ['**/.docker/config.json', '**/.dockercfg'], what: 'Docker registry auths', stance: 'refuse' },
  { globs: ['**/.config/gh/hosts.yml', '**/.config/gh/hosts.yaml'], what: 'GitHub CLI OAuth tokens', stance: 'refuse' },
  { globs: ['**/.aws/credentials'], what: 'AWS access keys', stance: 'refuse' },
  { globs: ['**/.kube/config', '**/kubeconfig', '**/kubeconfig.yaml', '**/kubeconfig.yml', '**/*.kubeconfig'], what: 'Kubernetes cluster credentials', stance: 'refuse' },
  { globs: ['**/.pgpass'], what: 'PostgreSQL passwords', stance: 'refuse' },
  { globs: ['**/.cargo/credentials', '**/.cargo/credentials.toml'], what: 'crates.io tokens', stance: 'refuse' },
  { globs: ['**/.gem/credentials'], what: 'RubyGems API keys', stance: 'refuse' },
  { globs: ['**/.terraformrc', '**/terraform.rc'], what: 'Terraform registry tokens', stance: 'refuse' },
  { globs: ['**/*.tfvars', '**/*.tfvars.json'], what: 'Terraform variable values, which often hold secrets', stance: 'refuse' },
  { globs: ['**/*.tfstate', '**/*.tfstate.backup'], what: 'Terraform state, which holds secret values in the clear', stance: 'refuse' },
  { globs: ['**/.ssh/**'], what: 'SSH keys and host settings', stance: 'refuse' },
  { globs: ['**/auth.json'], what: 'Composer registry and GitHub credentials', stance: 'refuse' },
  { globs: ['**/local.settings.json'], what: 'Azure Functions local settings, which hold connection strings', stance: 'refuse' },
  { globs: ['**/credentials.json'], what: 'tool credentials', stance: 'refuse' },
  { globs: ['**/client_secret*.json'], what: 'OAuth client secrets', stance: 'refuse' },
  { globs: ['**/*service-account*.json'], what: 'cloud service-account keys', stance: 'refuse' },
  { globs: ['**/application_default_credentials.json'], what: 'Google Cloud user credentials', stance: 'refuse' },
  { globs: ['**/.htpasswd'], what: 'web server password hashes', stance: 'refuse' },
  { globs: ['pem', 'key', 'p8', 'p12', 'pfx', 'der', 'gpg', 'jks', 'keystore', 'ppk', 'crt', 'cer'].map((extension) => `**/*.${extension}`), what: 'a key or a certificate', stance: 'refuse' },
  { globs: ['rsa', 'dsa', 'ecdsa', 'ecdsa_sk', 'ed25519', 'ed25519_sk'].map((algorithm) => `**/id_${algorithm}`), what: 'an SSH private key', stance: 'refuse' },
];

/**
 * A digest of what the list decides, for the key a stored population is asked by: a run whose list differs, in a glob, a
 * stance or the order, is served nothing another list let in.
 */
export function credentialsListDigest(kinds: readonly CredentialFileKind[] = CREDENTIAL_FILE_KINDS): string {
  return createHash('sha256').update(canonicalJson(kinds.map(({ globs, stance }) => ({ globs, stance })))).digest('hex');
}

/** Every credentials glob is matched this way: dot files ordinary, case folded (a Windows `_NETRC`). */
const CREDENTIAL_GLOB_OPTIONS = { dot: true, nocase: true } as const;

/** A glob that names no folder is matched on the file's name alone, a fraction of the work: every file a map takes is asked. */
function matcherOf({ globs }: CredentialFileKind): (path: string) => boolean {
  const { named = [], placed = [] } = Object.groupBy(globs, (glob) => (glob.lastIndexOf('/') === '**'.length ? 'named' : 'placed'));
  const isNamed = picomatch(named.map((glob) => glob.slice('**/'.length)), CREDENTIAL_GLOB_OPTIONS);
  const isPlaced = picomatch(placed, CREDENTIAL_GLOB_OPTIONS);
  return (path) => isNamed(path.slice(path.lastIndexOf('/') + 1)) || isPlaced(path);
}

const COMPILED: ReadonlyArray<{ readonly matches: (path: string) => boolean; readonly kind: CredentialFileKind }> = CREDENTIAL_FILE_KINDS
  .map((kind) => ({ matches: matcherOf(kind), kind }));

/** What `**` does not cross. */
const LINE_BREAKS = /[\n\r\u2028\u2029]/g;

/** A credentials file's kind, as {@link credentialFileOf} answers it. */
interface CredentialFile {
  readonly what: string;
  readonly stance: CredentialFileStance;
}

/**
 * The credentials file kind a file's place names, or undefined for an ordinary file. Pure.
 *
 * @param file - The file, with the root it is under
 * @returns The kind, or undefined
 * @throws Error when the root is not absolute: the folders above it would go unjudged
 */
export function credentialFileOf({ root: { real, typed }, path }: PlacedPath): CredentialFile | undefined {
  const places = [...new Set([real, typed])].map((root) => {
    if (!isAbsoluteAnyPlatform(root)) throw new Error(`The root '${root}' is not absolute, so '${path}' cannot be judged as a credentials file.`);
    // `**` crosses no line break, and a folder above the project may hold one.
    return safePath.join(root, path).replaceAll(LINE_BREAKS, '_');
  });
  return kindAt(places);
}

/** The first listed kind one of a file's places matches. */
function kindAt(places: readonly string[]): CredentialFile | undefined {
  return COMPILED.find(({ matches }) => places.some(matches))?.kind;
}

/**
 * {@link credentialFileOf} for a path under no root the caller holds, judged as it is written: an
 * absolute path by every folder in it, a relative one by the folders it names.
 */
export function credentialFileNamed(path: string): CredentialFile | undefined {
  return kindAt([safePath.join('/', path).replaceAll(LINE_BREAKS, '_')]);
}

/** Whether a path lies in, or is, a folder some glob names (`.ssh`, `.docker`). */
const isUnderListedFolder = picomatch(
  CREDENTIAL_FILE_KINDS.flatMap(({ globs }) => globs.flatMap((glob) => toForwardSlash(glob).split('/').slice(1, -1).flatMap((folder) => [`**/${folder}`, `**/${folder}/**`]))),
  CREDENTIAL_GLOB_OPTIONS,
);

/** Whether a root's own folders can make a file under it a listed one. */
export function rootNamesListedFolder(root: string): boolean {
  return isUnderListedFolder(toForwardSlash(root).replaceAll(LINE_BREAKS, '_'));
}

/** Whether a path is an `.npmrc`, by its name alone, wherever it lies. */
export const isNpmSettings: (path: string) => boolean = picomatch(['**/.npmrc'], CREDENTIAL_GLOB_OPTIONS);

function proseOf(isListed: (kind: CredentialFileKind) => boolean): string {
  return CREDENTIAL_FILE_KINDS.filter(isListed).flatMap(({ globs }) => globs.map((glob) => '`' + glob.replace(/^\*\*\//, '') + '`')).join(', ');
}

/**
 * The kinds never routed, as the docs state them: each refused kind's globs, quoted, generated from
 * {@link CREDENTIAL_FILE_KINDS} so a doc cannot list a different set than the code refuses. (An
 * `.npmrc` and a `.yarnrc.yml` are read through an allowlist and are not in it.) A drift test holds
 * every doc that quotes it to this text.
 */
export const REFUSED_CREDENTIAL_KINDS_PROSE: string = proseOf(({ stance }) => stance === 'refuse');

/** The kinds `data` reads through an allowlist, as the docs of maps state them: a map that keeps free text is given none. */
export const ALLOWLISTED_CREDENTIAL_KINDS_PROSE: string = proseOf(({ stance }) => stance !== 'refuse');
