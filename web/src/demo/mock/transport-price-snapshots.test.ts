// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createDemoState } from "../mock/state";
import { installMockTransport } from "../mock/transport";

const install = (state = createDemoState("overview")) => {
  const restore = installMockTransport(state);
  return { state, restore };
};

describe("demo price snapshots", () => {
  it("serves a model detail without network I/O", async () => {
    const { state, restore } = install(createDemoState("models"));
    const response = await fetch("/api/models/demo-scene-atlas");
    const detail = await response.json();
    const missing = await fetch("/api/models/missing-model");
    restore();
    expect(response.status).toBe(200);
    expect(detail.model_id).toBe("demo-scene-atlas");
    expect(missing.status).toBe(404);
    expect(state.mutations).toHaveLength(0);
  });

  it("serves a populated built-in price catalog with search filters", async () => {
    const { restore } = install(createDemoState("models"));
    const all = await (await fetch("/api/price-sources/builtin/models")).json();
    const searched = await (
      await fetch("/api/price-sources/builtin/models?q=glm-5.3-flash")
    ).json();
    const snapshot = await (await fetch("/api/price-snapshots")).json();
    restore();
    expect(all.data).toHaveLength(3);
    expect(all.vendors).toEqual(["Zhipu AI", "OpenAI"]);
    expect(searched.data.map((row: { source_model_id: string }) => row.source_model_id)).toEqual([
      "zhipuai/glm-5.3-flash",
    ]);
    expect(snapshot).toMatchObject({
      snapshot: { id: "demo-snapshot-1", source_id: "models.dev" },
      retained: 1,
      candidate_count: 0,
    });
  });

  it("serves the price update preset and clears the reminder after apply", async () => {
    const { state, restore } = install(createDemoState("prices", "update-available"));
    const before = await (await fetch("/api/price-snapshots")).json();
    const updates = await (await fetch("/api/price-snapshots/demo-snapshot-1/updates")).json();
    const applied = await (
      await fetch("/api/price-snapshots/demo-snapshot-1/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quote_ids: ["demo-snapshot-quote-1"] }),
      })
    ).json();
    const after = await (await fetch("/api/price-snapshots")).json();
    restore();
    expect(before).toMatchObject({ candidate_count: 1, reminder: true });
    expect(updates.items).toHaveLength(1);
    expect(applied).toMatchObject({
      state: "applied",
      applied_quote_ids: ["demo-snapshot-quote-1"],
    });
    expect(after).toMatchObject({ candidate_count: 0, reminder: false });
    expect(after.snapshot.dismissed_at).toBeTruthy();
    expect(state.mutations[0]).toMatchObject({ label: "应用价格更新" });
  });

  it("delays the price refresh for five seconds", async () => {
    vi.useFakeTimers();
    const { restore } = install(createDemoState("prices", "update-available"));
    try {
      let settled = false;
      const request = fetch("/api/price-snapshots/refresh", { method: "POST" }).then((response) => {
        settled = true;
        return response;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const response = await request;
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.changed).toBe(true);
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it("installs and unsyncs catalog rows against the demo state", async () => {
    const { state, restore } = install(createDemoState("models"));
    const installed = await (
      await fetch("/api/price-sources/builtin/models/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_model_ids: ["openai/gpt-4o-mini"] }),
      })
    ).json();
    const list = await (await fetch("/api/price-sources/builtin/models")).json();
    const row = list.data.find(
      (item: { source_model_id: string }) => item.source_model_id === "openai/gpt-4o-mini",
    );
    const model = state.models.find((item) => item.model_id === "gpt-4o-mini");
    await fetch("/api/price-sources/builtin/models/unsync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_model_ids: ["openai/gpt-4o-mini"] }),
    });
    const after = await (await fetch("/api/price-sources/builtin/models")).json();
    const cleared = after.data.find(
      (item: { source_model_id: string }) => item.source_model_id === "openai/gpt-4o-mini",
    );
    restore();
    expect(installed.data[0].outcome).toBe("created");
    expect(row.installed).toBe(true);
    expect(row.synced).toBe(true);
    expect(model).toMatchObject({ model_id: "gpt-4o-mini", enabled: false });
    expect(cleared.synced).toBe(false);
    expect(cleared.installed).toBe(true);
  });

  it("dismisses the price update reminder preset", async () => {
    const { state, restore } = install(createDemoState("prices", "update-available"));
    const dismissed = await fetch("/api/price-snapshots/demo-snapshot-1/dismiss", {
      method: "POST",
    });
    const after = await (await fetch("/api/price-snapshots")).json();
    restore();
    expect(dismissed.status).toBe(204);
    expect(after).toMatchObject({ candidate_count: 0, reminder: false });
    expect(after.snapshot.dismissed_at).toBeTruthy();
    expect(state.mutations[0]).toMatchObject({ label: "忽略价格更新" });
  });
});
