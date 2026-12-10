// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createDemoState } from "./state";
import { installMockTransport } from "./transport";

let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  document.body.innerHTML = "";
});

describe("demo route trace routes", () => {
  it("returns only names for the requested directory IDs", async () => {
    const state = createDemoState("live-conversation");
    const { id, name } = state.upstreams[0];
    const restore = installMockTransport(state);
    try {
      const response = await fetch(`/api/upstreams/names?id=${id}&id=missing`);
      expect(await response.json()).toEqual({ data: [{ id, name }] });
    } finally {
      restore();
    }
  });

  it("serves conversation traces and upstream terminal/touched counts", async () => {
    const state = createDemoState("live-conversation");
    restore = installMockTransport(state);
    const conversation = await (
      await fetch(
        "/api/route-traces?downstream_key_id=demo-scene-key-1&prompt_cache_key=demo-scene-cache-2&limit=20",
      )
    ).json();
    const upstream = await (
      await fetch("/api/route-traces?upstream_id=demo-scene-upstream-3&scope=touched&limit=20")
    ).json();

    expect(conversation.data.length).toBeGreaterThan(0);
    expect(conversation.data[0].attempts.length).toBeGreaterThan(0);
    expect(conversation.data[0].trace_source).toBe("recorded");
    expect(conversation.data[0].route_trace?.resolution?.scope).toBe("global");
    expect(conversation.data[0].route_trace?.affinity?.target_upstream_id).toBe(
      conversation.data[0].attempts[0].upstream_id,
    );
    const source = conversation.data[0].route_trace?.affinity?.source;
    expect(source === "exact" || source === "manual").toBe(true);
    expect(conversation.data[0].route_trace?.affinity?.binding_source).toBe(
      source === "exact" ? "automatic" : "manual_seed",
    );
    expect(conversation.data[0].route_trace?.affinity?.recent_upstreams).toContain(
      conversation.data[0].attempts[0].upstream_id,
    );
    expect(conversation.data[0].route_trace?.candidates[0].order).toBe(1);
    expect(conversation.data[0].route_trace?.candidates[0].selected).toBe(true);
    expect(conversation.data[0].route_trace?.candidates[0].tier).toBeTruthy();
    expect(upstream.data.length).toBeGreaterThan(0);
    expect(upstream.counts.terminal).toBeGreaterThan(0);
    expect(upstream.counts.touched).toBeGreaterThan(upstream.counts.terminal);
    expect(upstream.data[0].attempts_here).toBeGreaterThan(0);
    expect(
      upstream.data.some((row: { relation?: string | null }) => row.relation !== "terminal"),
    ).toBe(true);
  });

  it("serves pre-forward rejections for the requested window", async () => {
    const state = createDemoState("live");
    restore = installMockTransport(state);
    const short = await (await fetch("/api/route-rejections?window=15m&limit=50")).json();
    const long = await (await fetch("/api/route-rejections?window=24h&limit=50")).json();

    expect(short.data).toHaveLength(1);
    expect(long.data).toHaveLength(3);
  });
});
