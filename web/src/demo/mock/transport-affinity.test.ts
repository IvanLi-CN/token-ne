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

  it("walks a conversation's whole history exactly once, row by row", async () => {
    const { restore } = install();
    const base = "/api/affinity-bindings/demo-scene-key-1/demo-scene-cache-2/requests";
    const records: Array<{ event_id: string; request_id: string }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const suffix = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const payload: {
        records: Array<{ event_id: string; request_id: string }>;
        next_cursor?: string | null;
      } = await (await fetch(`${base}?limit=5${suffix}`)).json();
      records.push(...payload.records);
      cursor = payload.next_cursor ?? null;
      if (cursor === null) break;
    }
    restore();

    // A skipped boundary row would make the walk short; a repeated one would
    // make it long or duplicate an event.
    expect(records).toHaveLength(30);
    expect(new Set(records.map((record) => record.event_id)).size).toBe(30);
    // The scoped-history merge dedupes by `request_id`, so a pooled id would
    // collapse this 30-row history to a handful of visible rows.
    expect(new Set(records.map((record) => record.request_id)).size).toBe(30);
  });

  it("builds the drawer's detail from the same plan the card renders", async () => {
    const { state, restore } = install();
    const prompts = [
      "demo-scene-cache-0",
      "demo-scene-cache-1",
      "demo-scene-cache-2",
      "demo-scene-cache-3",
      "demo-scene-cache-7",
    ];
    const details: DemoAffinityDetailJson[] = [];
    for (const prompt of prompts) {
      details.push(await (await fetch(`/api/affinity-bindings/demo-scene-key-1/${prompt}`)).json());
    }
    restore();

    prompts.forEach((prompt, index) => {
      const plan = demoAffinityPlan(state, prompt);
      const detail = details[index];
      expect(detail.epoch).toBe(plan.epoch);
      expect(detail.fallback?.upstream_id ?? null).toBe(plan.fallback?.id ?? null);
      expect(
        detail.bindings.map((binding) => ({
          model: binding.resolved_model_id,
          source: binding.source,
          generation: binding.generation,
        })),
      ).toEqual(
        plan.bindings.map((binding) => ({
          model: binding.model,
          source: binding.source === "manual_seed" ? "manual_seed" : "automatic",
          generation: binding.generation,
        })),
      );
      for (const binding of detail.bindings) {
        expect(binding.upstream_id).toBe(plan.target?.id ?? null);
      }
    });
  });

  it("refuses an unknown downstream key instead of an empty page", async () => {
    const { restore } = install();
    const response = await fetch(
      "/api/affinity-bindings/demo-scene-key-9/demo-scene-cache-2/requests?limit=5",
    );
    restore();

    expect(response.status).toBe(404);
    const payload = await response.json();
    expect(payload.error.code).toBe("not_found");
  });

  it("rejects a cursor it never minted instead of restarting the walk", async () => {
    const { restore } = install();
    const response = await fetch(
      "/api/affinity-bindings/demo-scene-key-1/demo-scene-cache-2/requests?limit=5&cursor=not-a-cursor",
    );
    restore();

    expect(response.status).toBe(422);
    const payload = await response.json();
    expect(payload.error.code).toBe("validation_failed");
    expect(payload.error.details).toEqual([
      { path: "cursor", reason: "must be a cursor returned by this endpoint" },
    ]);
  });
});
