import type { LiveConversation } from "./contract";

/**
 * Addresses of the live detail pages, built in one place so a card, a list row
 * and a page never disagree about a segment (REQ-LIVE-027/028).
 *
 * The prompt cache key is raw, so it travels as one percent-encoded segment:
 * the document policy that keeps it out of `Referer` is in `web/index.html`.
 */

/**
 * Keys whose path segment cannot be decoded back to itself. WHATWG URL parsing
 * collapses dot segments (so `.` and `..` never reach the route), and the
 * router decodes a segment before matching, which turns a literal `%2F` into a
 * separator — a link that would resolve to a different conversation. Callers
 * render plain text instead of an address they cannot honour.
 */
function representablePromptKey(prompt: string) {
  return prompt !== "." && prompt !== ".." && !/%2f/i.test(prompt);
}

export function conversationDetailPath(
  conversation: Pick<LiveConversation, "downstream_key_id" | "prompt_cache_key">,
): string | null {
  const { downstream_key_id: downstream, prompt_cache_key: prompt } = conversation;
  // A conversation without both parts has no affinity key and therefore no
  // detail page; callers must not render a `/null` link (REQ-LIVE-010).
  if (!downstream || !prompt) return null;
  if (!representablePromptKey(prompt)) return null;
  return `/live/conversations/${encodeURIComponent(downstream)}/${encodeURIComponent(prompt)}`;
}

export function upstreamDetailPath(upstreamId: string): string {
  return `/live/upstreams/${encodeURIComponent(upstreamId)}`;
}
