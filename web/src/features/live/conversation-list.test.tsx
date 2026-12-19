// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveConversation } from "./contract";
import { ConversationList } from "./conversation-list";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function conversation(index: number): LiveConversation {
  return {
    key: `demo-key-1|demo-cache-${index}`,
    downstream_key_id: "demo-key-1",
    prompt_cache_key: `demo-cache-${index}`,
    models: ["atlas-1"],
    requests: 1,
    success_requests: 1,
    failure_requests: 0,
    total_tokens: 420,
    cost_usd: 0.0009,
    first_at: new Date().toISOString(),
    last_at: new Date().toISOString(),
    recent: [],
    sparkline: [],
    affinity: [],
  };
}

function renderList(conversations: LiveConversation[]) {
  return render(
    <MemoryRouter>
      <ConversationList
        conversations={conversations}
        hasMore={false}
        limit={100}
        onLoadMore={() => {}}
      />
    </MemoryRouter>,
  );
}

describe("conversation list semantics", () => {
  it("exposes bounded list semantics for a 100-row list", () => {
    // jsdom has no layout: give the measured rows their real card height so the
    // window and its row indexes come from the component, not from 0px boxes.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(280);
    const many = Array.from({ length: 100 }, (_, index) => conversation(index));
    renderList(many);

    const list = screen.getByRole("list");
    const items = within(list).getAllByRole("listitem");
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThan(100);
    // Every mounted row still reports the full length and its own position.
    for (const item of items) expect(item.getAttribute("aria-setsize")).toBe("100");
    expect(items[0]?.getAttribute("aria-posinset")).toBe("1");
  });

  it("keeps a short list as one bounded set of rows", () => {
    renderList([conversation(0), conversation(1)]);
    const items = screen.getAllByRole("listitem");
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThanOrEqual(2);
    for (const item of items) expect(item.getAttribute("aria-setsize")).toBe("2");
  });

  it("matches the preview grid's 460px column thresholds", () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(280);
    const widths: Array<[number, number]> = [
      [935, 1],
      [936, 2],
      [1411, 2],
      [1412, 3],
      [1887, 3],
      [1888, 4],
    ];
    for (const [width, columns] of widths) {
      const widthSpy = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
      const { unmount } = renderList(
        Array.from({ length: columns }, (_, index) => conversation(index)),
      );
      const item = screen.getAllByRole("listitem")[0] as HTMLElement;
      expect(item.style.gridTemplateColumns).toContain(`repeat(${columns},`);
      unmount();
      widthSpy.mockRestore();
    }
  });
});
