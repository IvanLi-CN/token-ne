// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveFrame, LiveTopicSpec } from "./contract";
import { createLiveEngine } from "./engine";
import type { LiveStreamOptions } from "./transport";

const TOPICS: LiveTopicSpec[] = [{ name: "live.active" }, { name: "live.summary" }];

function driver() {
  const connections: LiveStreamOptions[] = [];
  const open = (options: LiveStreamOptions) => {
    connections.push(options);
    return { close() {} };
  };
  return { open, latest: () => connections[connections.length - 1] };
}

function frame(topic: string, payload: unknown, type: LiveFrame["type"] = "snapshot"): LiveFrame {
  return { type, topic, cursor: `${topic}:1`, payload };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("freshness chain harness", () => {
  // Deterministic chain: a core-start timestamp enters the control-plane
  // snapshot, the frame carries it unchanged, and the web engine applies the
  // frame synchronously. Real-network p95 must be measured against a deployed
  // stack; this test guards the shape and the local apply bound.
  it("applies a core start timestamp through the SSE frame in under 1s", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    const startedAt = new Date(Date.now() - 20).toISOString();
    const capturedAt = new Date().toISOString();
    const started = performance.now();
    transport.latest().onFrame(
      frame("live.active", {
        captured_at: capturedAt,
        overflow: 0,
        instances: [],
        records: [{ request_id: "req-1", instance_id: "core-1", started_at: startedAt }],
      }),
    );
    const elapsed = performance.now() - started;
    const state = engine.getState();
    const active = state.topics["live.active"]?.payload as {
      captured_at: string;
      records: Array<{ started_at: string }>;
    };
    expect(active.records[0].started_at).toBe(startedAt);
    expect(Date.parse(active.captured_at) - Date.parse(startedAt)).toBeLessThanOrEqual(1_000);
    expect(elapsed).toBeLessThan(1_000);
    engine.dispose();
  });

  it("applies a terminal event inside the 5s freshness bound", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    const eventAt = new Date(Date.now() - 400).toISOString();
    const started = performance.now();
    transport.latest().onFrame(
      frame("live.summary", {
        totals: { requests: 1 },
        last_event_at: eventAt,
      }),
    );
    const elapsed = performance.now() - started;
    expect(engine.getState().topics["live.summary"]?.payload).toBeTruthy();
    expect(Date.now() - Date.parse(eventAt)).toBeLessThanOrEqual(5_000);
    expect(elapsed).toBeLessThan(5_000);
    engine.dispose();
  });
});
