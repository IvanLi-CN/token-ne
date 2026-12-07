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

function conversationFor(record: LiveRecord, model: string): LiveConversation {
  return {
    key: `${record.downstream_key_id}|${record.prompt_cache_key}`,
    downstream_key_id: record.downstream_key_id ?? null,
    prompt_cache_key: record.prompt_cache_key ?? null,
    models: [model],
    requests: 1,
    success_requests: 1,
    failure_requests: 0,
    first_at: record.occurred_at,
    last_at: record.occurred_at,
    affinity: [
      {
        model,
        effective_upstream_id: UPSTREAM,
        effective_upstream_name: "演示上游",
        source: "exact",
        generation: 1,
      },
    ],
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
        // The last call carries no prompt key, so it belongs to no conversation.
        prompt_cache_key: index === 20 ? null : `demo-cache-${index}`,
      }),
    );
    const seen = walk("models", records, []);
    expect(seen).toHaveLength(21);
    expect(new Set(seen).size).toBe(21);
    // A null prompt key is not a reason to drop the call from the aggregate.
    expect(seen).toContain("demo-model-20");
  });

  it("returns every conversation row exactly once across the whole cursor walk", () => {
    const records = Array.from({ length: 21 }, (_, index) => liveRecord(index));
    const conversations = records.map((record, index) =>
      conversationFor(record, `demo-model-${index}`),
    );
    const seen = walk("conversations", records, conversations);
    expect(seen).toHaveLength(21);
    expect(new Set(seen).size).toBe(21);
  });

  it("counts every call that landed on the upstream, member or not", () => {
    const member = liveRecord(1, { resolved_model: "demo-model-member" });
    const orphan = liveRecord(2, {
      resolved_model: "demo-model-orphan",
      prompt_cache_key: null,
    });
    const payload = upstreamDetailPage({
      params: { upstream_id: UPSTREAM, section: "models", limit: 20 },
      records: [member, orphan],
      conversations: [conversationFor(member, "demo-model-member")],
      capturedAt: CAPTURED_AT,
      dayStart: CAPTURED_MS - 86_400_000,
    });
    const byModel = new Map((payload.models ?? []).map((row) => [row.model, row.requests]));
    expect(byModel.get("demo-model-member")).toBe(1);
    // The null-prompt-key call is in no conversation, so a membership gate
    // would have excluded it.
    expect(byModel.get("demo-model-orphan")).toBe(1);
  });

  it("reports no time for a member whose calls all landed on another upstream", () => {
    const elsewhere = liveRecord(1, { upstream_id: ELSEWHERE });
    const onThisUpstream = liveRecord(2);
    const conversation = conversationFor(elsewhere, "demo-model-elsewhere");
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
