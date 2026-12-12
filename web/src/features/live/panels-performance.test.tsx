// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveProvider } from "./context";
import type { LiveConversation, LiveFrame, LiveTopicSpec, LiveUpstreamCard } from "./contract";
import {
  ConversationCard,
  type SortKey,
  UpstreamLiveSection,
  WorkingSetSection,
} from "./panels-performance";
import {
  type LiveStreamOptions,
  type OpenLiveStream,
  resetLiveTransport,
  setLiveTransport,
} from "./transport";

/** The hub tick both topics publish in the same frame (REQ-LIVE-026). */
const TICK = "2026-12-07T10:00:00.000Z";
const NEXT_TICK = "2026-12-07T10:00:05.000Z";

const topics: LiveTopicSpec[] = [
  { name: "live.conversations", params: { limit: 20, sort: "last_invocation" } },
  { name: "live.upstreams" },
];

function conversation(overrides: Partial<LiveConversation> = {}): LiveConversation {
  return {
    key: "demo-key-1|demo-cache-1",
    downstream_key_id: "demo-key-1",
    prompt_cache_key: "demo-cache-1",
    models: ["atlas-1"],
    affinity: [
      {
        model: "atlas-1",
        effective_upstream_id: "up-1",
        effective_upstream_name: "上游一号",
        source: "exact",
        generation: 2,
      },
    ],
    requests: 2,
    success_requests: 2,
    failure_requests: 0,
    total_tokens: 100,
    cost_usd: 0.01,
    first_at: TICK,
    last_at: TICK,
    recent: [],
    sparkline: [],
    ...overrides,
  };
}

function upstream(overrides: Partial<LiveUpstreamCard> = {}): LiveUpstreamCard {
  return {
    id: "up-1",
    name: "上游一号",
    enabled: true,
    egress_proxy_id: null,
    runtime_state: "ready",
    bound_models: 2,
    affinity_conversations: 3,
    affinity_models: ["atlas-1"],
    affinity_targets: [
      {
        model: "atlas-1",
        effective_upstream_id: "up-1",
        effective_upstream_name: "上游一号",
        conversation_count: 3,
      },
    ],
    windows: {
      m5: { requests: 1, success: 1, failure: 0 },
      h1: { requests: 2, success: 2, failure: 0 },
    },
    last_error: null,
    last_test: null,
    ...overrides,
  };
}

interface MockLive {
  open: OpenLiveStream;
  /** One later frame on an existing subscription. */
  frame: (topic: string, payload: unknown) => void;
}

function mockLive(payloads: Record<string, unknown>): MockLive {
  let current: LiveStreamOptions | null = null;
  const open: OpenLiveStream = (options) => {
    current = options;
    queueMicrotask(() => {
      options.onOpen?.();
      for (const spec of options.topics) {
        const payload = payloads[spec.name];
        if (payload === undefined) continue;
        options.onFrame({ type: "snapshot", topic: spec.name, cursor: `${spec.name}:1`, payload });
      }
    });
    return { close() {} };
  };
  return {
    open,
    frame: (topic: string, payload: unknown) => {
      const item: LiveFrame = { type: "live", topic, cursor: `${topic}:2`, payload };
      current?.onFrame(item);
    },
  };
}

/** Both topics of the working set at one tick each; `null` means no tick. */
function workingSet(conversationsTick: string | null, upstreamsTick: string | null) {
  return {
    "live.conversations": {
      conversations: [conversation()],
      has_more: false,
      captured_at: conversationsTick,
    },
    "live.upstreams": { upstreams: [upstream()], captured_at: upstreamsTick },
  };
}

function renderWorkSet(
  live: MockLive,
  initialEntries?: string[],
  sort: SortKey = "last_invocation",
) {
  setLiveTransport(live.open);
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <LiveProvider topics={topics}>
        <WorkingSetSection sort={sort} onSort={() => {}} limit={20} onLimit={() => {}} />
      </LiveProvider>
    </MemoryRouter>,
  );
}

/** The fact row reads whole: its label and the counter are separate nodes. */
function affinityFact() {
  return screen.getByText("亲和对话").parentElement?.textContent;
}

async function openUpstreamGrid(live: MockLive) {
  setLiveTransport(live.open);
  render(
    <MemoryRouter>
      <LiveProvider topics={topics}>
        <UpstreamLiveSection />
      </LiveProvider>
    </MemoryRouter>,
  );
  const list = await screen.findByRole("list", { name: "上游" });
  vi.spyOn(list, "clientWidth", "get").mockReturnValue(960);
  return list;
}

afterEach(() => {
  cleanup();
  resetLiveTransport();
  window.history.replaceState(null, "", "/");
});

describe("working-set affinity ticks", () => {
  it("renders 未知 while the two topics publish different ticks", async () => {
    await openUpstreamGrid(mockLive(workingSet(TICK, NEXT_TICK)));
    expect(affinityFact()).toBe("亲和对话未知");
  });

  it("renders 未知 when only one side publishes a tick", async () => {
    // A missing tick is not agreement: the counter cannot be tied to the tick
    // the cards beside it came from (REQ-LIVE-026).
    await openUpstreamGrid(mockLive(workingSet(TICK, null)));
    expect(affinityFact()).toBe("亲和对话未知");
  });

  it("renders the counter once both topics carry the same tick, and withdraws it when they part", async () => {
    const live = mockLive(workingSet(TICK, TICK));
    await openUpstreamGrid(live);
    expect(affinityFact()).toBe("亲和对话3 · atlas-1");
    act(() => live.frame("live.upstreams", { upstreams: [upstream()], captured_at: NEXT_TICK }));
    expect(affinityFact()).toBe("亲和对话未知");
  });
});

