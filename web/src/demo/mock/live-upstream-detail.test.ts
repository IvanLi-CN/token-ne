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
    // A model only that unbound call named is still a landed model of this
    // upstream, so it gets its own row like production's model page.
    const orphanModel = liveRecord(3, {
      resolved_model: "demo-model-orphan",
      prompt_cache_key: null,
    });
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "models", limit: 20 },
      records: [member, orphanOfMember, orphanModel],
      conversations: [conversationWith(member, [{ model: "demo-model-member" }])],
      capturedAt: CAPTURED_AT,
    });
    const byModel = new Map((payload.models ?? []).map((row) => [row.model, row.requests]));
    expect([...byModel.keys()]).toEqual(["demo-model-member", "demo-model-orphan"]);
    expect(byModel.get("demo-model-member")).toBe(2);
    expect(byModel.get("demo-model-orphan")).toBe(1);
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

  it("cuts the p95 with the nearest-rank rule the server uses", () => {
    // Two rows a whole percentile rule apart: the nearest-rank rule reads the
    // upper row's 3837, matching the server's `percentile_disc`.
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
    });
    const m5 = payload.metrics?.find((entry) => entry.key === conversation.key)?.m5;
    expect(m5?.ttft_p95_ms).toBe(3_837);
    expect(m5?.duration_p95_ms).toBe(3_837);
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
    });
    const row = (payload.conversations ?? []).find((entry) => entry.key === conversation.key);
    expect(row).toBeDefined();
    expect(row?.requests).toBe(0);
    // The conversation's own last call belongs to ELSEWHERE; reporting it here
    // would attribute another upstream's call to this one.
    expect(row?.last_at).toBeNull();
  });

  it("includes a selected-window landed conversation whose affinity targets another upstream", () => {
    const record = liveRecord(1, { resolved_model: "demo-model-landed" });
    const conversation = conversationWith(record, [
      { model: "demo-model-landed", target: ELSEWHERE },
    ]);
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "conversations", limit: 20 },
      records: [record],
      conversations: [conversation],
      capturedAt: CAPTURED_AT,
    });
    expect(payload.conversations?.map((row) => row.key)).toContain(conversation.key);
    expect(payload.conversations?.find((row) => row.key === conversation.key)?.requests).toBe(1);
    const models = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "models", limit: 20 },
      records: [record],
      conversations: [conversation],
      capturedAt: CAPTURED_AT,
    });
    expect(models.models?.map((row) => row.model)).toContain("demo-model-landed");
  });

  it("includes a landed conversation whose downstream key is null", () => {
    const record = liveRecord(1, {
      downstream_key_id: null,
      prompt_cache_key: "demo-null-downstream",
    });
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "conversations", limit: 20 },
      records: [record],
      conversations: [],
      capturedAt: CAPTURED_AT,
    });
    const row = payload.conversations?.find((entry) => entry.key === "none|demo-null-downstream");
    expect(row).toBeDefined();
    expect(row?.downstream_key_id).toBeNull();
    expect(row?.requests).toBe(1);
  });

  it("includes the newest fixture record in the captured-at snapshot", () => {
    const state = createDemoState("live");
    const [record] = demoLiveRecords(state, CAPTURED_MS, 1, 0, "fast");
    const target: LiveRecord = {
      ...record,
      upstream_id: UPSTREAM,
      upstream_name: "演示上游",
      downstream_key_id: "demo-key",
      prompt_cache_key: "demo-newest",
      requested_model: "demo-newest-model",
      resolved_model: "demo-newest-model",
      outcome: "success",
    };
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "models", limit: 20 },
      records: [target],
      conversations: [],
      capturedAt: CAPTURED_AT,
    });
    expect(payload.models?.find((row) => row.model === "demo-newest-model")?.requests).toBe(1);
  });

  it("uses the selected window for row totals and window metrics", () => {
    const recent = liveRecord(1, { ttft_ms: 100, duration_ms: 500 });
    const older = liveRecord(2, {
      prompt_cache_key: recent.prompt_cache_key,
      occurred_at: new Date(CAPTURED_MS - 2 * 3_600_000).toISOString(),
      ttft_ms: 900,
      duration_ms: 1_500,
    });
    const conversation = conversationWith(recent, [{ model: "demo-model-window" }]);
    const base = {
      upstream_id: UPSTREAM,
      section: "conversations" as const,
      limit: 20,
    };
    const five = upstreamDetailPage({
      params: { ...base, window: "5m" },
      records: [recent, older],
      conversations: [conversation],
      capturedAt: CAPTURED_AT,
    });
    const day = upstreamDetailPage({
      params: { ...base, window: "24h" },
      records: [recent, older],
      conversations: [conversation],
      capturedAt: CAPTURED_AT,
    });
    expect(five.conversations?.[0]?.requests).toBe(1);
    expect(day.conversations?.[0]?.requests).toBe(2);
    expect(five.metrics?.[0]?.window.ttft_avg_ms).toBe(100);
    expect(day.metrics?.[0]?.window.ttft_avg_ms).toBe(500);
  });
});
