// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { LiveConversation } from "./contract";
import { ConversationCard } from "./panels-performance";

/**
 * The card's main information line must carry the affinity chips only: the
 * downstream key and the model list are readable in the tooltip and the detail
 * page, not on the card (REQ-LIVE-010).
 */

function conversation(affinity: LiveConversation["affinity"]): LiveConversation {
  return {
    key: "ck:demo-key-1:demo-cache-7",
    downstream_key_id: "demo-key-1",
    prompt_cache_key: "demo-cache-7",
    models: ["atlas-1", "zyra-2"],
    affinity,
    requests: 3,
    success_requests: 3,
    failure_requests: 0,
    total_tokens: 1_200,
    cost_usd: 0.002,
    first_at: new Date(Date.now() - 60_000).toISOString(),
    last_at: new Date().toISOString(),
    recent: [],
    sparkline: [],
  };
}

function card(affinity: LiveConversation["affinity"]) {
  return render(
    <ConversationCard conversation={conversation(affinity)} onOpenAffinity={() => {}} />,
  );
}

function visibleChipLabels(container: HTMLElement) {
  return [...container.querySelectorAll(".affinity-chip .upstream-chip-label")].map(
    (node) => node.textContent,
  );
}

describe("ConversationCard affinity", () => {
  afterEach(cleanup);

  it("drops the downstream key and model list from the card", () => {
    const { container } = card([
      {
        model: "atlas-1",
        effective_upstream_id: "up-1",
        effective_upstream_name: "上游一号",
        source: "exact",
        generation: 2,
      },
      {
        model: "zyra-2",
        effective_upstream_id: null,
        effective_upstream_name: null,
        source: "fresh",
        generation: null,
      },
    ]);
    const facts = container.querySelector(".live-conversation-facts");
    expect(facts?.textContent).not.toContain("下游 Key");
    expect(container.textContent).not.toContain("demo-key-1");
    expect(container.textContent).not.toContain("模型 atlas-1");
  });

  it("renders one chip per model in model order with only the upstream name", () => {
    const { container } = card([
      {
        model: "zyra-2",
        effective_upstream_id: "up-2",
        effective_upstream_name: "上游二号",
        source: "exact",
        generation: 1,
      },
      {
        model: "atlas-1",
        effective_upstream_id: "up-1",
        effective_upstream_name: "上游一号",
        source: "manual_seed",
        generation: 4,
      },
    ]);
    expect(visibleChipLabels(container)).toEqual(["上游一号", "上游二号"]);
  });

  it("keeps the model name in the chip title and shows the switch sides", () => {
    const { container } = card([
      {
        model: "atlas-1",
        effective_upstream_id: "up-1",
        effective_upstream_name: "上游一号",
        source: "exact",
        generation: 2,
        switch: {
          from_upstream_id: "up-1",
          from_upstream_name: "上游一号",
          to_upstream_id: "up-2",
          to_upstream_name: "上游二号",
          reason: "temporary_failover",
        },
      },
    ]);
    expect(visibleChipLabels(container)).toEqual(["上游一号", "上游二号"]);
    const chip = container.querySelector(".affinity-chip-switch");
    expect(chip?.getAttribute("title")).toBe("atlas-1 · 上游一号 → 上游二号");
  });

  it("states the degraded cases instead of leaving the row empty", () => {
    const { container, unmount } = card(null);
    expect(visibleChipLabels(container)).toEqual(["未知"]);
    unmount();
    const empty = card([]);
    expect(visibleChipLabels(empty.container)).toEqual(["无亲和信息"]);
  });
});
