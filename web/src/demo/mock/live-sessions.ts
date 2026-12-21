import type { LiveConversation, LiveSessionsPayload } from "../../features/live/contract";

const IDLE_AFTER_MS = 5 * 60 * 1000;

function statusValues(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean);
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function encodeOffset(offset: number): string {
  return btoa(JSON.stringify({ offset }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeOffset(raw: string): number {
  try {
    const decoded = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = JSON.parse(decoded) as { offset?: unknown };
    return typeof parsed.offset === "number" &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
      ? parsed.offset
      : 0;
  } catch {
    return 0;
  }
}

function inferredStatus(conversation: LiveConversation, capturedAt: string): "active" | "idle" {
  const last = Date.parse(conversation.last_at ?? "");
  const captured = Date.parse(capturedAt);
  if (!Number.isFinite(last) || !Number.isFinite(captured)) return "active";
  return captured - last > IDLE_AFTER_MS ? "idle" : "active";
}

function resolvedStatus(
  conversation: LiveConversation,
  capturedAt: string,
): { status: NonNullable<LiveConversation["status"]>; statusInferred: boolean } {
  const explicit = conversation.status;
  const ompStatus = conversation.omp?.status;
  if (explicit === "ended" || conversation.ended_at || ompStatus === "ended") {
    return { status: "ended", statusInferred: false };
  }
  if (explicit && conversation.status_inferred !== true) {
    return { status: explicit, statusInferred: false };
  }
  if (
    ompStatus === "active" ||
    ompStatus === "idle" ||
    ompStatus === "ended" ||
    ompStatus === "unknown"
  ) {
    return { status: ompStatus, statusInferred: false };
  }
  return { status: inferredStatus(conversation, capturedAt), statusInferred: true };
}

export function persistentSessionsPayload(
  conversations: LiveConversation[],
  params: Record<string, unknown> | undefined,
  capturedAt: string,
): LiveSessionsPayload {
  const requestedLimit = typeof params?.limit === "number" ? params.limit : 20;
  const limit = requestedLimit === 50 || requestedLimit === 100 ? requestedLimit : 20;
  const sort = typeof params?.sort === "string" ? params.sort : "last_activity";
  const statuses = statusValues(params?.status);
  const source = typeof params?.source === "string" ? params.source.trim() : "";
  const modelFilter = typeof params?.model === "string" ? params.model.trim().toLowerCase() : "";
  const query = typeof params?.q === "string" ? params.q.trim().toLowerCase() : "";
  const from = typeof params?.from === "string" ? Date.parse(params.from) : Number.NaN;
  const to = typeof params?.to === "string" ? Date.parse(params.to) : Number.NaN;

  const normalized = conversations.map((conversation) => {
    const resolved = resolvedStatus(conversation, capturedAt);
    return {
      ...conversation,
      session_key: conversation.session_key ?? conversation.prompt_cache_key ?? conversation.key,
      source: (conversation.source ?? "gateway") as "gateway" | "omp",
      status: resolved.status,
      status_inferred: resolved.statusInferred,
      omp: conversation.omp ?? null,
    };
  });

  const filtered = normalized.filter((conversation) => {
    if (statuses.length > 0 && !statuses.includes(conversation.status)) return false;
    if (source && conversation.source !== source) return false;
    if (modelFilter) {
      const models = [conversation.model, ...(conversation.models ?? [])].filter(
        (value): value is string => typeof value === "string",
      );
      if (!models.some((model) => model.toLowerCase() === modelFilter)) return false;
    }
    if (query) {
      const haystack = [
        conversation.title,
        conversation.cwd,
        conversation.project_label,
        conversation.session_key,
        conversation.prompt_cache_key,
      ]
        .filter((value): value is string => typeof value === "string")
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    const last = Date.parse(conversation.last_at ?? "");
    if (Number.isFinite(from) && (!Number.isFinite(last) || last < from)) return false;
    if (Number.isFinite(to) && (!Number.isFinite(last) || last >= to)) return false;
    return true;
  });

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
  const sorted = [...filtered].sort((a, b) => sortValue(b) - sortValue(a));
  const offset = typeof params?.cursor === "string" ? decodeOffset(params.cursor) : 0;
  const page = sorted.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < sorted.length;
  return {
    captured_at: capturedAt,
    conversations: page,
    has_more: hasMore,
    next_cursor: hasMore ? encodeOffset(nextOffset) : undefined,
  };
}
