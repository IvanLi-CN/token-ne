import type { LiveConversation, LiveSessionsPayload } from "../../features/live/contract";

const IDLE_AFTER_MS = 5 * 60 * 1000;
const END_AFTER_MS = 30 * 60 * 1000;
type SessionSort = "last_activity" | "created_at" | "tokens" | "cost";
const SESSION_SORTS: readonly SessionSort[] = ["last_activity", "created_at", "tokens", "cost"];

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

function base64UrlEncode(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(raw: string): unknown {
  const pad = raw.length % 4 === 0 ? "" : "=".repeat(4 - (raw.length % 4));
  const binary = atob(raw.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

interface SessionCursor {
  s: SessionSort;
  v: number;
  id: string;
}

function encodeCursor(sort: SessionSort, value: number, id: string): string {
  return base64UrlEncode({ s: sort, v: String(value), id });
}

function decodeCursor(raw: string): SessionCursor | null {
  try {
    const parsed = base64UrlDecode(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.s !== "string" || !SESSION_SORTS.includes(record.s as SessionSort))
      return null;
    if (typeof record.v !== "string" || typeof record.id !== "string" || record.id === "")
      return null;
    const value = Number(record.v);
    if (!Number.isFinite(value)) return null;
    return { s: record.s as SessionSort, v: value, id: record.id };
  } catch {
    return null;
  }
}

function inferredStatus(
  conversation: LiveConversation,
  capturedAt: string,
): "active" | "idle" | "unknown" {
  const last = Date.parse(conversation.last_at ?? "");
  const captured = Date.parse(capturedAt);
  if (!Number.isFinite(last) || !Number.isFinite(captured)) return "unknown";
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
  const configured =
    explicit && conversation.status_inferred !== true
      ? explicit
      : ompStatus === "active" || ompStatus === "idle" || ompStatus === "unknown"
        ? ompStatus
        : null;
  if (configured) {
    if (configured === "unknown") return { status: "unknown", statusInferred: false };
    const last = Date.parse(conversation.last_at ?? "");
    const captured = Date.parse(capturedAt);
    if (Number.isFinite(last) && Number.isFinite(captured)) {
      const age = captured - last;
      const pluginReported =
        conversation.source === "omp" ||
        Boolean(ompStatus) ||
        Boolean(conversation.plugin_reported_at);
      if (pluginReported && age > END_AFTER_MS) {
        return { status: "ended", statusInferred: false };
      }
      if (age > IDLE_AFTER_MS) return { status: "idle", statusInferred: false };
    }
    return { status: configured, statusInferred: false };
  }
  return { status: inferredStatus(conversation, capturedAt), statusInferred: true };
}

function sortValue(conversation: LiveConversation, sort: SessionSort): number {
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
}

function compareSessions(
  left: LiveConversation,
  right: LiveConversation,
  sort: SessionSort,
): number {
  const a = sortValue(left, sort);
  const b = sortValue(right, sort);
  if (a !== b) return b - a;
  return right.key.localeCompare(left.key);
}

function comesAfterCursor(
  conversation: LiveConversation,
  cursor: SessionCursor,
  sort: SessionSort,
): boolean {
  const value = sortValue(conversation, sort);
  if (value !== cursor.v) return value < cursor.v;
  return conversation.key.localeCompare(cursor.id) < 0;
}

export function persistentSessionsPayload(
  conversations: LiveConversation[],
  params: Record<string, unknown> | undefined,
  capturedAt: string,
): LiveSessionsPayload {
  const requestedLimit = typeof params?.limit === "number" ? params.limit : 20;
  const limit = requestedLimit === 50 || requestedLimit === 100 ? requestedLimit : 20;
  const requestedSort = typeof params?.sort === "string" ? params.sort : "last_activity";
  const sort: SessionSort = SESSION_SORTS.includes(requestedSort as SessionSort)
    ? (requestedSort as SessionSort)
    : "last_activity";
  const statuses = statusValues(params?.status);
  const source = typeof params?.source === "string" ? params.source.trim() : "";
  const modelFilter = typeof params?.model === "string" ? params.model.trim() : "";
  const query = typeof params?.q === "string" ? params.q.trim().toLowerCase() : "";
  const from = typeof params?.from === "string" ? Date.parse(params.from) : Number.NaN;
  const to = typeof params?.to === "string" ? Date.parse(params.to) : Number.NaN;

  const normalized = conversations.map((conversation) => {
    const resolved = resolvedStatus(conversation, capturedAt);
    const next: LiveConversation = {
      ...conversation,
      session_key: conversation.session_key ?? conversation.prompt_cache_key ?? conversation.key,
      source: (conversation.source ?? "gateway") as "gateway" | "omp",
      status: resolved.status,
      status_inferred: resolved.statusInferred,
      omp: conversation.omp ?? null,
    };
    delete next.recent;
    return next;
  });

  const filtered = normalized.filter((conversation) => {
    if (statuses.length > 0 && !statuses.includes(conversation.status ?? "")) return false;
    if (source && conversation.source !== source) return false;
    if (modelFilter) {
      const models = [conversation.model, ...(conversation.models ?? [])].filter(
        (value): value is string => typeof value === "string",
      );
      if (!models.some((model) => model === modelFilter)) return false;
    }
    if (query) {
      const fields = [
        conversation.title,
        conversation.cwd,
        conversation.project_label,
        conversation.session_key,
        conversation.prompt_cache_key,
      ];
      const matches = fields.some(
        (value) => typeof value === "string" && value.toLowerCase().includes(query),
      );
      if (!matches) return false;
    }
    const last = Date.parse(conversation.last_at ?? "");
    if (Number.isFinite(from) && (!Number.isFinite(last) || last < from)) return false;
    if (Number.isFinite(to) && (!Number.isFinite(last) || last >= to)) return false;
    return true;
  });

  const sorted = [...filtered].sort((left, right) => compareSessions(left, right, sort));
  const rawCursor =
    typeof params?.cursor === "string" && params.cursor !== "" ? params.cursor : null;
  let cursor: SessionCursor | null = null;
  if (rawCursor) {
    cursor = decodeCursor(rawCursor);
    if (!cursor || cursor.s !== sort) {
      return { captured_at: capturedAt, conversations: [], has_more: false };
    }
  }
  const remaining = cursor
    ? sorted.filter((conversation) => comesAfterCursor(conversation, cursor, sort))
    : sorted;
  const page = remaining.slice(0, limit);
  const hasMore = remaining.length > limit;
  const last = page[page.length - 1];
  return {
    captured_at: capturedAt,
    conversations: page,
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor(sort, sortValue(last, sort), last.key) : undefined,
  };
}
