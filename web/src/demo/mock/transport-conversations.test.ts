// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { demoConversations } from "./live";
import { createDemoState } from "./state";
import { installMockTransport } from "./transport";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("demo conversation detail route", () => {
  it("serves persistent conversation detail for demo sessions", async () => {
    const state = createDemoState("live");
    const first = demoConversations(state).find(
      (conversation) => conversation.downstream_key_id && conversation.prompt_cache_key,
    );
    expect(first).toBeDefined();
    if (!first?.downstream_key_id || !first.prompt_cache_key) {
      throw new Error("demo conversation fixture is missing a conversation key");
    }
    const restore = installMockTransport(state);
    const response = await fetch(
      `/api/conversations/${encodeURIComponent(first.downstream_key_id)}/${encodeURIComponent(first.prompt_cache_key)}`,
    );
    const detail = await response.json();
    restore();
    expect(response.ok).toBe(true);
    expect(detail.session_key).toBe(first.prompt_cache_key);
    expect(detail.source).toBe("gateway");
    expect(detail.metadata_linkage).toBe("none");
    expect(detail.omp).toBeNull();
    expect(Array.isArray(detail.affinity)).toBe(true);
  });
});
