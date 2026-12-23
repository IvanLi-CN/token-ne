// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, type RouteObject, RouterProvider, useParams } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveConversation, LiveRecord } from "./contract";
import { decodePromptCacheKeySegment } from "./detail-paths";
import { ConversationCard } from "./panels-performance";

/**
 * The card's main information line must carry the affinity chips only: the
 * downstream key and the model list are readable in the popover and the detail
 * page, not on the card (REQ-LIVE-010).
 */

function conversation(
  affinity: LiveConversation["affinity"],
  overrides: Partial<LiveConversation> = {},
): LiveConversation {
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
    ...overrides,
  };
}

/** One completed call, newest first when seeded in order. */
function record(index: number, overrides: Partial<LiveRecord> = {}): LiveRecord {
  return {
    event_id: `demo-event-${index}`,
    request_id: `demo-record-${index}`,
    occurred_at: new Date(Date.now() - index * 1_000).toISOString(),
    requested_model: "atlas-1",
    resolved_model: "atlas-1",
    upstream_id: "up-1",
    upstream_name: "上游一号",
    downstream_key_id: "demo-key-1",
    downstream_key_name: "演示 Key",
    prompt_cache_key: "demo-cache-7",
    source: "demo-core-1",
    http_status: 200,
    outcome: "success",
    attempt_count: 1,
    ttft_ms: 120,
    duration_ms: 900,
    total_tokens: 300,
    input_tokens: 320,
    cached_input_tokens: 176,
    cost_usd: 0.0006,
    ...overrides,
  };
}

/**
 * Shows the raw route parameters so a test sees the key the page would use. The
 * route decodes the same extra layer `conversationRoute` does, because the
 * router hands over an already once-decoded segment.
 */
function DetailProbe() {
  const params = useParams();
  const prompt = decodePromptCacheKeySegment(params.prompt_cache_key);
  return <p>{`会话详情页 ${params.downstream_key_id}|${prompt ?? "—"}`}</p>;
}

function mount(card: LiveConversation) {
  const routes: RouteObject[] = [
    { path: "/", element: <ConversationCard conversation={card} /> },
    { path: "/live/conversations/:downstream_key_id/:prompt_cache_key", element: <DetailProbe /> },
  ];
  const router = createMemoryRouter(routes, { initialEntries: ["/"] });
  const rendered = render(<RouterProvider router={router} />);
  return { router, ...rendered };
}

function card(affinity: LiveConversation["affinity"]) {
  return mount(conversation(affinity));
}

function visibleChipLabels(container: HTMLElement) {
  return [...container.querySelectorAll(".affinity-chip .upstream-chip-label")].map(
    (node) => node.textContent,
  );
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
}

describe("ConversationCard affinity", () => {
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window.navigator, "clipboard");
  });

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
    const facts = container.querySelector(".live-conv-figures");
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

  it("keeps the model name in the chip description and shows the switch sides", () => {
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
    expect(chip?.getAttribute("title")).toBeNull();
    expect(chip?.querySelector(".sr-only")?.textContent).toBe("atlas-1 · 上游一号 → 上游二号");
  });

  it("opens the per-model affinity panel from the chip row", async () => {
    card([
      {
        model: "atlas-1",
        effective_upstream_id: "up-1",
        effective_upstream_name: "上游一号",
        source: "exact",
        generation: 2,
      },
    ]);
    const trigger = screen.getByRole("button", { name: "各模型的有效亲和目标" });
    fireEvent.pointerOver(trigger, { pointerType: "mouse" });
    const panel = await screen.findByRole("dialog", { name: "各模型的有效亲和目标" });
    expect(within(panel).getByText("atlas-1")).toBeTruthy();
    expect(within(panel).getByText("上游一号")).toBeTruthy();

    // A click on the hover-opened panel pins it instead of toggling it closed.
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "各模型的有效亲和目标" })).toBeTruthy();
  });

  it("states the degraded cases instead of leaving the row empty", () => {
    const { container, unmount } = card(null);
    expect(visibleChipLabels(container)).toEqual(["未知"]);
    unmount();
    const empty = card([]);
    expect(visibleChipLabels(empty.container)).toEqual(["无亲和信息"]);
  });
});

