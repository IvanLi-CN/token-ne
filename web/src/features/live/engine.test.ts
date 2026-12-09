// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveFrame, LiveTopicSpec } from "./contract";
import { createLiveEngine } from "./engine";
import type { LiveStreamOptions } from "./transport";

const TOPICS: LiveTopicSpec[] = [{ name: "live.summary", params: { range: "today" } }];

function frame(
  topic: string,
  payload: unknown,
  type: LiveFrame["type"] = "live",
  cursor = `${topic}:1`,
): LiveFrame {
  return { type, topic, cursor, payload };
}

function driver() {
  const connections: LiveStreamOptions[] = [];
  const closed: number[] = [];
  const open = (options: LiveStreamOptions) => {
    connections.push(options);
    return {
      close() {
        closed.push(connections.length - 1);
      },
    };
  };
  return {
    open,
    connections,
    closed,
    latest: () => connections[connections.length - 1],
  };
}

const summary = (requests: number) => ({ totals: { requests }, rates: {} });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("live stream engine", () => {
  it("reconnects after the provider cleans up and remounts", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    engine.dispose();
    engine.start();
    expect(transport.connections).toHaveLength(2);
    transport.latest().onOpen?.();
    transport.latest().onFrame(frame("live.summary", summary(1), "snapshot"));
    expect(engine.getState().status).toBe("live");
    expect(engine.getState().topics["live.summary"]?.payload).toEqual(summary(1));
    engine.dispose();
  });

  it("applies snapshot, replay and live in order and resumes from the last cursor", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    const first = transport.latest();
    first.onOpen?.();
    first.onFrame(frame("live.summary", summary(1), "snapshot", "c1"));
    first.onFrame(frame("live.summary", summary(2), "replay", "c2"));
    first.onFrame(frame("live.summary", summary(3), "live", "c3"));
    const state = engine.getState();
    expect(state.status).toBe("live");
    expect(state.topics["live.summary"]?.payload).toEqual(summary(3));
    expect(state.resume).toBe("c3");
    expect(state.topics["live.summary"]?.snapshotAt).not.toBeNull();

    first.onError({ message: "网络中断", retryable: true });
    expect(engine.getState().status).toBe("reconnecting");
    expect(engine.getState().attempts).toBe(1);
    const nextRetryAt = engine.getState().nextRetryAt;
    expect(nextRetryAt).not.toBeNull();
    expect((nextRetryAt ?? 0) - Date.now()).toBe(2_000);
    vi.advanceTimersByTime(2_000);
    expect(transport.connections).toHaveLength(2);
    expect(transport.latest().resume).toBe("c3");
    transport.latest().onFrame(frame("live.summary", summary(4), "live", "c4"));
    expect(engine.getState().status).toBe("live");
    expect(engine.getState().attempts).toBe(0);
    engine.dispose();
  });

  it("advances the render clock only on the aligned 500ms tick", () => {
    const transport = driver();
    let at = 1_000_000;
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open, now: () => at });
    engine.start();
    const started = engine.getState().now;
    expect(started).toBe(at);

    transport.latest().onFrame(frame("live.summary", summary(1), "live"));
    expect(engine.getState().now).toBe(started);

    at += 500;
    vi.advanceTimersByTime(500);
    expect(engine.getState().now).toBe(started + 500);
    engine.dispose();
  });

  it("backs off 2s to 30s and stops automatic reconnects after 10 minutes", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    transport.latest().onFrame(frame("live.summary", summary(1), "snapshot", "c1"));
    const delays: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      transport.latest().onError({ message: "断线", retryable: true });
      const nextRetryAt = engine.getState().nextRetryAt;
      if (nextRetryAt === null) throw new Error("expected a scheduled reconnect");
      const at = nextRetryAt - Date.now();
      delays.push(at);
      vi.advanceTimersByTime(at);
    }
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);

    for (let attempt = 0; attempt < 40 && !engine.getState().stopped; attempt += 1) {
      transport.latest()?.onError({ message: "断线", retryable: true });
      const next = engine.getState().nextRetryAt;
      if (next === null) break;
      vi.advanceTimersByTime(next - Date.now());
    }
    expect(engine.getState().stopped).toBe(true);
    expect(engine.getState().status).toBe("stopped");
    const connections = transport.connections.length;
    vi.advanceTimersByTime(120_000);
    expect(transport.connections).toHaveLength(connections);
    engine.dispose();
  });

  it("marks stale after 10s, drops a silent socket and keeps the cached snapshot", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    transport.latest().onOpen?.();
    transport.latest().onFrame(frame("live.summary", summary(9), "snapshot", "c1"));
    const started = Date.now();
    vi.advanceTimersByTime(11_000);
    expect(Date.now() - started).toBe(11_000);
    expect(engine.getState().status).toBe("stale");
    const cachedAt = engine.getState().topics["live.summary"]?.snapshotAt;
    expect(cachedAt).not.toBeNull();

    vi.advanceTimersByTime(20_000);
    expect(engine.getState().status).toBe("reconnecting");
    expect(engine.getState().disconnectReason).toContain("心跳");
    expect(engine.getState().topics["live.summary"]?.snapshotAt).toBe(cachedAt);
    engine.dispose();
  });

  it("shows offline after two minutes of disconnection", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    transport.latest().onFrame(frame("live.summary", summary(1), "snapshot", "c1"));
    transport.latest().onError({ message: "断线", retryable: true });
    for (let attempt = 0; attempt < 8 && engine.getState().status !== "offline"; attempt += 1) {
      vi.advanceTimersByTime(30_000);
      transport.latest()?.onError({ message: "断线", retryable: true });
    }
    expect(engine.getState().status).toBe("offline");
    expect(engine.getState().topics["live.summary"]?.payload).toEqual(summary(1));
    engine.dispose();
  });

  it("isolates an unavailable topic and keeps the rest updating", () => {
    const topics: LiveTopicSpec[] = [{ name: "live.summary" }, { name: "live.errors" }];
    const transport = driver();
    const engine = createLiveEngine({ topics, open: transport.open });
    engine.start();
    const options = transport.latest();
    options.onFrame(frame("live.summary", summary(1), "snapshot", "s1"));
    options.onFrame(frame("live.errors", { total_failures: 0 }, "snapshot", "e1"));
    options.onFrame({
      type: "unavailable",
      topic: "live.errors",
      cursor: "e2",
      payload: {},
      error_code: "unavailable",
      message: "错误 topic 不可用",
    });
    options.onFrame(frame("live.summary", summary(2), "live", "s2"));
    const state = engine.getState();
    expect(state.status).toBe("live");
    expect(state.topics["live.errors"]?.unavailable?.code).toBe("unavailable");
    expect(state.topics["live.summary"]?.payload).toEqual(summary(2));
    engine.dispose();
  });

  it("stops on 401 without scheduling reconnects", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    transport.latest().onFrame(frame("live.summary", summary(1), "snapshot", "c1"));
    transport.latest().onError({ message: "会话失效", status: 401, retryable: false });
    expect(engine.getState().status).toBe("unauthorized");
    expect(engine.getState().stopped).toBe(true);
    vi.advanceTimersByTime(600_000);
    expect(transport.connections).toHaveLength(1);
    engine.dispose();
  });

  it("reopens the channel with new topic parameters", () => {
    const transport = driver();
    const engine = createLiveEngine({ topics: TOPICS, open: transport.open });
    engine.start();
    transport.latest().onFrame(frame("live.summary", summary(1), "snapshot", "c1"));
    engine.setTopics([{ name: "live.summary", params: { range: "yesterday" } }]);
    expect(transport.connections).toHaveLength(2);
    expect(transport.latest().topics[0].params).toEqual({ range: "yesterday" });
    expect(transport.latest().resume).toBe("c1");
    expect(engine.getState().topics["live.summary"]?.payload).toEqual(summary(1));
    engine.dispose();
  });
});
