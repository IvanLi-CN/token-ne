import { describe, expect, it } from "vitest";
import type {
  LiveConversation,
  LiveRecord,
  UpstreamDetailConversation,
  UpstreamDetailModel,
  UpstreamDetailSection,
} from "../../features/live/contract";
import { demoLiveRecords } from "./live-records";
import { upstreamDetailPage } from "./live-upstream-detail";
import { createDemoState } from "./state";

const UPSTREAM = "demo-scene-upstream-walk";
const ELSEWHERE = "demo-scene-upstream-elsewhere";
const CAPTURED_MS = Date.parse("2026-12-07T10:00:00.000Z");
const CAPTURED_AT = new Date(CAPTURED_MS).toISOString();

const state = createDemoState("live");

function liveRecord(index: number, overrides: Partial<LiveRecord> = {}): LiveRecord {
  const [base] = demoLiveRecords(state, CAPTURED_MS, 1, index);
  return {
    ...base,
    occurred_at: new Date(CAPTURED_MS - index * 1_000).toISOString(),
    upstream_id: UPSTREAM,
    upstream_name: "演示上游",
    downstream_key_id: "demo-key",
    prompt_cache_key: `demo-cache-${index}`,
    outcome: "success",
    ...overrides,
  };
}

/** A conversation whose models may resolve to different upstreams. */
function conversationWith(
  record: LiveRecord,
  affinity: Array<{ model: string; target?: string | null }>,
): LiveConversation {
  return {
    key: `${record.downstream_key_id}|${record.prompt_cache_key}`,
    downstream_key_id: record.downstream_key_id ?? null,
    prompt_cache_key: record.prompt_cache_key ?? null,
    models: affinity.map((entry) => entry.model),
    requests: 1,
    success_requests: 1,
    failure_requests: 0,
    first_at: record.occurred_at,
    last_at: record.occurred_at,
    affinity: affinity.map((entry) => {
      const target = entry.target === undefined ? UPSTREAM : entry.target;
      return {
        model: entry.model,
        effective_upstream_id: target,
        effective_upstream_name: target === null ? null : "演示上游",
        source: target === null ? ("fresh" as const) : ("exact" as const),
        generation: target === null ? null : 1,
      };
    }),
  };
}

/** Every row of one section, walked page by page through the cursor. */
function walk(
  section: UpstreamDetailSection,
  records: LiveRecord[],
  conversations: LiveConversation[],
): string[] {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const payload = upstreamDetailPage({
      params: {
        upstream_id: UPSTREAM,
        section,
        limit: 20,
        ...(cursor === null ? {} : { cursor }),
      },
      records,
      conversations,
      capturedAt: CAPTURED_AT,
      dayStart: CAPTURED_MS - 86_400_000,
    });
    const rows: Array<UpstreamDetailModel | UpstreamDetailConversation> =
      section === "models" ? (payload.models ?? []) : (payload.conversations ?? []);
    seen.push(...rows.map((row) => ("model" in row ? row.model : row.key)));
    cursor = payload.next_cursor ?? null;
    if (cursor === null) break;
  }
  return seen;
}