describe("upstream card affordances", () => {
  it("opens the affinity panel on hover instead of nesting it in the card control", async () => {
    await openUpstreamGrid(mockLive(workingSet(TICK, TICK)));
    const openCard = screen.getByRole("button", { name: "打开上游 上游一号 详情" });
    const trigger = screen.getByRole("button", { name: "亲和对话 3 个；查看各模型的有效目标" });
    // The card's own control and the trigger are separate stops: a control
    // never contains another one (REQ-LIVE-018).
    expect(openCard.contains(trigger)).toBe(false);

    // The large per-model panel uses the popover surface, but keeps the
    // original hover affordance (REQ-LIVE-025).
    fireEvent.pointerOver(trigger, { pointerType: "mouse" });
    const panel = await screen.findByRole("dialog", { name: "各模型的有效目标" });
    expect(within(panel).getByText("atlas-1")).toBeTruthy();
    expect(within(panel).getByText("上游一号")).toBeTruthy();
    expect(within(panel).getByText("3 个会话")).toBeTruthy();
  });

  it("opens the affinity panel from keyboard activation", async () => {
    await openUpstreamGrid(mockLive(workingSet(TICK, TICK)));
    const trigger = screen.getByRole("button", { name: "亲和对话 3 个；查看各模型的有效目标" });

    trigger.focus();
    // Enter/Space on a native button produce the click that opens the panel.
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "各模型的有效目标" });
    expect(within(panel).getByText("3 个会话")).toBeTruthy();
  });
});

describe("conversation card structure", () => {
  function renderCard(card: LiveConversation) {
    return render(
      <MemoryRouter>
        <ConversationCard conversation={card} />
      </MemoryRouter>,
    );
  }

  it("exposes exactly one link and keeps the chips row, 更多 and 展开 outside it", () => {
    const { container } = renderCard(conversation());
    const card = container.querySelector(".live-conversation");
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getAllByRole("link")).toHaveLength(1);
    const link = within(card as HTMLElement).getByRole("link", {
      name: "打开会话 demo-cache-1 详情",
    });
    // The link is the stretched hit target covering the card body …
    expect(link.className).toContain("absolute");
    expect(link.className).toContain("inset-0");
    // The card itself is what the stretched link is positioned against.
    expect((link.parentElement as HTMLElement).className).toContain("relative");
    // … and it carries no interactive content: a link role must not. The three
    // controls live in the card's other branches, each its own focus stop.
    expect(link.querySelector("button, a, input, select, textarea, [role='menu']")).toBeNull();
    for (const name of ["各模型的有效亲和目标", "更多会话操作", /展开最近调用/]) {
      const control = within(card as HTMLElement).getByRole("button", { name });
      expect(link.contains(control)).toBe(false);
      expect(card?.contains(control)).toBe(true);
    }
    expect((link.parentElement as HTMLElement).tagName).toBe("ARTICLE");
  });

  it("hands the per-chip model names to assistive tech through the row's description", () => {
    renderCard(conversation());
    // A `<button>` renders its descendants as presentational, so the row keeps
    // its own label and points at the chip texts instead (REQ-LIVE-010).
    const row = screen.getByRole("button", { name: "各模型的有效亲和目标" });
    const described = (row.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
    expect(described.length).toBe(1);
    expect(document.getElementById(described[0])?.textContent).toBe("atlas-1 · 上游一号");
  });

  it("keeps the conversation grid addressable without the upstream toggle", async () => {
    renderWorkSet(mockLive(workingSet(TICK, TICK)));
    expect(await screen.findByText("demo-cache-1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "上游" })).toBeNull();
  });

  it("carries the session sort into the conversation detail link", async () => {
    renderWorkSet(mockLive(workingSet(TICK, TICK)), ["/live/sessions?sort=cost"], "cost");
    const link = await screen.findByRole("link", { name: /打开会话 .* 详情/ });
    expect(link.getAttribute("href")).toContain("?sort=cost");
  });
});

describe("upstream grid windowing", () => {
  it("mounts only the rows in view instead of every upstream", async () => {
    // REQ-LIVE-030: a grid that can hold more rows than the viewport must not
    // mount them all.
    const upstreams = Array.from({ length: 60 }, (_, index) =>
      upstream({ id: `up-${index}`, name: `上游 ${index}` }),
    );
    await openUpstreamGrid(
      mockLive({
        "live.conversations": {
          conversations: [conversation()],
          has_more: false,
          captured_at: TICK,
        },
        "live.upstreams": { upstreams, captured_at: TICK },
      }),
    );
    const list = await screen.findByRole("list", { name: "上游" });
    const mounted = within(list).getAllByRole("listitem");
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThan(60);
    // Every mounted row still reports the full row count, and the host reserves
    // the space for all of them while holding only the window (REQ-LIVE-030).
    for (const item of mounted) expect(item.getAttribute("aria-setsize")).toBe("60");
  });
});

describe("working-set truncation", () => {
  it("renders 未知 while the read of the window was cut", async () => {
    // A truncated read means the counters cover part of the window: they are
    // unknown, not a smaller true number (REQ-LIVE-025, REQ-LIVE-026).
    await openUpstreamGrid(
      mockLive({
        "live.conversations": {
          conversations: [conversation()],
          has_more: false,
          captured_at: TICK,
        },
        "live.upstreams": {
          upstreams: [upstream({ affinity_conversations: 3 })],
          captured_at: TICK,
          working_set_truncated: true,
        },
      }),
    );
    expect(await screen.findByRole("list", { name: "上游" })).toBeTruthy();
    expect(affinityFact()).toBe("亲和对话未知");
  });
});
