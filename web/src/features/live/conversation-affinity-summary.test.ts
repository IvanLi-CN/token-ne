import { describe, expect, it } from "vitest";
import type { ConversationAffinity } from "./contract";
import {
  AFFINITY_UNASSIGNED,
  AFFINITY_UNKNOWN,
  affinityChips,
  affinityTooltip,
} from "./conversation-affinity-summary";

function entry(overrides: Partial<ConversationAffinity>): ConversationAffinity {
  return {
    model: "atlas-1",
    effective_upstream_id: "up-1",
    effective_upstream_name: "上游一号",
    source: "exact",
    generation: 3,
    ...overrides,
  };
}

describe("affinity chips", () => {
  it("separates a missing snapshot from a conversation without affinity info", () => {
    expect(affinityChips(null).map((chip) => chip.label)).toEqual([AFFINITY_UNKNOWN]);
    expect(affinityChips(undefined)[0].state).toBe("unknown");
    expect(affinityChips([])[0].label).toBe("无亲和信息");
  });

  it("emits one chip per model in model order and never shows the model name", () => {
    const chips = affinityChips([
      entry({ model: "zyra-2", effective_upstream_name: "上游二号" }),
      entry({ model: "atlas-1", effective_upstream_name: "上游一号" }),
    ]);
    expect(chips.map((chip) => chip.model)).toEqual(["atlas-1", "zyra-2"]);
    expect(chips.map((chip) => chip.label)).toEqual(["上游一号", "上游二号"]);
    for (const chip of chips) expect(chip.label).not.toContain(chip.model);
    expect(chips[0].title).toContain("atlas-1");
  });

  it("allows two models to share an upstream name", () => {
    const chips = affinityChips([entry({ model: "atlas-1" }), entry({ model: "atlas-mini" })]);
    expect(chips.map((chip) => chip.label)).toEqual(["上游一号", "上游一号"]);
  });

  it("labels an unbound model 待分配 and an unnamed target 不可用", () => {
    const chips = affinityChips([
      entry({
        model: "atlas-1",
        source: "fresh",
        effective_upstream_id: null,
        effective_upstream_name: null,
      }),
      entry({ model: "atlas-mini", effective_upstream_name: null }),
    ]);
    expect(chips[0]).toMatchObject({ label: AFFINITY_UNASSIGNED, state: "unassigned" });
    expect(chips[1]).toMatchObject({ label: "不可用", state: "unavailable" });
  });

  it("renders a temporary failover as old → new and a fault takeover as 绑定失效 → new", () => {
    const temporary = affinityChips([
      entry({
        switch: {
          from_upstream_id: "up-1",
          from_upstream_name: "上游一号",
          to_upstream_id: "up-2",
          to_upstream_name: "上游二号",
          reason: "temporary_failover",
        },
      }),
    ])[0];
    expect(temporary).toMatchObject({ from: "上游一号", label: "上游二号", state: "switch" });

    const fault = affinityChips([
      entry({
        switch: {
          from_upstream_id: null,
          from_upstream_name: null,
          to_upstream_id: "up-2",
          to_upstream_name: "上游二号",
          reason: "fault_failover",
        },
      }),
    ])[0];
    expect(fault).toMatchObject({ from: "绑定失效", label: "上游二号", state: "switch-fault" });
  });
});

describe("affinity tooltip", () => {
  it("lists one plain row per model with the target and the pending switch", () => {
    const tooltip = affinityTooltip([
      entry({
        model: "zyra-2",
        effective_upstream_name: null,
        switch: {
          from_upstream_id: "up-9",
          from_upstream_name: null,
          to_upstream_id: "up-2",
          to_upstream_name: "上游二号",
          reason: "temporary_failover",
        },
      }),
      entry({
        model: "atlas-1",
        source: "fresh",
        effective_upstream_id: null,
        effective_upstream_name: null,
      }),
    ]);
    expect(tooltip.rows.map((row) => row.model)).toEqual(["atlas-1", "zyra-2"]);
    expect(tooltip.rows[0]).toMatchObject({ target: AFFINITY_UNASSIGNED, change: undefined });
    expect(tooltip.rows[1]).toMatchObject({
      target: "不可用",
      unavailable: true,
      change: "不可用 → 上游二号",
    });
    expect(tooltip.rows[1].tone).toBe("switch");
  });

  it("explains a missing snapshot instead of inventing rows", () => {
    expect(affinityTooltip(null)).toEqual({ note: "亲和快照不可用", rows: [] });
    expect(affinityTooltip([])).toEqual({ note: "该会话没有亲和信息", rows: [] });
  });
});
