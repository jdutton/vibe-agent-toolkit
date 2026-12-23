import { hideUrlSecrets } from '@vibe-agent-toolkit/utils';

/** Every http(s) URL on the command line, as typed and as resolving it for a path spells it. */
function typedUrls(): string[] {
  return process.argv.slice(2).flatMap((arg) => {
    const start = arg.search(/https?:\/\//i);
    if (start === -1) return [];
    const url = arg.slice(start);
    return [url, url.replace('://', ':/')];
  });
}

/**
 * What VAT says of an invocation it refuses, without the login or query of a URL in it. Any argument
 * may be a URL given where it does not belong, and a refusal quotes the argument: every refusal goes
 * through here, so no verb has to know. The typed URLs are named, so that one whose login cannot be
 * placed is hidden whole.
 */
export function hideTypedUrlSecrets(text: string): string {
  return hideUrlSecrets(text, ...typedUrls());
}
