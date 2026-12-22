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
import type { DemoRecord } from "./live-records";
import { demoWindowSpan } from "./live-window";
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

/** Newest of the rows' own calls; `null` when this scope has no call at all. */
function latestAt(rows: LiveRecord[]): string | null {
  return rows.reduce<string | null>(
    (latest, row) => (latest === null || row.occurred_at > latest ? row.occurred_at : latest),
    null,
  );
}

/** Earliest of the rows' own calls; `null` when this scope has no call at all. */
function earliestAt(rows: LiveRecord[]): string | null {
  return rows.reduce<string | null>(
    (earliest, row) =>
      earliest === null || row.occurred_at < earliest ? row.occurred_at : earliest,
    null,
  );
}

function sumKnown(
  rows: LiveRecord[],
  value: (row: LiveRecord) => number | null | undefined,
): number {
  return rows.reduce((total, row) => total + (value(row) ?? 0), 0);
}

function metricBlock(rows: LiveRecord[]): UpstreamDetailLatency {
  const readings = (value: (row: LiveRecord) => number | null | undefined) =>
    rows.map(value).filter((item): item is number => item != null);
  const ttft = readings((row) => row.ttft_ms);
  const ttfb = readings((row) => (row as DemoRecord).upstream_ttfb_ms);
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
  key: string;
  downstream_key_id: string | null;
  prompt_cache_key: string | null;
  /** Every model of the conversation, whatever upstream each one served. */
  models: string[];
  /** Calls that actually landed on this upstream, never the conversation total. */
  landed: LiveRecord[];
}

