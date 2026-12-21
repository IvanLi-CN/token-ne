// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveProvider } from "./context";
import type { LiveConversation, LiveFrame, LiveTopicSpec, LiveUpstreamCard } from "./contract";
import {
  ConversationCard,
  PersistentSessionsSection,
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

const topics: LiveTopicSpec[] = [
  { name: "live.conversations", params: { limit: 20, sort: "last_invocation" } },
  { name: "live.upstreams" },
  { name: "live.active" },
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
    egress_proxies: [],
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

async function openUpstreamGrid(live: MockLive, width = 960) {
  // The grid measures its host in useLayoutEffect during the initial render,
  // so the width stub has to exist before render, not after the list appears.
  const widthSpy = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
  try {
    setLiveTransport(live.open);
    render(
      <MemoryRouter>
        <LiveProvider topics={topics}>
          <UpstreamLiveSection />
        </LiveProvider>
      </MemoryRouter>,
    );
    return await screen.findByRole("list", { name: "上游" });
  } finally {
    widthSpy.mockRestore();
  }
}

afterEach(() => {
  cleanup();
  resetLiveTransport();
  window.history.replaceState(null, "", "/");
});

describe("upstream card usage", () => {
  const usage: NonNullable<LiveUpstreamCard["usage"]> = {
    requests: 1_620,
    success: 1_563,
    failure: 57,
    total_tokens: 180_000_000,
    input_tokens: 179_000_000,
    cached_input_tokens: 146_000_000,
    cached_input_tokens_paired: 146_000_000,
    input_tokens_paired: 179_000_000,
    output_tokens: 1_000_000,
    cost_usd: 75,
    cost_known_requests: 1_620,
    failure_cost_usd: 2.4,
    m5_requests: 12,
    m5_total_tokens: 30_000,
    m5_cost_usd: 0.6,
    ttft_avg_ms: 720,
    ttfb_avg_ms: 198,
  };

  function cardLive(card: LiveUpstreamCard): MockLive {
    return mockLive({
      "live.conversations": {
        conversations: [conversation()],
        has_more: false,
        captured_at: TICK,
      },
      "live.upstreams": { upstreams: [card], captured_at: TICK },
    });
  }

  it("renders today's tiles, in-flight counts and the newest calls", async () => {
    await openUpstreamGrid(
      cardLive(
        upstream({
          usage,
          inflight: { queued: 1, requesting: 0, responding: 1, unknown: 0, total: 2 },
          recent: [
            {
              event_id: "evt-1",
              request_id: "req-1",
              occurred_at: TICK,
              endpoint: "/v1/chat/completions",
              resolved_model: "atlas-1",
              outcome: "success",
              ttft_ms: 120,
              duration_ms: 900,
              prompt_cache_key: "cache-1",
              total_tokens: 400,
              input_tokens: 320,
              cached_input_tokens: 176,
              cost_usd: 0.01,
              error_code: null,
            },
          ],
        }),
      ),
    );
    // The KPI tiles read the day totals; the header rates come from the 5m window.
    expect(await screen.findByText("720ms")).toBeTruthy();
    expect(screen.getByText("1,620")).toBeTruthy();
    expect(screen.getByText("180.0M")).toBeTruthy();
    expect(screen.getByText("81.6%")).toBeTruthy();
    expect(screen.getByTitle("缓存命中率")).toBeTruthy();
    expect(screen.getByText("在途")).toBeTruthy();
    expect(screen.getByText("tpm")).toBeTruthy();
    expect(screen.getByText("/分")).toBeTruthy();
    // The recent row reads its conversation, request, endpoint and rates.
    expect(screen.getByText("req-1")).toBeTruthy();
    expect(screen.getByText("Chat")).toBeTruthy();
    expect(screen.getByText("cache-1")).toBeTruthy();
  });

  it("reads unknown without inventing zeros when the payload carries no usage", async () => {
    await openUpstreamGrid(mockLive(workingSet(TICK, TICK)));
    expect(await screen.findByText("所选窗口用量未知")).toBeTruthy();
    expect(screen.getByText("调用记录")).toBeTruthy();
    expect(screen.getByText("调用记录不可用")).toBeTruthy();
    expect(screen.queryByText("最近 5 分钟没有调用")).toBeNull();
  });

  it("keeps the unavailable recent marker when an active row exists", async () => {
    await openUpstreamGrid(
      mockLive({
        "live.conversations": {
          conversations: [conversation()],
          has_more: false,
          captured_at: TICK,
        },
        "live.upstreams": {
          upstreams: [upstream({ usage, recent: null })],
          captured_at: TICK,
        },
        "live.active": {
          records: [
            {
              request_id: "req-inflight-unavailable",
              instance_id: "core-1",
              upstream_id: "up-1",
              phase: "responding",
              started_at: new Date(Date.parse(TICK) - 500).toISOString(),
            },
          ],
        },
      }),
    );
    expect(await screen.findByText("上游一号")).toBeTruthy();
    expect(screen.getByText("调用记录不可用")).toBeTruthy();
    expect(document.querySelector(".live-upstream-call.is-inflight")).not.toBeNull();
  });

  it("keeps sub-cent costs visible instead of rounding to $0.00", async () => {
    await openUpstreamGrid(
      cardLive(
        upstream({
          usage: {
            ...usage,
            cost_usd: 0.004,
            failure_cost_usd: 0.002,
            m5_cost_usd: 0.0006,
          },
          inflight: { queued: 1, requesting: 0, responding: 1, unknown: 0, total: 2 },
        }),
      ),
    );
    expect(await screen.findByText("$0.0040")).toBeTruthy();
    expect(screen.getByText("$0.0020")).toBeTruthy();
    expect(screen.getByText("$0.0001")).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("dedupes an in-flight call whose terminal row is beyond the display limit", async () => {
    const requestId = "req-beyond-limit";
    const recent = Array.from({ length: 5 }, (_, index) => ({
      event_id: `evt-${index}`,
      request_id: index === 4 ? requestId : `req-${index}`,
      occurred_at: new Date(Date.parse(TICK) - index * 1_000).toISOString(),
      outcome: "success" as const,
      duration_ms: 1_000,
    }));
    await openUpstreamGrid(
      mockLive({
        "live.conversations": {
          conversations: [conversation()],
          has_more: false,
          captured_at: TICK,
        },
        "live.upstreams": {
          upstreams: [upstream({ recent })],
          captured_at: TICK,
        },
        "live.active": {
          records: [
            {
              request_id: requestId,
              instance_id: "core-1",
              upstream_id: "up-1",
              phase: "responding",
              started_at: new Date(Date.parse(TICK) - 500).toISOString(),
            },
          ],
        },
      }),
    );
    expect(await screen.findByText("上游一号")).toBeTruthy();
    const rows = document.querySelectorAll(".live-upstream-call");
    expect(rows).toHaveLength(4);
    expect(rows[0]?.classList.contains("is-inflight")).toBe(false);
    expect(document.body.textContent?.split(requestId)).toHaveLength(1);
  });

  it("marks in-flight counts as partial when the active snapshot overflowed", async () => {
    await openUpstreamGrid(
      mockLive({
        "live.conversations": {
          conversations: [conversation()],
          has_more: false,
          captured_at: TICK,
        },
        "live.upstreams": {
          upstreams: [
            upstream({
              inflight: { queued: 1, requesting: 0, responding: 1, unknown: 0, total: 2 },
            }),
          ],
          captured_at: TICK,
          inflight_overflow: 3,
        },
      }),
    );
    expect(await screen.findByText("2+")).toBeTruthy();
  });
});

describe("working set preview", () => {
  it("shows one full row of three cards at the widest current layout", async () => {
    const conversations = [0, 1, 2, 3].map((index) =>
      conversation({
        key: `demo-key-1|demo-cache-${index}`,
        prompt_cache_key: `demo-cache-${index}`,
      }),
    );
    setLiveTransport(
      mockLive({
        "live.conversations": {
          conversations,
          has_more: false,
          captured_at: TICK,
        },
        "live.upstreams": { upstreams: [], captured_at: TICK },
      }).open,
    );
    const { container } = render(
      <MemoryRouter>
        <LiveProvider topics={topics}>
          <WorkingSetSection
            preview
            sort="last_invocation"
            onSort={() => {}}
            limit={20}
            onLimit={() => {}}
          />
        </LiveProvider>
      </MemoryRouter>,
    );
    await screen.findByText("demo-cache-0");
    expect(container.querySelectorAll(".live-conversation")).toHaveLength(3);
  });
});

describe("upstream card scope", () => {
  it("keeps the live card to status, usage and recent calls", async () => {
    await openUpstreamGrid(mockLive(workingSet(TICK, TICK)));
    // The card's own control is the only stop: no nested or sibling trigger.
    expect(screen.getByRole("button", { name: "打开上游 上游一号 详情" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /亲和对话/ })).toBeNull();
    for (const label of ["绑定模型", "最近 5m", "最近 1h", "最后错误", "最近测试"]) {
      expect(screen.queryByText(label)).toBeNull();
    }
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

  it("exposes exactly one link and keeps the chips row and 更多 outside it", () => {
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
    // … and it carries no interactive content: a link role must not. The two
    // controls live in the card's other branches, each its own focus stop.
    expect(link.querySelector("button, a, input, select, textarea, [role='menu']")).toBeNull();
    for (const name of ["各模型的有效亲和目标", "更多会话操作"]) {
      const control = within(card as HTMLElement).getByRole("button", { name });
      expect(link.contains(control)).toBe(false);
      expect(card?.contains(control)).toBe(true);
    }
    expect((link.parentElement as HTMLElement).tagName).toBe("ARTICLE");
  });

  it("does not count a terminal row as in-flight", async () => {
    const completed = {
      event_id: "demo-event-1",
      request_id: "demo-request-1",
      occurred_at: new Date().toISOString(),
      outcome: "success",
      attempt_count: 1,
      duration_ms: 900,
      downstream_key_id: "demo-key-1",
      prompt_cache_key: "demo-cache-1",
      requested_model: "atlas-1",
      resolved_model: "atlas-1",
    };
    const card = conversation({ recent: [completed] });
    const live = mockLive({
      "live.active": {
        captured_at: new Date().toISOString(),
        overflow: 0,
        records: [
          {
            request_id: "demo-request-1",
            instance_id: "demo-core-1",
            downstream_key_id: "demo-key-1",
            prompt_cache_key: "demo-cache-1",
            requested_model: "atlas-1",
            resolved_model: "atlas-1",
            phase: "responding",
            started_at: new Date().toISOString(),
          },
        ],
      },
    });
    setLiveTransport(live.open);
    const { container } = render(
      <MemoryRouter>
        <LiveProvider topics={topics}>
          <ConversationCard conversation={card} />
        </LiveProvider>
      </MemoryRouter>,
    );
    await screen.findByText("demo-cache-1");
    expect(container.querySelectorAll(".live-conv-slot")).toHaveLength(1);
    expect(screen.queryByText("在途")).toBeNull();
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

  it("preserves both session sorts in the working-set detail link", async () => {
    renderWorkSet(
      mockLive(workingSet(TICK, TICK)),
      ["/live/sessions?sort=cost&sessions_sort=tokens"],
      "cost",
    );
    const link = await screen.findByRole("link", { name: /打开会话 .* 详情/ });
    expect(link.getAttribute("href")).toContain("sort=cost");
    expect(link.getAttribute("href")).toContain("sessions_sort=tokens");
  });

  it("omits an unknown persistent sort when building the working-set detail link", async () => {
    renderWorkSet(
      mockLive(workingSet(TICK, TICK)),
      ["/live/sessions?sort=cost&sessions_sort=bogus"],
      "cost",
    );
    const link = await screen.findByRole("link", { name: /打开会话 .* 详情/ });
    expect(link.getAttribute("href")).toContain("sort=cost");
    expect(link.getAttribute("href")).not.toContain("sessions_sort");
  });

  it("omits call slots when a durable session card has no recent records", () => {
    const { container } = render(
      <MemoryRouter>
        <ConversationCard conversation={{ ...conversation(), recent: undefined }} />
      </MemoryRouter>,
    );
    expect(container.querySelector(".live-conv-slots")).toBeNull();
    expect(screen.queryByText("当前没有调用")).toBeNull();
  });

  it("carries the persistent sort into durable session detail links", async () => {
    const durable = { ...conversation(), recent: undefined };
    setLiveTransport(
      mockLive({
        "live.sessions": {
          conversations: [durable],
          has_more: false,
          captured_at: TICK,
        },
      }).open,
    );
    render(
      <MemoryRouter initialEntries={["/live/sessions?sort=cost&sessions_sort=tokens"]}>
        <LiveProvider topics={[{ name: "live.sessions", params: { limit: 20, sort: "tokens" } }]}>
          <PersistentSessionsSection
            sort="tokens"
            onSort={() => {}}
            limit={20}
            onLimit={() => {}}
          />
        </LiveProvider>
      </MemoryRouter>,
    );
    const link = await screen.findByRole("link", { name: /打开会话 .* 详情/ });
    expect(link.getAttribute("href")).toContain("sort=cost");
    expect(link.getAttribute("href")).toContain("sessions_sort=tokens");
  });
});

describe("upstream grid windowing", () => {
  it("lays out four upstreams as two rows of two at the two-column width", async () => {
    const upstreams = Array.from({ length: 4 }, (_, index) =>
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
      1600,
    );
    const list = await screen.findByRole("list", { name: "上游" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.getAttribute("aria-setsize")).toBe("2");
      expect(within(row).getAllByRole("button", { name: /^打开上游 / })).toHaveLength(2);
    }
  });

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
