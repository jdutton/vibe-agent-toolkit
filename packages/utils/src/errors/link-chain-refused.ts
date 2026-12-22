/**
 * The link-chain refusal: a path VAT would not hand the kernel because a link on the way to it
 * leads somewhere VAT never follows. An error type only, so `fs-fault.ts` can recognise it without
 * importing an io module; the host walk that raises it is `io/fs/tree-change/host-chain.ts`.
 *
 * Imports only leaves: the errno table, `vat-error.ts`, the escaping owner (`shown-text.ts`) and
 * the pure link-chain resolver (`link-chain.ts`, which reads no filesystem).
 */

import { type ChainRefusal, MAX_LINK_HOPS } from '../io/fs/tree-change/link-chain.js';
import { shownName, visibleText } from '../shown-text.js';

import { LINK_CHAIN_REFUSED_CODE } from './errno-table.js';
import { isVatError, VatError } from './vat-error.js';

/**
 * How each refusal reads, after "the symbolic link <link> "; the link's text shown, never raw:
 * set off by the message, so unquoted ({@link visibleText}), except where the refusal is about the
 * text's own last character: a trailing dot or space shows only between quotes ({@link shownName}).
 */
function refusalClause(refusal: ChainRefusal): string {
  switch (refusal.why) {
    case 'network':
      return `leads to ${visibleText(refusal.text)}, a network or device path, which VAT never asks the OS to follow (a Windows host would offer the operator's credentials to it)`;
    case 'hop-limit':
      return `starts a chain of more than ${MAX_LINK_HOPS.toString()} symbolic links that is not a cycle, so where it ends was never read`;
    case 'unportable':
      return `has a text no kernel resolves as written (${shownName(refusal.text)}: a NUL, or a name ending in a dot or a space)`;
    case 'absolute':
    case 'drive-relative':
    case 'climbs-out':
      return `leads outside the tree it is in (${visibleText(refusal.text)})`;
  }
}

/**
 * A path VAT would not resolve: a link on the way to it leads to a network path, or the chain is
 * longer than any kernel follows. A read lane records it as that one target's fault
 * (`linkResolutionFault`); a lane that stops classifies it on its own side, like any refusal
 * (`classifyFsFault`), so a destination's refused chain reads as the destination's.
 */
export class LinkChainRefusedError extends VatError {
  /** The path whose resolution was asked. */
  readonly path: string;
  /** Why, with the link whose text decided it. */
  readonly refusal: ChainRefusal;
  constructor(path: string, refusal: ChainRefusal) {
    super(LINK_CHAIN_REFUSED_CODE, `Refusing to resolve ${visibleText(path)}: the symbolic link ${visibleText(refusal.link)} ${refusalClause(refusal)} — replace the link with the files it names.`);
    this.path = path;
    this.refusal = refusal;
  }
}

/** Whether `error` is a {@link LinkChainRefusedError}, by its code (a `dist` copy never `instanceof`-matches a `src` one). */
export function isLinkChainRefusedError(error: unknown): error is VatError & { readonly path: string; readonly refusal: ChainRefusal } {
  return isVatError(error, LINK_CHAIN_REFUSED_CODE) && 'refusal' in error;
}
