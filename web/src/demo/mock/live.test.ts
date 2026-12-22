// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ActiveRecord,
  LiveConversation,
  LiveFrame,
  LiveTopicSpec,
  LiveUpstreamDetailPayload,
} from "../../features/live/contract";
import { payloadRecords } from "../../features/live/contract";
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

function activeRecords(frame: LiveFrame | undefined): ActiveRecord[] {
  const payload = frame?.payload;
  if (!payload || typeof payload !== "object" || !("records" in payload)) return [];
  const records = payload.records;
  return Array.isArray(records) ? (records as ActiveRecord[]) : [];
}

describe("demo live channel", () => {
  it("addresses each detail page as a scene of its own", () => {
    expect(sceneForPath("/live/conversations/demo-scene-key-1/demo-scene-cache-2")).toBe(
      "live-conversation",
    );
    expect(sceneForPath("/upstreams/demo-scene-upstream-3/conversations")).toBe("live-upstream");
    expect(sceneForPath("/upstreams/demo-scene-upstream-1/settings")).toBe("upstreams-edit");
    expect(sceneForPath("/upstreams/hub-handoff/new")).toBe("upstreams-new");
    expect(sceneForPath("/live/sessions")).toBe("live");
  });

  it("registers a /live scene with the required presets", () => {
    expect(scenes.live.path).toBe("/live/sessions");
    expect(presetsFor("live").map((preset) => preset.id)).toEqual([
      "active",
      "fast",
      "slow",
      "empty",
      "stale",
      "offline",
      "topic-unavailable",
      "many-conversations",
      "core-unreachable",
      "egress-degraded",
    ]);
    expect(readUrlState("https://demo.invalid/live/sessions").scene).toBe("live");
  });

  it("paces the fast and slow arrival presets differently", () => {
    vi.useFakeTimers();
    const fastRuntime = createDemoRuntime("live", "fast");
    const fast = collect(fastRuntime, [{ name: "live.active" }]);
    vi.advanceTimersByTime(1_100);
    const fastFrames = fast.frames.filter((frame) => frame.topic === "live.active").length;
    fast.handle.close();

    const slowRuntime = createDemoRuntime("live", "slow");
    const slow = collect(slowRuntime, [{ name: "live.active" }]);
    vi.advanceTimersByTime(1_100);
    const slowFrames = slow.frames.filter((frame) => frame.topic === "live.active").length;
    slow.handle.close();

    expect(fastFrames).toBeGreaterThanOrEqual(2);
    expect(slowFrames).toBe(1);
  });

  it("keeps a start time stable and completes the in-flight request with the same id", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "fast");
    const { frames, handle } = collect(runtime, [
      { name: "live.active" },
      { name: "live.records", params: { limit: 50 } },
    ]);
    vi.advanceTimersByTime(50);
    vi.advanceTimersByTime(1_000);
    const liveActive = frames.filter(
      (frame) => frame.topic === "live.active" && frame.type === "live",
    );
    const seeded = activeRecords(liveActive[0])[0];
    if (!seeded) throw new Error("expected a live active snapshot");

    vi.advanceTimersByTime(500);
    const later = frames.filter((frame) => frame.topic === "live.active" && frame.type === "live");
    const same = activeRecords(later.at(-1)).find(
      (record) => record.request_id === seeded.request_id,
    );
    expect(same?.started_at).toBe(seeded.started_at);

    vi.advanceTimersByTime(10_000);
    const terminal = frames
      .filter((frame) => frame.topic === "live.records" && frame.type === "live")
      .flatMap((frame) => payloadRecords(frame.payload));
    expect(terminal.some((record) => record.request_id === seeded.request_id)).toBe(true);
    handle.close();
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

  it("reports rolling 24h bounds and keeps the saved business zone", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "Asia/Tokyo",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { window: "24h" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      timezone: string;
      bounds: { from: string; to: string };
    };
    handle.close();
    expect(summary.timezone).toBe("Asia/Tokyo");
    expect(summary.bounds).toEqual({
      from: "2026-12-03T10:00:00.000Z",
      to: "2026-12-04T10:00:00.000Z",
    });
  });

  it("reports a rolling seven-day window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-08T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/New_York",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { window: "1w" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      bounds: { from: string; to: string };
    };
    handle.close();
    expect(summary.bounds.from).toBe("2026-03-01T12:00:00.000Z");
  });

  it("reports a rolling 48h window across a DST change", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-09T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/New_York",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { window: "48h" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      bounds: { from: string; to: string };
    };
    handle.close();
    expect(summary.bounds).toEqual({
      from: "2026-03-07T12:00:00.000Z",
      to: "2026-03-09T12:00:00.000Z",
    });
  });

  it("keeps a seven-day rolling window after a DST end", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/New_York",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { window: "1w" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      bounds: { from: string; to: string };
    };
    handle.close();
    expect(summary.bounds).toEqual({
      from: "2026-10-26T12:00:00.000Z",
      to: "2026-11-02T12:00:00.000Z",
    });
  });

  it("reports a rolling five-minute window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/Havana",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { window: "5m" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      bounds: { from: string; to: string };
    };
    handle.close();
    expect(summary.bounds.from).toBe("2026-11-01T11:55:00.000Z");
  });

  it("reports all with no lower bound", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    runtime.state.generalSettings = {
      timezone: "America/Havana",
      effective_source: { timezone: "database" },
    };
    const { frames, handle } = collect(runtime, [
      { name: "live.summary", params: { window: "all" } },
    ]);
    vi.advanceTimersByTime(50);
    const summary = frames.find((frame) => frame.topic === "live.summary")?.payload as {
      bounds: { from: string | null; to: string };
    };
    handle.close();
    expect(summary.bounds).toEqual({
      from: null,
      to: "2026-11-01T12:00:00.000Z",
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

  it("applies the selected window to demo conversations, upstreams and timeseries", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));

    const collectOne = (topic: LiveTopicSpec) => {
      const runtime = createDemoRuntime("live", "active");
      const { frames, handle } = collect(runtime, [topic]);
      vi.advanceTimersByTime(50);
      const payload = frames[0]?.payload;
      handle.close();
      return payload;
    };

    const summary = collectOne({ name: "live.summary", params: { window: "all" } }) as {
      comparisons: { requests: number | null };
    };
    expect(summary.comparisons.requests).toBeNull();

    const conversations24 = collectOne({
      name: "live.conversations",
      params: { limit: 20, window: "24h" },
    }) as {
      conversations: Array<{ key: string; requests: number; first_at?: string; last_at?: string }>;
    };
    const conversations5 = collectOne({
      name: "live.conversations",
      params: { limit: 20, window: "5m" },
    }) as {
      conversations: Array<{ key: string; requests: number; first_at?: string; last_at?: string }>;
    };
    expect(conversations24.conversations.length).toBeGreaterThan(0);
    expect(
      conversations24.conversations.reduce((sum, row) => sum + row.requests, 0),
    ).toBeGreaterThanOrEqual(
      conversations5.conversations.reduce((sum, row) => sum + row.requests, 0),
    );
    expect(conversations5.conversations.map((row) => row.key).sort()).toEqual(
      conversations24.conversations.map((row) => row.key).sort(),
    );
    for (const row of [...conversations24.conversations, ...conversations5.conversations]) {
      expect(row.first_at).toEqual(expect.any(String));
      expect(row.last_at).toEqual(expect.any(String));
    }

    const upstreams24 = collectOne({ name: "live.upstreams", params: { window: "24h" } }) as {
      upstreams: Array<{ usage: { requests: number } | null }>;
    };
    const upstreams5 = collectOne({ name: "live.upstreams", params: { window: "5m" } }) as {
      upstreams: Array<{ usage: { requests: number } | null }>;
    };
    expect(upstreams24.upstreams[0]?.usage?.requests ?? 0).toBeGreaterThan(
      upstreams5.upstreams[0]?.usage?.requests ?? 0,
    );

    const series24 = collectOne({
      name: "live.timeseries",
      params: { metric: "requests", window: "24h" },
    }) as { points: unknown[] };
    const series5 = collectOne({
      name: "live.timeseries",
      params: { metric: "requests", window: "5m" },
    }) as { points: unknown[] };
    expect(series24.points).toHaveLength(25);
    expect(series5.points).toHaveLength(6);
  });

  it("keeps window metadata on live conversation and upstream ticks", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    const runtime = createDemoRuntime("live", "active");
    const { frames, handle } = collect(runtime, [
      { name: "live.conversations", params: { limit: 20, window: "1h" } },
      { name: "live.upstreams", params: { window: "48h" } },
    ]);
    vi.advanceTimersByTime(50);
    vi.advanceTimersByTime(5_000);
    handle.close();
    const windowOf = (frame: LiveFrame | undefined): string | undefined => {
      const payload = frame?.payload;
      if (!payload || typeof payload !== "object" || !("window" in payload)) return undefined;
      return typeof payload.window === "string" ? payload.window : undefined;
    };
    const conversations = frames.filter(
      (frame) => frame.topic === "live.conversations" && frame.type === "live",
    );
    const upstreams = frames.filter(
      (frame) => frame.topic === "live.upstreams" && frame.type === "live",
    );
    expect(windowOf(conversations.at(-1))).toBe("1h");
    expect(windowOf(upstreams.at(-1))).toBe("48h");
  });

  it("keeps demo summary totals monotonic across windows", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    const totals = ["5m", "1h", "24h", "48h", "1w", "all"].map((window) => {
      const runtime = createDemoRuntime("live", "active");
      const { frames, handle } = collect(runtime, [{ name: "live.summary", params: { window } }]);
      vi.advanceTimersByTime(50);
      const payload = frames[0]?.payload as { totals: { requests: number } };
      handle.close();
      return payload.totals.requests;
    });
    for (let i = 1; i < totals.length; i += 1) {
      expect(totals[i]).toBeGreaterThanOrEqual(totals[i - 1]);
    }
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

  it("renders both affinity switches on the working set", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "active");
    const { frames, handle } = collect(runtime, [
      { name: "live.conversations", params: { limit: 20 } },
    ]);
    vi.advanceTimersByTime(50);
    const payload = frames[0].payload as { conversations: LiveConversation[] };
    handle.close();
    const affinityOf = (key: string) =>
      payload.conversations.find((conversation) => conversation.key === key)?.affinity?.[0];

    // The seeded conversation keeps an automatic exact bucket while its newest
    // attempt left it: the chip renders `old → new` against that bucket.
    const temporary = affinityOf("demo-scene-key-2|demo-scene-cache-1");
    expect(temporary?.source).toBe("exact");
    expect(temporary?.switch?.reason).toBe("temporary_failover");
    expect(temporary?.switch?.from_upstream_id).toBe(temporary?.effective_upstream_id);

    // The chip renders 绑定失效 → new for a fault takeover (SPEC.md:245); the
    // wire does not send affinity_previous_upstream_id yet, so only the target
    // is asserted here.
    const fault = affinityOf("demo-scene-key-2|demo-scene-cache-13");
    expect(fault?.switch?.reason).toBe("fault_failover");
    expect(fault?.switch?.to_upstream_id).not.toBe(fault?.effective_upstream_id);
  });

  it("re-emits the upstream detail topic on every tick", () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "active");
    const { frames, handle } = collect(runtime, [
      {
        name: "live.upstream-detail",
        params: { upstream_id: "demo-scene-upstream-1", section: "models", limit: 20 },
      },
    ]);
    vi.advanceTimersByTime(50);
    const framesOfTopic = () => frames.filter((frame) => frame.topic === "live.upstream-detail");
    const first = framesOfTopic()[0].payload as LiveUpstreamDetailPayload;
    vi.advanceTimersByTime(5_000);
    const detail = framesOfTopic();
    handle.close();

    expect(detail.length).toBeGreaterThan(1);
    expect(detail[detail.length - 1].type).toBe("live");
    const second = detail[detail.length - 1].payload as LiveUpstreamDetailPayload;
    // The window ages with the tick instead of staying frozen at subscribe time.
    expect(Date.parse(second.captured_at ?? "")).toBeGreaterThan(
      Date.parse(first.captured_at ?? ""),
    );
    const window = (page: LiveUpstreamDetailPayload) => page.metrics?.map((entry) => entry.m5);
    expect(window(second)).not.toEqual(window(first));
    // The tick's own call is inside the five-minute window, so the block carries
    // real readings where the frozen snapshot had none.
    expect(window(second)?.some((m5) => m5.duration_avg_ms !== null)).toBe(true);
  });

  it("reads a demo affinity write back into the conversation frame", async () => {
    vi.useFakeTimers();
    const runtime = createDemoRuntime("live", "active");
    const restore = installMockTransport(runtime.state);
    const written = await (
      await fetch("/api/affinity-bindings/demo-scene-key-1/demo-scene-cache-2/fallback", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ upstream_id: "demo-scene-upstream-3" }),
      })
    ).json();
    const { frames, handle } = collect(runtime, [
      { name: "live.conversations", params: { limit: 20 } },
    ]);
    vi.advanceTimersByTime(50);
    restore();
    const payload = frames[0].payload as { conversations: LiveConversation[] };
    handle.close();

    const conversation = payload.conversations.find(
      (entry) => entry.key === "demo-scene-key-1|demo-scene-cache-2",
    );
    expect(written.fallback.upstream_id).toBe("demo-scene-upstream-3");
    // The card, the frame and the API read the state the write left behind.
    expect(conversation?.affinity?.[0].effective_upstream_id).toBe(written.fallback.upstream_id);
  });
});