describe("ConversationCard call slots", () => {
  afterEach(cleanup);

  it("renders the merged call rows in order without fixed empty slots", () => {
    const current = record(1);
    const previous = record(2, { outcome: "upstream_error" });
    const { container } = mount(conversation([], { recent: [current, previous] }));
    const slots = [...container.querySelectorAll(".live-conv-slot")];
    expect(slots).toHaveLength(2);
    // The server sends the newest call first; the card must not reorder it.
    expect(slots[0].querySelector("time")?.getAttribute("dateTime")).toBe(
      new Date(Date.parse(current.occurred_at) - (current.duration_ms ?? 0)).toISOString(),
    );
    expect(slots[1].querySelector("time")?.getAttribute("dateTime")).toBe(
      new Date(Date.parse(previous.occurred_at) - (previous.duration_ms ?? 0)).toISOString(),
    );
    // Each slot reads its own call: upstream, hit rate, tokens and cost.
    expect(slots[0].textContent).toContain("上游一号");
    expect(slots[0].textContent).toContain("Hit 55.0%");
    expect(slots[0].textContent).toContain("Token 300");
    expect(slots[0].textContent).toContain("耗时 0.9s");
    expect(slots[0].textContent).toContain("成功");
    expect(slots[1].textContent).toContain("上游错误");
  });

  it("states an unknown rate rather than inventing one when a side is missing", () => {
    const { container } = mount(
      conversation([], {
        recent: [record(1, { input_tokens: null, cached_input_tokens: null, cost_usd: null })],
      }),
    );
    const slot = container.querySelector(".live-conv-slot");
    expect(slot?.textContent).not.toContain("Hit");
    expect(slot?.textContent).toContain("Token 300");
  });
});

describe("ConversationCard navigation", () => {
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window.navigator, "clipboard");
  });

  it("opens the detail page from the card, including its encoded key segment", async () => {
    const { router } = mount(conversation([], { prompt_cache_key: "demo cache/7" }));
    const cardLink = screen.getByRole("link", { name: "打开会话 demo cache/7 详情" });
    fireEvent.click(cardLink);
    expect(await screen.findByText("会话详情页 demo-key-1|demo cache/7")).toBeTruthy();
    // The key stays one segment, encoded twice: the router rewrites a captured
    // `%2F` back to `/`, so one layer alone would splice the key into the path.
    expect(router.state.location.pathname).toBe(
      "/live/conversations/demo-key-1/demo%2520cache%252F7",
    );
  });

  it("navigates on keyboard activation of the card", async () => {
    const entered = mount(conversation([]));
    fireEvent.keyDown(screen.getByRole("link", { name: /打开会话/ }), { key: "Enter" });
    expect(await screen.findByText("会话详情页 demo-key-1|demo-cache-7")).toBeTruthy();
    entered.unmount();
    mount(conversation([]));
    fireEvent.keyDown(screen.getByRole("link", { name: /打开会话/ }), { key: " " });
    expect(await screen.findByText("会话详情页 demo-key-1|demo-cache-7")).toBeTruthy();
  });

  it("leaves navigation to the card's own controls", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const { router } = mount(
      conversation(
        [
          {
            model: "atlas-1",
            effective_upstream_id: "up-1",
            effective_upstream_name: "上游一号",
            source: "exact",
            generation: 2,
          },
        ],
        { recent: [] },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "各模型的有效亲和目标" }));
    expect(router.state.location.pathname).toBe("/");

    fireEvent.click(screen.getByRole("button", { name: "更多会话操作" }));
    fireEvent.click(await screen.findByRole("button", { name: "复制会话键" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("demo-cache-7"));
    expect(router.state.location.pathname).toBe("/");
    expect(await screen.findByText("已复制会话键。")).toBeTruthy();

    // 亲和 is the one menu entry that moves the page: the panel lives on the
    // detail page (REQ-LIVE-029).
    fireEvent.click(screen.getByRole("button", { name: "更多会话操作" }));
    fireEvent.click(await screen.findByRole("button", { name: "亲和" }));
    expect(await screen.findByText("会话详情页 demo-key-1|demo-cache-7")).toBeTruthy();
  });

  it("renders no link and disables 亲和 without an affinity key", async () => {
    const { container } = mount(
      conversation([], { downstream_key_id: null, prompt_cache_key: "demo-cache-7" }),
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.querySelector(".live-conversation")?.getAttribute("tabindex")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多会话操作" }));
    const affinity = (await screen.findByRole("button", { name: "亲和" })) as HTMLButtonElement;
    expect(affinity.disabled).toBe(true);
    // Nothing navigated: the card stays on the list it belongs to.
    expect(screen.queryByText(/会话详情页/)).toBeNull();
  });

  it("disables 复制会话键 when the card carries no prompt cache key", async () => {
    mount(conversation([], { downstream_key_id: "demo-key-1", prompt_cache_key: null }));
    fireEvent.click(screen.getByRole("button", { name: "更多会话操作" }));
    const copy = (await screen.findByRole("button", { name: "复制会话键" })) as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
  });
});
