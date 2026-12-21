import type { LiveConversation, LiveSessionsPayload } from "../../features/live/contract";

export function persistentSessionsPayload(
  conversations: LiveConversation[],
  params: Record<string, unknown> | undefined,
  capturedAt: string,
): LiveSessionsPayload {
  const limit = typeof params?.limit === "number" ? params.limit : 20;
  const sort = typeof params?.sort === "string" ? params.sort : "last_activity";
  const sortValue = (conversation: LiveConversation) => {
    switch (sort) {
      case "cost":
        return conversation.cost_usd ?? -1;
      case "tokens":
        return conversation.total_tokens ?? 0;
      case "created_at":
        return Date.parse(conversation.first_at ?? "") || 0;
      default:
        return Date.parse(conversation.last_at ?? "") || 0;
    }
  };
  const sorted = [...conversations].sort((a, b) => sortValue(b) - sortValue(a));
  return {
    captured_at: capturedAt,
    conversations: sorted.slice(0, limit).map((conversation) => ({
      ...conversation,
      session_key: conversation.prompt_cache_key ?? conversation.key,
      source: "gateway" as const,
      status: "active" as const,
      status_inferred: true,
      omp: null,
    })),
    has_more: sorted.length > limit,
  };
}
