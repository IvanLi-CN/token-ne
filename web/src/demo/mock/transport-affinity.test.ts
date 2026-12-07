// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { demoAffinityPlan } from "./live-affinity";
import { createDemoState } from "./state";
import { installMockTransport } from "./transport";

interface DemoAffinityDetailJson {
  epoch: number;
  fallback: { upstream_id: string } | null;
  bindings: Array<{
    resolved_model_id: string;
    source: string;
    generation: number;
    upstream_id: string;
  }>;
}

const install = (scene: Parameters<typeof createDemoState>[0] = "live-conversation") => {
  const state = createDemoState(scene);
  const restore = installMockTransport(state);
  return { state, restore };
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("demo affinity mock transport", () => {
  it("serves a conversation's scoped call history through a cursor", async () => {
    const { restore } = install();
    const base = "/api/affinity-bindings/demo-scene-key-1/demo-scene-cache-2/requests";
    const first = await (await fetch(`${base}?limit=5`)).json();
    const second = await (await fetch(`${base}?limit=5&cursor=${first.next_cursor}`)).json();
    restore();

    expect(first.records.length).toBe(5);
    expect(first.next_cursor).toEqual(expect.any(String));
    for (const record of first.records) {
      expect(record.downstream_key_id).toBe("demo-scene-key-1");
      expect(record.prompt_cache_key).toBe("demo-scene-cache-2");
    }
    const page1 = new Set(first.records.map((record: { event_id: string }) => record.event_id));
    expect(second.records.length).toBeGreaterThan(0);
    expect(
      second.records.every((record: { event_id: string }) => !page1.has(record.event_id)),
    ).toBe(true);
  });

  it("returns nothing for an affinity key the demo never generated", async () => {
    const { restore } = install();
    const empty = await (
      await fetch("/api/affinity-bindings/demo-scene-key-1/demo-scene-cache-7/requests?limit=5")
    ).json();
    restore();

    expect(empty.records).toEqual([]);
    expect(empty.next_cursor).toBeNull();
  });
});
