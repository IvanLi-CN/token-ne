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

function eventId(row: StreamRow): string | null {
  return row.kind === "terminal" ? row.record.event_id : null;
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

  it("updates an in-flight row to terminal in place without entrance damping", () => {
    const before = inflight("x", AT);
    const after = terminal("x", AT + 500);
    const state: InsertionState = {
      displayed: [before],
      pending: [],
      lastReleasedAt: AT,
      pendingSince: null,
      initialized: true,
    };

    const updated = planInsertion(state, [after], AT + 100);
    expect(updated.released).toBe(false);
    expect(updated.state.displayed[0]?.key).toBe(before.key);
    expect(updated.state.displayed[0]?.kind).toBe("terminal");
    expect(updated.state.pending).toHaveLength(0);
  });

  it("drops a displayed row that vanished from the merged stream", () => {
    const state = adoptAllRows([terminal("a", AT), terminal("b", AT)], AT);
    const plan = planInsertion(state, [terminal("a", AT + 1)], AT + INSERT_GAP_MS);
    expect(plan.state.displayed.map((row) => row.identity)).toEqual(["a"]);
  });

  it("keeps multiple terminal rows sharing a request_id", () => {
    const first = terminal("x", AT);
    const second = terminal("x", AT + 100);
    second.key = "terminal:event-x-2";
    second.record = { ...second.record, event_id: "event-x-2" };
    const state: InsertionState = {
      displayed: [inflight("x", AT)],
      pending: [],
      lastReleasedAt: AT,
      pendingSince: null,
      initialized: true,
    };

    let plan = planInsertion(state, [first, second], AT + 100);
    expect(plan.state.displayed.map(eventId)).toEqual(["event-x"]);
    expect(plan.state.pending.map(eventId)).toEqual(["event-x-2"]);

    plan = planInsertion(plan.state, [first, second], AT + 100 + INSERT_GAP_MS);
    expect(plan.state.displayed.map(eventId)).toEqual(["event-x", "event-x-2"]);
    expect(plan.state.pending).toHaveLength(0);
  });

  it("does not repaint a leaving terminal row with another event of the same request_id", () => {
    const first = terminal("x", AT);
    const second = terminal("x", AT + 100);
    second.key = "terminal:event-x-2";
    second.record = { ...second.record, event_id: "event-x-2" };
    const state = adoptAllRows([first], AT);

    const plan = planInsertion(state, [second], AT + INSERT_GAP_MS);
    expect(plan.state.displayed.map(eventId)).toEqual(["event-x-2"]);
    expect(plan.state.displayed.map((row) => row.key)).toEqual(["terminal:event-x-2"]);
  });

  it("keeps a newer terminal event ahead of an earlier in-place promoted row", () => {
    const first = terminal("x", AT);
    const second = terminal("x", AT + 100);
    second.key = "terminal:event-x-2";
    second.record = { ...second.record, event_id: "event-x-2" };
    let plan = planInsertion(
      {
        displayed: [inflight("x", AT)],
        pending: [],
        lastReleasedAt: AT,
        pendingSince: null,
        initialized: true,
      },
      [first],
      AT + 50,
    );
    expect(plan.state.displayed.map(eventId)).toEqual(["event-x"]);

    plan = planInsertion(plan.state, [second, first], AT + 100);
    expect(plan.state.displayed.map(eventId)).toEqual(["event-x"]);
    expect(plan.state.pending.map(eventId)).toEqual(["event-x-2"]);

    plan = planInsertion(plan.state, [second, first], AT + 100 + INSERT_GAP_MS);
    expect(plan.state.displayed.map(eventId)).toEqual(["event-x-2", "event-x"]);
  });
});
