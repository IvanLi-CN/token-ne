import { describe, expect, it } from "vitest";
import type { LiveConversation, LiveUpstreamCard } from "../../features/live/contract";
import { demoConversationAffinity, withAffinityCounts } from "./live-affinity";
import { makeConversations } from "./live-conversations";
import { demoLiveRecords } from "./live-records";
import { createDemoState, type DemoState } from "./state";

const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);

function upstream(id: string): LiveUpstreamCard {
  return {
    id,
    name: id,
    enabled: true,
    egress_proxies: [],
    bound_models: 1,
    windows: {
      m5: { requests: 0, success: 0, failure: 0 },
      h1: { requests: 0, success: 0, failure: 0 },
    },
  };
}

function conversation(
  key: string,
  models: string[],
  affinity: Array<{ model: string; target: string | null }>,
): LiveConversation {
  return {
    key,
    downstream_key_id: "dk-1",
    prompt_cache_key: key,
    models,
    requests: 1,
    success_requests: 1,
    failure_requests: 0,
    affinity: affinity.map((entry) => ({
      model: entry.model,
      effective_upstream_id: entry.target,
      effective_upstream_name: entry.target,
      source: entry.target ? ("exact" as const) : ("fresh" as const),
      generation: entry.target ? 1 : null,
    })),
  } as LiveConversation;
}

describe("upstream affinity counters", () => {
  it("counts a conversation once per upstream and keeps the union of its models", () => {
    const conversations = [
      conversation(
        "c1",
        ["m1", "m2"],
        [
          { model: "m1", target: "A" },
          { model: "m2", target: "B" },
        ],
      ),
      conversation("c2", ["m1"], [{ model: "m1", target: "A" }]),
    ];
    const [a, b] = withAffinityCounts([upstream("A"), upstream("B")], conversations);
    expect(a.affinity_conversations).toBe(2);
    expect(a.affinity_models).toEqual(["m1", "m2"]);
    expect(b.affinity_conversations).toBe(1);
    expect(b.affinity_models).toEqual(["m1", "m2"]);
  });

  it("emits one row per model and target, including targets that belong elsewhere", () => {
    const conversations = [
      conversation(
        "c1",
        ["m1", "m2"],
        [
          { model: "m1", target: "A" },
          { model: "m2", target: "B" },
        ],
      ),
      conversation("c2", ["m1"], [{ model: "m1", target: "A" }]),
      conversation("c3", ["m1"], [{ model: "m1", target: "B" }]),
    ];
    const [a, b] = withAffinityCounts([upstream("A"), upstream("B")], conversations);
    // A owns c1 and c2; m1 reaches A for both, while m2 lands on B.
    expect(a.affinity_targets).toEqual([
      {
        model: "m1",
        effective_upstream_id: "A",
        effective_upstream_name: "A",
        conversation_count: 2,
      },
      {
        model: "m2",
        effective_upstream_id: "B",
        effective_upstream_name: "B",
        conversation_count: 1,
      },
    ]);
    // B owns c1 and c3; both its models are reported with their own target.
    expect(b.affinity_targets).toEqual([
      {
        model: "m1",
        effective_upstream_id: "A",
        effective_upstream_name: "A",
        conversation_count: 1,
      },
      {
        model: "m1",
        effective_upstream_id: "B",
        effective_upstream_name: "B",
        conversation_count: 1,
      },
      {
        model: "m2",
        effective_upstream_id: "B",
        effective_upstream_name: "B",
        conversation_count: 1,
      },
    ]);
  });

  it("counts a conversation once per target, not once per model that shares it", () => {
    // Two models of one conversation resolve to the same upstream: the card
    // reads one conversation there, and each of its rows reads that one
    // conversation rather than every entry that named the target.
    const conversations = [
      conversation(
        "c1",
        ["m1", "m2"],
        [
          { model: "m1", target: "A" },
          { model: "m2", target: "A" },
        ],
      ),
    ];
    const [a] = withAffinityCounts([upstream("A")], conversations);
    expect(a.affinity_conversations).toBe(1);
    expect(a.affinity_targets).toEqual([
      {
        model: "m1",
        effective_upstream_id: "A",
        effective_upstream_name: "A",
        conversation_count: 1,
      },
      {
        model: "m2",
        effective_upstream_id: "A",
        effective_upstream_name: "A",
        conversation_count: 1,
      },
    ]);
  });

  it("keeps an unassigned model as a row with a null target", () => {
    const conversations = [
      conversation(
        "c1",
        ["m1", "m2"],
        [
          { model: "m1", target: "A" },
          { model: "m2", target: null },
        ],
      ),
    ];
    const [a] = withAffinityCounts([upstream("A")], conversations);
    expect(a.affinity_targets).toEqual([
      {
        model: "m1",
        effective_upstream_id: "A",
        effective_upstream_name: "A",
        conversation_count: 1,
      },
      {
        model: "m2",
        effective_upstream_id: null,
        effective_upstream_name: null,
        conversation_count: 1,
      },
    ]);
  });

  it("leaves an upstream with no members at zero, not null", () => {
    const [idle] = withAffinityCounts([upstream("A")], []);
    expect(idle.affinity_conversations).toBe(0);
    expect(idle.affinity_models).toEqual([]);
    expect(idle.affinity_targets).toEqual([]);
  });
});

