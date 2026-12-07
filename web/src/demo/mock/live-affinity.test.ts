import { describe, expect, it } from "vitest";
import type { LiveConversation, LiveUpstreamCard } from "../../features/live/contract";
import { withAffinityCounts } from "./live-affinity";

function upstream(id: string): LiveUpstreamCard {
  return {
    id,
    name: id,
    enabled: true,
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
