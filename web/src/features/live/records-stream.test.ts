import { describe, expect, it } from "vitest";
import { emptyRecordFilters } from "../records/filters";
import type { ActiveRecord, LiveRecord } from "./contract";
import {
  activeElapsedMs,
  freezeStream,
  mergeStreamRows,
  recordReceivedAtIso,
  updateFrozenStream,
} from "./records-stream";

function terminal(index: number, requestId = `req-${index}`): LiveRecord {
  return {
    event_id: `event-${index}`,
    request_id: requestId,
    occurred_at: new Date(1_000_000 - index * 1_000).toISOString(),
    requested_model: "model-a",
    resolved_model: "model-a",
    upstream_id: "upstream-a",
    downstream_key_id: "key-a",
    source: "gateway",
    outcome: "success",
    attempt_count: 1,
    duration_ms: 900,
  };
}

function active(requestId: string, overrides: Partial<ActiveRecord> = {}): ActiveRecord {
  return {
    request_id: requestId,
    instance_id: "core-1",
    requested_model: "model-a",
    resolved_model: "model-a",
    upstream_id: "upstream-a",
    downstream_key_id: "key-a",
    phase: "responding",
    started_at: new Date(1_000_000).toISOString(),
    attempt_count: 1,
    ...overrides,
  };
}

describe("mergeStreamRows", () => {
  it("orders by received time and deduplicates by request id with terminal priority", () => {
    const merged = mergeStreamRows(
      [active("req-0"), active("req-1")],
      [terminal(0, "req-0"), terminal(2)],
      emptyRecordFilters,
      { terminalOnly: false },
    );
    expect(merged.rows.map((row) => row.identity)).toEqual(["req-1", "req-0", "req-2"]);
    expect(merged.rows[0]?.kind).toBe("inflight");
    expect(merged.rows[1]?.kind).toBe("terminal");
    expect(merged.terminalCount).toBe(2);
  });

  it("filters active rows by the same fields as the records form", () => {
    const merged = mergeStreamRows(
      [
        active("req-0"),
        active("req-1", { requested_model: "model-b" }),
        active("req-2", { upstream_id: "upstream-b" }),
      ],
      [],
      { ...emptyRecordFilters, model: ["model-a"], upstream: ["upstream-a"] },
      { terminalOnly: false },
    );
    expect(merged.rows.map((row) => row.identity)).toEqual(["req-0"]);
  });

  it("sorts by received time rather than completion time", () => {
    const completedLate = {
      ...terminal(0, "req-late"),
      occurred_at: new Date(1_000_000).toISOString(),
      duration_ms: 5_000,
    };
    const completedEarly = {
      ...terminal(0, "req-early"),
      occurred_at: new Date(999_000).toISOString(),
      duration_ms: 1_000,
    };
    const merged = mergeStreamRows([], [completedLate, completedEarly], emptyRecordFilters, {
      terminalOnly: false,
    });
    expect(merged.rows.map((row) => row.identity)).toEqual(["req-early", "req-late"]);
    expect(recordReceivedAtIso(completedLate)).toBe(new Date(995_000).toISOString());
  });

  it("hides active rows for terminal outcome or HTTP status filters and terminal-only mode", () => {
    const activeRows = [active("req-0")];
    expect(
      mergeStreamRows(
        activeRows,
        [],
        { ...emptyRecordFilters, outcome: ["success"] },
        {
          terminalOnly: false,
        },
      ).rows,
    ).toHaveLength(0);
    expect(
      mergeStreamRows(
        activeRows,
        [],
        { ...emptyRecordFilters, http_status: ["200"] },
        {
          terminalOnly: false,
        },
      ).rows,
    ).toHaveLength(0);
    expect(
      mergeStreamRows(activeRows, [], emptyRecordFilters, { terminalOnly: true }).rows,
    ).toHaveLength(0);
  });

  it("caps the active group and reports hidden rows and hub overflow", () => {
    const activeRows = Array.from({ length: 105 }, (_, index) => active(`req-${index}`));
    const merged = mergeStreamRows(activeRows, [], emptyRecordFilters, {
      terminalOnly: false,
      overflow: 2,
    });
    expect(merged.inflightShown).toBe(100);
    expect(merged.inflightTotal).toBe(107);
    expect(merged.inflightHidden).toBe(7);
    expect(merged.rows).toHaveLength(100);
    expect(merged.rows.map((row) => row.identity)).toEqual(
      activeRows
        .map((row) => row.request_id)
        .sort((left, right) => left.localeCompare(right))
        .slice(0, 100),
    );
  });

  it("counts unknown-grace active rows in the shown total", () => {
    const merged = mergeStreamRows([active("req-0", { unknown: true })], [], emptyRecordFilters, {
      terminalOnly: false,
    });
    expect(merged.inflightShown).toBe(1);
    expect(merged.inflightTotal).toBe(1);
    expect(merged.inflightHidden).toBe(0);
  });
});

