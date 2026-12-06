import type {
  LiveConversation,
  LiveRecord,
  LiveUpstreamDetailPayload,
  UpstreamDetailConversation,
  UpstreamDetailLatency,
  UpstreamDetailMetrics,
  UpstreamDetailModel,
  UpstreamDetailSection,
} from "../../features/live/contract";
import { fixtureId } from "./fixture-kit";
import { percentile } from "./usage";

const FIVE_MINUTES = 5 * 60_000;
const LIMITS = [20, 50, 100];

/** Cursor shape shared with the requests mock: `<prefix>-<offset>`. */
function cursorOffset(cursor: string | null): number {
  const match = cursor?.match(/-(\d+)$/);
  return match ? Number(match[1]) : 0;
}

/** Sum of the known readings, or `null` when every reading is unknown. */
function sumOrNull(values: Array<number | null | undefined>): number | null {
  const known = values.filter((value): value is number => value != null);
  return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
}

function latestAt(rows: LiveRecord[], fallback?: string | null): string | null {
  return (
    rows.reduce<string | null>(
      (latest, row) => (latest === null || row.occurred_at > latest ? row.occurred_at : latest),
      null,
    ) ??
    fallback ??
    null
  );
}

function metricBlock(rows: LiveRecord[]): UpstreamDetailLatency {
  const readings = (value: (row: LiveRecord) => number | null | undefined) =>
    rows.map(value).filter((item): item is number => item != null);
  const ttft = readings((row) => row.ttft_ms);
  const ttfb = readings((row) => row.upstream_ttfb_ms);
  const duration = readings((row) => row.duration_ms);
  const average = (values: number[]) =>
    values.length === 0
      ? null
      : Math.round(values.reduce((total, value) => total + value, 0) / values.length);
  return {
    ttft_avg_ms: average(ttft),
    ttft_p95_ms: percentile(ttft, 0.95),
    ttfb_avg_ms: average(ttfb),
    ttfb_p95_ms: percentile(ttfb, 0.95),
    duration_avg_ms: average(duration),
    duration_p95_ms: percentile(duration, 0.95),
  };
}

/** `Conversation.key` of the live snapshot, as the record carries it. */
function conversationKeyOf(record: LiveRecord): string {
  return `${record.downstream_key_id ?? "none"}|${record.prompt_cache_key ?? ""}`;
}

interface Member {
  conversation: LiveConversation;
  models: string[];
  /** Calls that actually landed on this upstream, never the conversation total. */
  landed: LiveRecord[];
}

function membersOf(
  conversations: LiveConversation[],
  records: LiveRecord[],
  upstreamId: string,
): Member[] {
  return conversations
    .filter((conversation) =>
      (conversation.affinity ?? []).some((entry) => entry.effective_upstream_id === upstreamId),
    )
    .map((conversation) => {
      const landed = records.filter(
        (record) =>
          record.upstream_id === upstreamId && conversationKeyOf(record) === conversation.key,
      );
      const bound = (conversation.affinity ?? [])
        .filter((entry) => entry.effective_upstream_id === upstreamId)
        .map((entry) => entry.model);
      const models = [
        ...new Set([
          ...bound,
          ...landed.map((record) => record.resolved_model ?? record.requested_model ?? "—"),
        ]),
      ].sort();
      return { conversation, models, landed };
    });
}

function modelNameOf(record: LiveRecord): string {
  return record.resolved_model ?? record.requested_model ?? "—";
}

/**
 * Demo payload of `live.upstream-detail`. Membership comes from the same
 * 5-minute affinity snapshot as `live.conversations`, while every aggregate and
 * metric counts only calls whose `upstream_id` is this upstream (REQ-LIVE-028).
 */
