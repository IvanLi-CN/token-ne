// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveProvider } from "./context";
import type { LiveTopicSpec } from "./contract";
import { ActivitySection } from "./panels-activity";
import {
  type LiveStreamOptions,
  type OpenLiveStream,
  resetLiveTransport,
  setLiveTransport,
} from "./transport";

const topics: LiveTopicSpec[] = [
  { name: "live.summary", params: { window: "24h" } },
  { name: "live.active" },
  { name: "live.timeseries", params: { metric: "requests", window: "24h" } },
];

function mockTransport(now: number): OpenLiveStream {
  return (options: LiveStreamOptions) => {
    queueMicrotask(() => {
      options.onOpen?.();
      const from = new Date(now - 24 * 60 * 60 * 1000).toISOString();
      const to = new Date(now).toISOString();
      for (const spec of options.topics) {
        const payload =
          spec.name === "live.summary"
            ? { window: "24h", bounds: { from, to }, totals: {}, rates: {}, active: {} }
            : spec.name === "live.timeseries"
              ? { metric: "requests", window: "24h", interval: "1h", points: [] }
              : { captured_at: to, overflow: 0, records: [] };
        options.onFrame({
          type: "snapshot",
          topic: spec.name,
          cursor: `${spec.name}:1`,
          payload,
        });
      }
    });
    return { close() {} };
  };
}

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.useRealTimers();
});

function renderSection(now: number) {
  setLiveTransport(mockTransport(now));
  return render(
    <LiveProvider topics={topics} timing={{ tickMs: 500 }}>
      <ActivitySection
        window="24h"
        metric="requests"
        onMetric={() => {}}
        timelineWindow="15m"
        onTimelineWindow={() => {}}
      />
    </LiveProvider>,
  );
}

function windowLabel(): string {
  return screen.getByText(/^窗口 /).textContent ?? "";
}

describe("in-flight timeline window", () => {
  it("tracks the live clock until the user pans, then stays pinned", async () => {
    vi.useFakeTimers();
    renderSection(Date.now());
    await act(async () => {
      await Promise.resolve();
    });

    const live = windowLabel();
    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    const advanced = windowLabel();
    expect(advanced).not.toBe(live);

    fireEvent.click(screen.getByRole("button", { name: "前移" }));
    const panned = windowLabel();
    expect(panned).not.toBe(advanced);
    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    expect(windowLabel()).toBe(panned);

    fireEvent.click(screen.getByRole("button", { name: "回到现在" }));
    const liveAgain = windowLabel();
    expect(liveAgain).not.toBe(panned);
    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    expect(windowLabel()).not.toBe(liveAgain);
  });
});
