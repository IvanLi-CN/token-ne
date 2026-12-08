import type { LiveConversation } from "./contract";

/**
 * Addresses of the live detail pages, built in one place so a card, a list row
 * and a page never disagree about a segment (REQ-LIVE-027/028).
 *
 * The prompt cache key is raw, so it travels as one percent-encoded segment:
 * the document policy that keeps it out of `Referer` is in `web/index.html`.
 */

/**
 * The prompt cache key is encoded **twice**. React Router decodes the pathname
 * once before matching and then rewrites every `%2F` left in a captured param
 * back to `/`, so a single encoding cannot carry a key whose own text contains
 * `%2F`: it would address a different conversation. The second layer survives
 * that rewrite and is removed by `decodePromptCacheKeySegment`.
 */
export function conversationDetailPath(
  conversation: Pick<LiveConversation, "downstream_key_id" | "prompt_cache_key">,
): string | null {
  const { downstream_key_id: downstream, prompt_cache_key: prompt } = conversation;
  // A conversation without both parts has no affinity key and therefore no
  // detail page; callers must not render a `/null` link (REQ-LIVE-010).
  if (!downstream || !prompt) return null;
  // WHATWG URL parsing collapses a whole `.` or `..` segment before the route
  // ever sees it, so those two names would open some other conversation.
  if (prompt === "." || prompt === "..") return null;
  const segment = encodeURIComponent(encodeURIComponent(prompt));
  return `/live/conversations/${encodeURIComponent(downstream)}/${segment}`;
}

/**
 * Counterpart of the double encoding: the router hands the route a
 * once-decoded param, so one more decode recovers the raw key. A malformed
 * escape names no conversation, and the caller reports that instead of
 * resolving to a neighbour.
 */
export function decodePromptCacheKeySegment(value: string | null | undefined): string | null {
  if (value == null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function upstreamDetailPath(upstreamId: string): string {
  return `/live/upstreams/${encodeURIComponent(upstreamId)}`;
}
