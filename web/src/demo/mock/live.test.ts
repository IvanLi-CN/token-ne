// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  LiveConversation,
  LiveFrame,
  LiveTopicSpec,
  LiveUpstreamDetailPayload,
} from "../../features/live/contract";
import { createDemoRuntime } from "../runtime";
import { presetsFor, sceneForPath, scenes } from "../scenes";
import { readUrlState } from "../share-state";
import { createDemoLiveTransport } from "./live";
import { installMockTransport } from "./transport";

afterEach(() => {
  vi.useRealTimers();
});

function collect(runtime: ReturnType<typeof createDemoRuntime>, topics: LiveTopicSpec[]) {
  const frames: LiveFrame[] = [];
  const transport = createDemoLiveTransport(runtime);
  const handle = transport({
    topics,
    onFrame: (frame) => frames.push(frame),
    onError: () => {},
  });
  return { frames, handle };
}

describe("demo live channel", () => {
  it("addresses each detail page as a scene of its own", () => {
    expect(sceneForPath("/live/conversations/demo-scene-key-1/demo-scene-cache-2")).toBe(
      "live-conversation",
    );
    expect(sceneForPath("/live/upstreams/demo-scene-upstream-3")).toBe("live-upstream");
    expect(sceneForPath("/live")).toBe("live");
  });

  it("registers a /live scene with the eight required presets", () => {
    expect(scenes.live.path).toBe("/live");
    expect(presetsFor("live").map((preset) => preset.id)).toEqual([
      "active",
      "empty",
      "stale",
      "offline",
      "topic-unavailable",
      "many-conversations",
      "core-unreachable",
      "egress-degraded",
    ]);
    expect(readUrlState("https://demo.invalid/live").scene).toBe("live");
  });

  it("emits synthetic snapshots for every subscribed topic", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "active");
    const { frames, handle } = collect(runtime, [
      { name: "live.summary" },
      { name: "live.records", params: { limit: 50 } },
    ]);
    vi.advanceTimersByTime(50);
    expect(frames.map((frame) => frame.type)).toEqual(["snapshot", "snapshot"]);
    expect(frames.map((frame) => frame.topic)).toEqual(["live.summary", "live.records"]);
    const records = frames[1].payload as { records: unknown[] };
    expect(records.records.length).toBeGreaterThan(0);
    handle.close();
  });

  it("answers the upstream detail topic for a demo upstream and for an unknown id", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live-upstream");
    const known = collect(runtime, [
      {
        name: "live.upstream-detail",
        params: { upstream_id: "demo-scene-upstream-3", section: "conversations", limit: 20 },
      },
    ]);
    vi.advanceTimersByTime(50);
    const page = known.frames[0].payload as LiveUpstreamDetailPayload;
    expect(known.frames[0].type).toBe("snapshot");
    expect(page.upstream_id).toBe("demo-scene-upstream-3");
    expect(page.section).toBe("conversations");
    expect(page.limit).toBe(20);
    expect((page.conversations ?? []).length).toBeGreaterThan(0);
    // One batched metrics row per row of the page, never a per-row query.
    expect(page.metrics?.length).toBe(page.conversations?.length);
    known.handle.close();

    // An id nothing binds is an empty section, not a topic error: the page
    // resolves existence against the upstream directory instead.
    const unknown = collect(runtime, [
      {
        name: "live.upstream-detail",
        params: { upstream_id: "demo-scene-missing", section: "models", limit: 20 },
      },
    ]);
    vi.advanceTimersByTime(50);
    const empty = unknown.frames[0].payload as LiveUpstreamDetailPayload;
    expect(unknown.frames[0].type).toBe("snapshot");
    expect(empty.models).toEqual([]);
    expect(empty.has_more).toBe(false);
    expect(empty.next_cursor).toBeNull();
    unknown.handle.close();
  });

  it("floors the KPI day in the saved business zone", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "Asia/Tokyo",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { range: "today" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      timezone: string;
      window: { from: string };
    };
    handle.close();
    expect(summary.timezone).toBe("Asia/Tokyo");
    // 10:00Z is 19:00 in Tokyo, so the day started at 00:00+09:00.
    expect(summary.window.from).toBe("2026-12-03T15:00:00.000Z");
  });

  it("floors a DST day at the local midnight", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-08T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/New_York",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { range: "today" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      window: { from: string };
    };
    handle.close();
    // The day starts in EST; the offset at midday (EDT) would give 04:00Z.
    expect(summary.window.from).toBe("2026-03-08T05:00:00.000Z");
  });

  it("starts yesterday at the previous local midnight across a DST change", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-09T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/New_York",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { range: "yesterday" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      window: { from: string; to: string };
    };
    handle.close();
    expect(summary.window).toEqual({
      from: "2026-03-08T05:00:00.000Z",
      to: "2026-03-09T04:00:00.000Z",
    });
  });

  it("keeps the 25-hour day after a DST end", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/New_York",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { range: "yesterday" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      window: { from: string; to: string };
    };
    handle.close();
    // Nov 1 2026 is 25 hours long; guessing the offset from the 2nd would
    // collapse the window to a single hour.
    expect(summary.window).toEqual({
      from: "2026-11-01T04:00:00.000Z",
      to: "2026-11-02T05:00:00.000Z",
    });
  });

  it("resolves a repeated local midnight like the API", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/Havana",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { range: "today" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      window: { from: string };
    };
    handle.close();
    // Havana repeats 00:00 on Nov 1; the API picks the first midnight.
    expect(summary.window.from).toBe("2026-11-01T04:00:00.000Z");
  });

  it("keeps a non-empty window when the previous midnight repeats", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/Havana",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { range: "yesterday" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      window: { from: string; to: string };
    };
    handle.close();
    expect(summary.window).toEqual({
      from: "2026-10-31T04:00:00.000Z",
      to: "2026-11-01T04:00:00.000Z",
    });
  });

  it("fails closed for topics the preset does not cover", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "topic-unavailable");
    const { frames, handle } = collect(runtime, [
      { name: "live.summary" },
      { name: "live.errors" },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary");
    const errors = frames.find((frame) => frame.topic === "live.errors");
    expect(summary?.type).toBe("snapshot");
    expect(errors?.type).toBe("unavailable");
    expect(errors?.error_code).toBe("demo_topic_unavailable");
    handle.close();
  });

  it("fails closed for an unknown topic instead of falling back to the network", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "active");
    const unknown = { name: "live.unknown" } as unknown as LiveTopicSpec;
    const { frames, handle } = collect(runtime, [unknown]);
    vi.advanceTimersByTime(50);
    expect(frames[0]?.type).toBe("unavailable");
    expect(frames[0]?.error_code).toBe("demo_topic_unavailable");
    handle.close();
  });

  it("returns no time series points when the scene has no requests", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "empty");
    const { frames, handle } = collect(runtime, [{ name: "live.timeseries" }]);
    vi.advanceTimersByTime(50);
    const payload = frames[0]?.payload as { points: unknown[] };
    expect(payload.points).toEqual([]);
    handle.close();
  });

  it("keeps the many-conversations preset paginable", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "many-conversations");
    const { frames, handle } = collect(runtime, [
      { name: "live.conversations", params: { limit: 20 } },
    ]);
    vi.advanceTimersByTime(50);
    const payload = frames[0]?.payload as { conversations: unknown[]; has_more: boolean };
    expect(payload.conversations).toHaveLength(20);
    expect(payload.has_more).toBe(true);
    handle.close();
  });
});