describe("paused stream", () => {
  it("keeps the frozen row set while updating existing rows in place", () => {
    const first = mergeStreamRows(
      [active("req-0", { phase: "requesting" }), active("req-1")],
      [terminal(2)],
      emptyRecordFilters,
      { terminalOnly: false },
    );
    const frozen = freezeStream(first.rows);
    const next = mergeStreamRows(
      [active("req-0", { phase: "responding", ttft_ms: 180 })],
      [terminal(2), terminal(3)],
      emptyRecordFilters,
      { terminalOnly: false },
    );
    const paused = updateFrozenStream(frozen, next.rows);
    expect(paused.rows.map((row) => row.identity)).toEqual(["req-0", "req-1", "req-2"]);
    expect(paused.rows[0]?.kind).toBe("inflight");
    expect(paused.rows[0]?.record).toMatchObject({ phase: "responding", ttft_ms: 180 });
    expect(paused.rows[1]?.kind).toBe("inflight");
    expect(paused.rows[1]?.record).toMatchObject({ unknown: true });
    expect(paused.newCount).toBe(1);
  });

  it("turns a frozen active row into its terminal record in place", () => {
    const first = mergeStreamRows([active("req-0")], [], emptyRecordFilters, {
      terminalOnly: false,
    });
    const frozen = freezeStream(first.rows);
    const next = mergeStreamRows([], [terminal(0, "req-0")], emptyRecordFilters, {
      terminalOnly: false,
    });
    const paused = updateFrozenStream(frozen, next.rows);
    expect(paused.rows).toHaveLength(1);
    expect(paused.rows[0]?.kind).toBe("terminal");
    expect(paused.rows[0]?.key).toBe("inflight:req-0");
    expect(paused.newCount).toBe(0);
  });

  it("keeps distinct terminal events sharing a request id while paused", () => {
    const first = mergeStreamRows(
      [],
      [terminal(0, "req-0"), terminal(1, "req-0")],
      emptyRecordFilters,
      { terminalOnly: false },
    );
    const frozen = freezeStream(first.rows);
    const next = mergeStreamRows(
      [],
      [terminal(0, "req-0"), terminal(1, "req-0")],
      emptyRecordFilters,
      { terminalOnly: false },
    );
    const paused = updateFrozenStream(frozen, next.rows);
    expect(
      paused.rows.map((row) => (row.kind === "terminal" ? row.record.event_id : null)),
    ).toEqual(["event-0", "event-1"]);
  });

  it("keeps the terminal promotion after the terminal record leaves the next snapshot", () => {
    const first = mergeStreamRows([active("req-0")], [], emptyRecordFilters, {
      terminalOnly: false,
    });
    const frozen = freezeStream(first.rows);
    const terminalSnapshot = mergeStreamRows([], [terminal(0, "req-0")], emptyRecordFilters, {
      terminalOnly: false,
    });
    const promoted = updateFrozenStream(frozen, terminalSnapshot.rows);
    expect(promoted.rows[0]?.kind).toBe("terminal");

    const empty = mergeStreamRows([], [], emptyRecordFilters, { terminalOnly: false });
    const paused = updateFrozenStream(frozen, empty.rows);
    expect(paused.rows).toHaveLength(1);
    expect(paused.rows[0]?.kind).toBe("terminal");
    expect(paused.rows[0]?.record).toMatchObject({ request_id: "req-0" });
  });

  it("hides filtered or terminal-only in-flight rows without marking them unknown", () => {
    const first = mergeStreamRows([active("req-0")], [terminal(1)], emptyRecordFilters, {
      terminalOnly: false,
    });
    const frozen = freezeStream(first.rows);
    const filtered = mergeStreamRows(
      [active("req-0")],
      [terminal(1)],
      { ...emptyRecordFilters, model: ["model-b"] },
      { terminalOnly: false },
    );
    const hidden = updateFrozenStream(frozen, filtered.rows, {
      liveActiveIds: new Set(["req-0"]),
      allIdentities: new Set(["req-0", "req-1"]),
    });
    expect(hidden.rows.map((row) => row.identity)).toEqual(["req-1"]);

    const terminalOnly = mergeStreamRows([], [terminal(1)], emptyRecordFilters, {
      terminalOnly: true,
    });
    const dropped = updateFrozenStream(frozen, terminalOnly.rows, {
      dropInflight: true,
      liveActiveIds: new Set(["req-0"]),
      allIdentities: new Set(["req-0", "req-1"]),
    });
    expect(dropped.rows.map((row) => row.identity)).toEqual(["req-1"]);
    expect(dropped.rows.some((row) => row.kind === "inflight")).toBe(false);

    const unfiltered = mergeStreamRows([active("req-0")], [terminal(1)], emptyRecordFilters, {
      terminalOnly: false,
    });
    const restored = updateFrozenStream(frozen, unfiltered.rows, {
      liveActiveIds: new Set(["req-0"]),
      allIdentities: new Set(["req-0", "req-1"]),
    });
    expect(restored.rows.map((row) => row.identity)).toEqual(["req-0", "req-1"]);
    expect(restored.rows[0]?.kind).toBe("inflight");
  });

  it("counts new rows from the unfiltered identities while paused", () => {
    const first = mergeStreamRows([active("req-0")], [], emptyRecordFilters, {
      terminalOnly: false,
    });
    const frozen = freezeStream(first.rows);
    const paused = updateFrozenStream(frozen, [], {
      dropInflight: true,
      allIdentities: new Set(["req-0", "req-1"]),
    });
    expect(paused.rows).toHaveLength(0);
    expect(paused.newCount).toBe(1);
  });
});

describe("activeElapsedMs", () => {
  it("returns the elapsed time from started_at and never a negative value", () => {
    expect(activeElapsedMs(active("req-0"), 1_002_500)).toBe(2_500);
    expect(
      activeElapsedMs(active("req-0", { started_at: new Date(1_000_000).toISOString() }), 999_000),
    ).toBe(0);
    expect(activeElapsedMs(active("req-0", { started_at: undefined }), 1_000_000)).toBeNull();
  });
});
