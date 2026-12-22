import type { LiveConversation } from "../../features/live/contract";
import { demoConversations } from "./live";
import { json, notFound, type Route } from "./transport-http";

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function conversationDetail(
  state: Parameters<typeof demoConversations>[0],
  downstreamKeyID: string,
  sessionKey: string,
): LiveConversation | null {
  const conversation = demoConversations(state).find(
    (item) =>
      item.downstream_key_id === downstreamKeyID &&
      (item.prompt_cache_key === sessionKey || item.session_key === sessionKey),
  );
  if (!conversation) return null;
  return {
    ...conversation,
    session_key: conversation.session_key ?? conversation.prompt_cache_key ?? conversation.key,
    source: conversation.source ?? "gateway",
    metadata_linkage: conversation.metadata_linkage ?? "none",
    omp: conversation.omp ?? null,
    affinity: conversation.affinity ?? [],
  };
}

export const conversationRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/conversations\/[^/]+\/[^/]+$/,
    handler: (state, call) => {
      const segments = call.path.split("/");
      const downstreamKeyID = decodeSegment(segments[2] ?? "");
      const sessionKey = decodeSegment(segments[3] ?? "");
      if (!downstreamKeyID || !sessionKey) return notFound("会话");
      const detail = conversationDetail(state, downstreamKeyID, sessionKey);
      return detail ? json(detail) : notFound("会话");
    },
  },
];