function membersOf(
  conversations: LiveConversation[],
  records: LiveRecord[],
  upstreamId: string,
  inSelectedWindow: (record: LiveRecord) => boolean,
): Member[] {
  const byKey = new Map<string, Member>();
  for (const conversation of conversations) {
    if (
      !(conversation.affinity ?? []).some((entry) => entry.effective_upstream_id === upstreamId)
    ) {
      continue;
    }
    const landed = records.filter(
      (record) =>
        record.upstream_id === upstreamId && conversationKeyOf(record) === conversation.key,
    );
    const landedModels = landed.filter(inSelectedWindow).map(modelNameOf);
    const affinityModels = (conversation.affinity ?? []).map((entry) => entry.model);
    byKey.set(conversation.key, {
      key: conversation.key,
      downstream_key_id: conversation.downstream_key_id ?? null,
      prompt_cache_key: conversation.prompt_cache_key ?? null,
      models: [...new Set([...affinityModels, ...landedModels])].sort(),
      landed,
    });
  }
  // The server unions selected-window landed conversations with the affinity
  // snapshot: a conversation whose binding points elsewhere still has a row
  // when it actually landed calls on this upstream.
  for (const record of records) {
    if (record.upstream_id !== upstreamId || !inSelectedWindow(record)) continue;
    if (!record.downstream_key_id || !record.prompt_cache_key) continue;
    const key = conversationKeyOf(record);
    if (byKey.has(key)) continue;
    const landed = records.filter(
      (row) => row.upstream_id === upstreamId && conversationKeyOf(row) === key,
    );
    byKey.set(key, {
      key,
      downstream_key_id: record.downstream_key_id,
      prompt_cache_key: record.prompt_cache_key,
      models: [...new Set(landed.filter(inSelectedWindow).map(modelNameOf))].sort(),
      landed,
    });
  }
  return [...byKey.values()];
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
}: {
  params: Record<string, unknown> | undefined;
  records: LiveRecord[];
  conversations: LiveConversation[];
  capturedAt: string;
}): LiveUpstreamDetailPayload {
  const upstreamId = typeof params?.upstream_id === "string" ? params.upstream_id : "";
  const section: UpstreamDetailSection = params?.section === "models" ? "models" : "conversations";
  const window = typeof params?.window === "string" ? params.window : "24h";
  const limitParam = params?.limit;
  const limit =
    typeof limitParam === "number" && LIMITS.includes(limitParam) ? limitParam : LIMITS[0];
  const offset = cursorOffset(typeof params?.cursor === "string" ? params.cursor : null);
  const capturedAtMs = Date.parse(capturedAt);
  const inWindow = (rows: LiveRecord[]) =>
    metricBlock(
      rows.filter((record) => {
        const at = Date.parse(record.occurred_at);
        return !Number.isNaN(at) && at >= capturedAtMs - FIVE_MINUTES && at < capturedAtMs;
      }),
    );
  const span = demoWindowSpan(window);
  const from = span === null ? Number.NEGATIVE_INFINITY : capturedAtMs - span;
  const inSelectedWindow = (record: LiveRecord) => {
    const at = Date.parse(record.occurred_at);
    return !Number.isNaN(at) && at >= from && at < capturedAtMs;
  };
  const selectedWindow = (rows: LiveRecord[]) => metricBlock(rows.filter(inSelectedWindow));

  const members = membersOf(conversations, records, upstreamId, inSelectedWindow);
  const conversationRows: UpstreamDetailConversation[] = members.map((member) => {
    const landed = member.landed.filter(inSelectedWindow);
    const failed = landed.filter((record) => record.outcome !== "success").length;
    return {
      key: member.key,
      downstream_key_id: member.downstream_key_id,
      prompt_cache_key: member.prompt_cache_key,
      models: member.models,
      requests: landed.length,
      success_requests: landed.length - failed,
      failure_requests: failed,
      total_tokens: sumOrNull(landed.map((record) => record.total_tokens)) ?? 0,
      cached_input_tokens: sumOrNull(landed.map((record) => record.cached_input_tokens)) ?? 0,
      cached_input_tokens_paired: sumKnown(landed, (record) =>
        record.input_tokens == null ? null : record.cached_input_tokens,
      ),
      input_tokens_paired: sumKnown(landed, (record) =>
        record.cached_input_tokens == null ? null : record.input_tokens,
      ),
      cost_usd: sumOrNull(landed.map((record) => record.cost_usd)),
      cost_known_requests: landed.filter((record) => record.cost_usd != null).length,
      // A row that landed nothing here has no time of its own: the
      // conversation's overall last call may belong to another upstream, and
      // reporting it here would attribute that call to this one (REQ-LIVE-028).
      first_at: earliestAt(landed),
      last_at: latestAt(landed),
    };
  });

  // The rows are the member conversations' model set — the server takes them
  // from the tick's snapshot, not from what landed here — while each row's
  // figures count every call of that model on this upstream, member or not: a
  // call in no conversation has no row of its own, and a member model that
  // never landed here keeps a row with honest zeros (REQ-LIVE-028).
  const landedByModel = new Map<string, LiveRecord[]>();
  for (const record of records) {
    if (record.upstream_id !== upstreamId) continue;
    if (!inSelectedWindow(record)) continue;
    const model = modelNameOf(record);
    const landed = landedByModel.get(model);
    if (landed) landed.push(record);
    else landedByModel.set(model, [record]);
  }
  const modelRows: UpstreamDetailModel[] = [
    ...new Set([...members.flatMap((member) => member.models), ...landedByModel.keys()]),
  ]
    .sort()
    .map((model) => {
      const landed = landedByModel.get(model) ?? [];
      return {
        model,
        requests: landed.length,
        total_tokens: sumOrNull(landed.map((record) => record.total_tokens)) ?? 0,
        cached_input_tokens: sumOrNull(landed.map((record) => record.cached_input_tokens)) ?? 0,
        cached_input_tokens_paired: sumKnown(landed, (record) =>
          record.input_tokens == null ? null : record.cached_input_tokens,
        ),
        input_tokens_paired: sumKnown(landed, (record) =>
          record.cached_input_tokens == null ? null : record.input_tokens,
        ),
        cost_usd: sumOrNull(landed.map((record) => record.cost_usd)),
        cost_known_requests: landed.filter((record) => record.cost_usd != null).length,
        last_at: latestAt(landed),
      };
    });

  const allRows = section === "models" ? modelRows : conversationRows;
  const pageConversations = conversationRows.slice(offset, offset + limit);
  const pageModels = modelRows.slice(offset, offset + limit);
  // `fixtureId` numbers from 1, so the string decodes to one more than the
  // index handed in: the value that means "next offset" is `offset + limit - 1`
  // (`offset + limit` skipped the row at every page boundary).
  const next =
    offset + limit < allRows.length
      ? fixtureId("upstream-detail-cursor", offset + limit - 1)
      : null;
  const metrics: UpstreamDetailMetrics[] =
    section === "models"
      ? pageModels.map((row) => {
          const landed = landedByModel.get(row.model) ?? [];
          return {
            scope: "model" as const,
            key: row.model,
            m5: inWindow(landed),
            window: selectedWindow(landed),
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
            window: selectedWindow(landed),
          };
        });

  return {
    captured_at: capturedAt,
    upstream_id: upstreamId,
    section,
    window,
    limit,
    next_cursor: next,
    has_more: next !== null,
    truncated: 0,
    window_truncated: false,
    ...(section === "models" ? { models: pageModels } : { conversations: pageConversations }),
    metrics,
  };
}
