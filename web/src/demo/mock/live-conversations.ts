import type { LiveActivePayload, LiveConversation, LiveRecord } from "../../features/live/contract";
import { demoConversationAffinity } from "./live-affinity";
import { inDemoWindow } from "./live-window";
import type { DemoState } from "./state";
import { rememberedAffinity } from "./transport-affinity";

export function makeConversations(
  records: LiveRecord[],
  now: number,
  state: DemoState,
  window = "24h",
  activeRecords: LiveActivePayload["records"] = [],
): LiveConversation[] {
  const groups = new Map<string, { rows: LiveRecord[]; active: LiveActivePayload["records"] }>();
  for (const record of records) {
    // The conversation view only presents real prompt-key conversations;
    // single requests remain visible through active/records.
    if (!record.prompt_cache_key) continue;
    const key = `${record.downstream_key_id ?? "none"}|${record.prompt_cache_key}`;
    const group = groups.get(key);
    if (group) group.rows.push(record);
    else groups.set(key, { rows: [record], active: [] });
  }
  for (const record of activeRecords) {
    if (!record.prompt_cache_key) continue;
    const key = `${record.downstream_key_id ?? "none"}|${record.prompt_cache_key}`;
    const group = groups.get(key);
    if (group) group.active.push(record);
    else groups.set(key, { rows: [], active: [record] });
  }
  const conversations: LiveConversation[] = [];
  for (const [key, group] of groups) {
    const { rows, active } = group;
    const workingRows = rows.filter((row) => inDemoWindow(row.occurred_at, now, "5m"));
    if (workingRows.length === 0 && active.length === 0) continue;
    const stats = rows
      .filter((row) => inDemoWindow(row.occurred_at, now, window))
      .sort((left, right) => Date.parse(right.occurred_at) - Date.parse(left.occurred_at));
    const first = rows[0] ?? active[0];
    if (!first) continue;
    const newest = stats[0];
    const oldest = stats[stats.length - 1];
    const success = stats.filter((row) => row.outcome === "success");
    const total = stats.reduce((sum, row) => sum + (row.total_tokens ?? 0), 0);
    const costKnownRequests = stats.filter((row) => row.cost_usd != null).length;
    const knownCost = stats.reduce(
      (sum, row) => (row.cost_usd == null ? sum : sum + row.cost_usd),
      0,
    );
    const activeTimes = active
      .map((record) => Date.parse(record.started_at ?? ""))
      .filter((at) => !Number.isNaN(at));
    const workingTimes = workingRows
      .map((record) => Date.parse(record.occurred_at))
      .filter((at) => !Number.isNaN(at));
    const fallbackTimes = activeTimes.length > 0 ? activeTimes : workingTimes;
    const fallbackFirst =
      fallbackTimes.length > 0
        ? new Date(Math.min(...fallbackTimes)).toISOString()
        : new Date(now).toISOString();
    const fallbackLast =
      fallbackTimes.length > 0
        ? new Date(Math.max(...fallbackTimes)).toISOString()
        : new Date(now).toISOString();
    const modelRows = [...stats, ...active];
    conversations.push({
      key,
      downstream_key_id: first.downstream_key_id ?? null,
      prompt_cache_key: first.prompt_cache_key ?? null,
      models: [
        ...new Set(modelRows.map((row) => row.resolved_model ?? row.requested_model ?? "—")),
      ],
      // A demo bind / clear / reset lives in the transport's affinity memory;
      // the frame reads it through the same key, or the card would show the plan
      // the just-written epoch already replaced.
      affinity: demoConversationAffinity(
        rows,
        state,
        rememberedAffinity(state, first.downstream_key_id, first.prompt_cache_key),
        active,
      ),
      requests: stats.length,
      success_requests: success.length,
      failure_requests: stats.length - success.length,
      total_tokens: total,
      input_tokens: Math.round(total * 0.6),
      cached_input_tokens: Math.round(total * 0.3),
      cached_input_tokens_paired: Math.round(total * 0.3),
      input_tokens_paired: Math.round(total * 0.6),
      cache_write_tokens: Math.round(total * 0.05),
      output_tokens: Math.round(total * 0.4),
      reasoning_tokens: 0,
      cost_usd: costKnownRequests === 0 ? null : knownCost,
      cost_known_requests: costKnownRequests,
      first_at: oldest?.occurred_at ?? fallbackFirst,
      last_at: newest?.occurred_at ?? fallbackLast,
      recent: stats.slice(0, 3),
      sparkline: [],
    });
  }
  return conversations;
}
