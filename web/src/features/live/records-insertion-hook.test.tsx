// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INSERT_GAP_MS, INSERT_MAX_LAG_MS, useRecordInsertion } from "./records-insertion";
import type { StreamRow } from "./records-stream";

function terminal(id: string, at: number): StreamRow {
  return {
    kind: "terminal",
    key: `terminal:${id}`,
    identity: id,
    record: {
      event_id: `event-${id}`,
      request_id: id,
      occurred_at: new Date(at).toISOString(),
      outcome: "success",
      attempt_count: 1,
    },
  };
}

const AT = 1_000_000;

describe("record insertion hook", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("commits the bounded backlog flush from the timer path", () => {
    vi.useFakeTimers();
    const rows = Array.from({ length: 8 }, (_, index) => terminal(`r${index}`, AT));
    const { result, rerender } = renderHook(
      ({ rows }: { rows: StreamRow[] }) =>
        useRecordInsertion(rows, { enabled: true, paused: false, resetKey: "test" }),
      { initialProps: { rows: [] as StreamRow[] } },
    );

    act(() => {
      rerender({ rows });
    });
    act(() => {
      // The next release timer fires at ~1200ms; the stale branch flushes there.
      vi.advanceTimersByTime(INSERT_MAX_LAG_MS + INSERT_GAP_MS + 100);
    });

    expect(result.current.rows).toHaveLength(8);
  });
});