describe("demo upstream detail aggregate", () => {
  it("returns every model row exactly once across the whole cursor walk", () => {
    // 21 rows cross the 20-row page boundary; a skipped boundary row would be
    // missing from the walk.
    const records = Array.from({ length: 21 }, (_, index) =>
      liveRecord(index, {
        requested_model: `demo-model-${index}`,
        resolved_model: `demo-model-${index}`,
      }),
    );
    const conversations = records.map((record, index) =>
      conversationWith(record, [{ model: `demo-model-${index}` }]),
    );
    const seen = walk("models", records, conversations);
    expect(seen).toHaveLength(21);
    expect(new Set(seen).size).toBe(21);
  });

  it("returns every conversation row exactly once across the whole cursor walk", () => {
    const records = Array.from({ length: 21 }, (_, index) => liveRecord(index));
    const conversations = records.map((record, index) =>
      conversationWith(record, [{ model: `demo-model-${index}` }]),
    );
    const seen = walk("conversations", records, conversations);
    expect(seen).toHaveLength(21);
    expect(new Set(seen).size).toBe(21);
  });

  it("counts every call that landed on the upstream, member or not", () => {
    const member = liveRecord(1, { resolved_model: "demo-model-member" });
    // A call in no conversation has no row of its own, but a member model that
    // served it still counts the call.
    const orphanOfMember = liveRecord(2, {
      resolved_model: "demo-model-member",
      prompt_cache_key: null,
    });
    // A model only that unbound call ever named is not one of the upstream's
    // models, so production renders no row for it at all.
    const orphanModel = liveRecord(3, {
      resolved_model: "demo-model-orphan",
      prompt_cache_key: null,
    });
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "models", limit: 20 },
      records: [member, orphanOfMember, orphanModel],
      conversations: [conversationWith(member, [{ model: "demo-model-member" }])],
      capturedAt: CAPTURED_AT,
      dayStart: CAPTURED_MS - 86_400_000,
    });
    const byModel = new Map((payload.models ?? []).map((row) => [row.model, row.requests]));
    expect([...byModel.keys()]).toEqual(["demo-model-member"]);
    expect(byModel.get("demo-model-member")).toBe(2);
  });

  it("lists a member model that never landed on the upstream", () => {
    const served = liveRecord(1, { resolved_model: "demo-model-served" });
    const conversation = conversationWith(served, [
      { model: "demo-model-served" },
      { model: "demo-model-elsewhere", target: ELSEWHERE },
    ]);
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "models", limit: 20 },
      records: [served],
      conversations: [conversation],
      capturedAt: CAPTURED_AT,
      dayStart: CAPTURED_MS - 86_400_000,
    });
    expect((payload.models ?? []).map((row) => row.model)).toEqual([
      "demo-model-elsewhere",
      "demo-model-served",
    ]);
    // The row exists because the conversation resolves the model here, and its
    // figures stay honest zeros because no call of it landed here.
    const elsewhere = (payload.models ?? []).find((row) => row.model === "demo-model-elsewhere");
    expect(elsewhere?.requests).toBe(0);
    expect(elsewhere?.last_at).toBeNull();
    expect(payload.metrics?.find((entry) => entry.key === "demo-model-elsewhere")?.m5).toEqual({
      ttft_avg_ms: null,
      ttft_p95_ms: null,
      ttfb_avg_ms: null,
      ttfb_p95_ms: null,
      duration_avg_ms: null,
      duration_p95_ms: null,
    });
  });

  it("cuts the p95 with the interpolation the server uses", () => {
    // Two rows a whole percentile rule apart: `percentile_cont` reads 3677.15
    // where the nearest-rank rule would have read the upper row's 3837.
    const slow = liveRecord(1, { duration_ms: 3_837, ttft_ms: 3_837 });
    const fast = liveRecord(2, {
      prompt_cache_key: slow.prompt_cache_key,
      duration_ms: 640,
      ttft_ms: 640,
    });
    const conversation = conversationWith(slow, [{ model: "demo-model-p95" }]);
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "conversations", limit: 20 },
      records: [slow, fast],
      conversations: [conversation],
      capturedAt: CAPTURED_AT,
      dayStart: CAPTURED_MS - 86_400_000,
    });
    const m5 = payload.metrics?.find((entry) => entry.key === conversation.key)?.m5;
    expect(m5?.ttft_p95_ms).toBeCloseTo(3_677.15, 6);
    expect(m5?.duration_p95_ms).toBeCloseTo(3_677.15, 6);
    expect(m5?.duration_avg_ms).toBe(Math.round((3_837 + 640) / 2));
  });

  it("reports no time for a member whose calls all landed on another upstream", () => {
    const elsewhere = liveRecord(1, { upstream_id: ELSEWHERE });
    const onThisUpstream = liveRecord(2);
    const conversation = conversationWith(elsewhere, [{ model: "demo-model-elsewhere" }]);
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "conversations", limit: 20 },
      records: [elsewhere, onThisUpstream],
      conversations: [conversation],
      capturedAt: CAPTURED_AT,
      dayStart: CAPTURED_MS - 86_400_000,
    });
    const row = (payload.conversations ?? []).find((entry) => entry.key === conversation.key);
    expect(row).toBeDefined();
    expect(row?.requests).toBe(0);
    // The conversation's own last call belongs to ELSEWHERE; reporting it here
    // would attribute another upstream's call to this one.
    expect(row?.last_at).toBeNull();
  });
});