export function upstreamDetailPage({
  params,
  records,
  conversations,
  capturedAt,
  dayStart,
}: {
  params: Record<string, unknown> | undefined;
  records: LiveRecord[];
  conversations: LiveConversation[];
  capturedAt: string;
  /** Business-zone day start the `today` block is cut at (REQ-LIVE-028). */
  dayStart: number;
}): LiveUpstreamDetailPayload {
  const upstreamId = typeof params?.upstream_id === "string" ? params.upstream_id : "";
  const section: UpstreamDetailSection = params?.section === "models" ? "models" : "conversations";
  const limitParam = params?.limit;
  const limit =
    typeof limitParam === "number" && LIMITS.includes(limitParam) ? limitParam : LIMITS[0];
  const offset = cursorOffset(typeof params?.cursor === "string" ? params.cursor : null);
  const capturedAtMs = Date.parse(capturedAt);
  const inWindow = (rows: LiveRecord[]) =>
    metricBlock(
      rows.filter((record) => capturedAtMs - Date.parse(record.occurred_at) <= FIVE_MINUTES),
    );
  const today = (rows: LiveRecord[]) =>
    metricBlock(rows.filter((record) => Date.parse(record.occurred_at) >= dayStart));

  const members = membersOf(conversations, records, upstreamId);
  const conversationRows: UpstreamDetailConversation[] = members.map((member) => {
    const failed = member.landed.filter((record) => record.outcome !== "success").length;
    return {
      key: member.conversation.key,
      downstream_key_id: member.conversation.downstream_key_id ?? null,
      prompt_cache_key: member.conversation.prompt_cache_key ?? null,
      models: member.models,
      requests: member.landed.length,
      success_requests: member.landed.length - failed,
      failure_requests: failed,
      total_tokens: sumOrNull(member.landed.map((record) => record.total_tokens)),
      cached_input_tokens: sumOrNull(member.landed.map((record) => record.cached_input_tokens)),
      cost_usd: sumOrNull(member.landed.map((record) => record.cost_usd)),
      last_at: latestAt(member.landed, member.conversation.last_at),
    };
  });

  const memberKeys = new Set(members.map((member) => member.conversation.key));
  const modelRows: UpstreamDetailModel[] = [...new Set(members.flatMap((member) => member.models))]
    .sort()
    .map((model) => {
      const landed = records.filter(
        (record) =>
          record.upstream_id === upstreamId &&
          memberKeys.has(conversationKeyOf(record)) &&
          modelNameOf(record) === model,
      );
      return {
        model,
        requests: landed.length,
        total_tokens: sumOrNull(landed.map((record) => record.total_tokens)),
        cached_input_tokens: sumOrNull(landed.map((record) => record.cached_input_tokens)),
        cost_usd: sumOrNull(landed.map((record) => record.cost_usd)),
        last_at: latestAt(landed),
      };
    });

  const allRows = section === "models" ? modelRows : conversationRows;
  const pageConversations = conversationRows.slice(offset, offset + limit);
  const pageModels = modelRows.slice(offset, offset + limit);
  const next =
    offset + limit < allRows.length ? fixtureId("upstream-detail-cursor", offset + limit) : null;
  const metrics: UpstreamDetailMetrics[] =
    section === "models"
      ? pageModels.map((row) => {
          const landed = records.filter(
            (record) =>
              record.upstream_id === upstreamId &&
              memberKeys.has(conversationKeyOf(record)) &&
              modelNameOf(record) === row.model,
          );
          return {
            scope: "model" as const,
            key: row.model,
            m5: inWindow(landed),
            today: today(landed),
          };
        })
      : pageConversations.map((row) => {
          const landed = records.filter(
            (record) => record.upstream_id === upstreamId && conversationKeyOf(record) === row.key,
          );
          return {
            scope: "conversation" as const,
            key: row.key,
            m5: inWindow(landed),
            today: today(landed),
          };
        });

  return {
    captured_at: capturedAt,
    upstream_id: upstreamId,
    section,
    limit,
    next_cursor: next,
    has_more: next !== null,
    truncated: 0,
    ...(section === "models" ? { models: pageModels } : { conversations: pageConversations }),
    metrics,
  };
}
