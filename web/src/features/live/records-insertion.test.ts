import { describe, expect, it } from "vitest";
import {
  adoptAllRows,
  INSERT_GAP_MS,
  type InsertionState,
  planInsertion,
} from "./records-insertion";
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

function inflight(id: string, at: number): StreamRow {
  return {
    kind: "inflight",
    key: `inflight:${id}`,
    identity: id,
    record: {
      request_id: id,
      instance_id: "core-1",
      started_at: new Date(at).toISOString(),
    },
  };
}

const AT = 1_000_000;

describe("record insertion damping", () => {
  it("releases the first row at once and then one per gap", () => {
    const rows = [terminal("a", AT), terminal("b", AT), terminal("c", AT)];
    let plan = planInsertion(adoptAllRows([], AT), rows, AT);
    expect(plan.released).toBe(true);
    expect(plan.state.displayed.map((row) => row.identity)).toEqual(["a"]);

    plan = planInsertion(plan.state, rows, AT + INSERT_GAP_MS - 1);
    expect(plan.released).toBe(false);
    expect(plan.state.displayed.map((row) => row.identity)).toEqual(["a"]);

    plan = planInsertion(plan.state, rows, AT + INSERT_GAP_MS);
    expect(plan.released).toBe(true);
    expect(plan.state.displayed.map((row) => row.identity)).toEqual(["a", "b"]);

    plan = planInsertion(plan.state, rows, AT + INSERT_GAP_MS * 2);
    expect(plan.state.displayed.map((row) => row.identity)).toEqual(["a", "b", "c"]);
  });

  it("adopts a large backlog in one go instead of trailing for seconds", () => {
    const rows = Array.from({ length: 12 }, (_, index) => terminal(`r${index}`, AT));
    const plan = planInsertion(adoptAllRows([], AT), rows, AT);
    expect(plan.flushed).toBe(true);
    expect(plan.released).toBe(false);
    expect(plan.state.displayed).toHaveLength(12);
    expect(plan.state.pending).toHaveLength(0);
  });

  it("flushes the backlog once the oldest pending row waited a second", () => {
    const rows = Array.from({ length: 8 }, (_, index) => terminal(`r${index}`, AT));
    let plan = planInsertion(adoptAllRows([], AT), rows, AT);
    for (let elapsed = INSERT_GAP_MS; elapsed <= 800; elapsed += INSERT_GAP_MS) {
      plan = planInsertion(plan.state, rows, AT + elapsed);
    }
    expect(plan.state.pending).toHaveLength(5);
    const flushed = planInsertion(plan.state, rows, AT + 1_000);
    expect(flushed.flushed).toBe(true);
    expect(flushed.state.displayed).toHaveLength(8);
  });

  it("keeps an in-flight row in place until its terminal replacement is released", () => {
    const before = inflight("x", AT);
    const after = terminal("x", AT + 500);
    const state: InsertionState = {
      displayed: [before],
      pending: [],
      lastReleasedAt: AT,
      pendingSince: null,
      initialized: true,
    };

    const waiting = planInsertion(state, [after], AT + 100);
    expect(waiting.released).toBe(false);
    expect(waiting.state.displayed[0]?.key).toBe(before.key);
    expect(waiting.state.pending[0]?.key).toBe(after.key);

    const released = planInsertion(waiting.state, [after], AT + INSERT_GAP_MS);
    expect(released.released).toBe(true);
    expect(released.state.displayed[0]?.key).toBe(after.key);
  });

  it("drops a displayed row that vanished from the merged stream", () => {
    const state = adoptAllRows([terminal("a", AT), terminal("b", AT)], AT);
    const plan = planInsertion(state, [terminal("a", AT + 1)], AT + INSERT_GAP_MS);
    expect(plan.state.displayed.map((row) => row.identity)).toEqual(["a"]);
  });
});