describe("demo conversation affinity", () => {
  const conversationRows = (state: DemoState, prompt: string) =>
    demoLiveRecords(state, NOW, 60, 0).filter((row) => row.prompt_cache_key === prompt);

  it("reads a demo write back instead of the plan it replaced", () => {
    const state = createDemoState("live");
    const rows = conversationRows(state, "demo-scene-cache-13");
    const planned = demoConversationAffinity(rows, state)[0];
    if (!planned.effective_upstream_id) throw new Error("the fixture must bind this model");
    const written = state.upstreams.find(
      (upstream) => upstream.enabled && upstream.id !== planned.effective_upstream_id,
    );
    if (!written) throw new Error("the fixture must have another enabled upstream");

    const [entry] = demoConversationAffinity(rows, state, {
      epoch: 9,
      fallback: { upstream_id: written.id, upstream_name: written.name },
      bindings: [
        {
          resolved_model_id: planned.model,
          requested_model: planned.model,
          upstream_id: written.id,
          upstream_name: written.name,
          source: "manual_seed",
          generation: 3,
        },
      ],
    });

    expect(planned.source).toBe("exact");
    expect(entry.effective_upstream_id).toBe(written.id);
    expect(entry.effective_upstream_name).toBe(written.name);
    expect(entry.source).toBe("manual_seed");
    expect(entry.generation).toBe(3);
    // A manual seed is a hard constraint: it reports no switch (REQ-AFF-017).
    expect(entry.switch).toBeUndefined();
  });

  it("carries both affinity switches the card can render", () => {
    const state = createDemoState("live");
    // The seeded conversation carries an automatic exact bucket whose newest
    // attempt left it: the deviation is measured against that bucket, which
    // keeps standing until the attempt returns to it.
    const temporary = demoConversationAffinity(
      conversationRows(state, "demo-scene-cache-1"),
      state,
    )[0];
    expect(temporary.source).toBe("exact");
    expect(temporary.switch?.reason).toBe("temporary_failover");
    expect(temporary.switch?.from_upstream_id).toBe(temporary.effective_upstream_id);
    expect(temporary.switch?.to_upstream_id).not.toBe(temporary.effective_upstream_id);

    // The takeover's old target is the bucket the failed attempt left, and the
    // switch names it instead of falling back to 绑定失效.
    const fault = demoConversationAffinity(
      conversationRows(state, "demo-scene-cache-13"),
      state,
    )[0];
    expect(fault.switch?.reason).toBe("fault_failover");
    expect(fault.switch?.from_upstream_id).toBe(fault.effective_upstream_id);
    expect(fault.switch?.to_upstream_id).not.toBe(fault.effective_upstream_id);
  });

  it("keeps models and affinity for an active-only conversation", () => {
    const state = createDemoState("live");
    const model = state.models[0]?.model_id ?? "demo-model";
    const conversations = makeConversations([], NOW, state, "24h", [
      {
        request_id: "active-only-1",
        instance_id: "demo-core",
        downstream_key_id: state.keys[0]?.id ?? null,
        prompt_cache_key: "demo-scene-cache-13",
        requested_model: model,
        resolved_model: model,
        phase: "requesting",
        started_at: new Date(NOW - 1_000).toISOString(),
      },
    ]);
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.models).toContain(model);
    expect(conversations[0]?.affinity?.some((entry) => entry.model === model)).toBe(true);
  });
});
