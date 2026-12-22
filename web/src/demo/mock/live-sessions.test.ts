import { describe, expect, test } from "vitest";
import type { LiveConversation } from "../../features/live/contract";
import { persistentSessionsPayload } from "./live-sessions";

const CAPTURED = "2026-12-21T10:00:00.000Z";

function conversation(overrides: Partial<LiveConversation> = {}): LiveConversation {
  return {
    key: "demo-key-1|demo-cache-1",
    downstream_key_id: "demo-key-1",
    prompt_cache_key: "demo-cache-1",
    models: ["atlas-1"],
    requests: 1,
    success_requests: 1,
    failure_requests: 0,
    first_at: "2026-12-21T09:00:00.000Z",
    last_at: "2026-12-21T09:59:00.000Z",
    ...overrides,
  };
}

describe("demo persistent sessions", () => {
  test("returns unknown when inferred activity timestamps are missing", () => {
    const payload = persistentSessionsPayload(
      [conversation({ last_at: undefined })],
      { sort: "last_activity" },
      CAPTURED,
    );
    expect(payload.conversations[0]?.status).toBe("unknown");
    expect(payload.conversations[0]?.status_inferred).toBe(true);
  });

  test("filters models with exact matching", () => {
    const rows = [
      conversation({ key: "k1", models: ["Atlas-1"], model: "Atlas-1" }),
      conversation({ key: "k2", models: ["atlas-2"], model: "atlas-2" }),
    ];
    expect(
      persistentSessionsPayload(rows, { model: "atlas-1" }, CAPTURED).conversations,
    ).toHaveLength(0);
    expect(
      persistentSessionsPayload(rows, { model: "Atlas-1" }, CAPTURED).conversations,
    ).toHaveLength(1);
  });

  test("uses a sort-bound keyset cursor that survives live inserts", () => {
    const rows = Array.from({ length: 51 }, (_, index) =>
      conversation({
        key: `k-${String(index).padStart(2, "0")}`,
        total_tokens: 1000 - index,
      }),
    );
    const first = persistentSessionsPayload(rows, { sort: "tokens", limit: 50 }, CAPTURED);
    expect(first.conversations).toHaveLength(50);
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).toBeTruthy();

    const inserted = conversation({ key: "k-new", total_tokens: 5000 });
    const second = persistentSessionsPayload(
      [inserted, ...rows],
      { sort: "tokens", limit: 50, cursor: first.next_cursor },
      CAPTURED,
    );
    expect(second.conversations.map((row) => row.key)).toEqual(["k-50"]);
    expect(second.has_more).toBe(false);

    const mismatched = persistentSessionsPayload(
      rows,
      { sort: "cost", limit: 50, cursor: first.next_cursor },
      CAPTURED,
    );
    expect(mismatched.conversations).toEqual([]);
  });

  test("strips recent calls from durable session cards", () => {
    const payload = persistentSessionsPayload(
      [conversation({ recent: [] })],
      { sort: "last_activity" },
      CAPTURED,
    );
    expect(payload.conversations[0]?.recent).toBeUndefined();
  });

  test("applies idle and ended thresholds to reported statuses", () => {
    const omp = {
      session_id: "0193f0c2-7b1a-7c3e-9f00-000000000006",
      status: "active" as const,
    };
    const idle = persistentSessionsPayload(
      [
        conversation({
          source: "omp",
          status: "active",
          status_inferred: false,
          omp,
          last_at: "2026-12-21T09:54:00.000Z",
        }),
      ],
      {},
      CAPTURED,
    ).conversations[0];
    expect(idle?.status).toBe("idle");
    expect(idle?.status_inferred).toBe(false);

    const ended = persistentSessionsPayload(
      [
        conversation({
          source: "omp",
          status: "active",
          status_inferred: false,
          omp,
          last_at: "2026-12-21T09:29:00.000Z",
        }),
      ],
      {},
      CAPTURED,
    ).conversations[0];
    expect(ended?.status).toBe("ended");
    expect(ended?.status_inferred).toBe(false);

    const gateway = persistentSessionsPayload(
      [
        conversation({
          source: "gateway",
          status: "active",
          status_inferred: false,
          last_at: "2026-12-21T09:29:00.000Z",
        }),
      ],
      {},
      CAPTURED,
    ).conversations[0];
    expect(gateway?.status).toBe("idle");
  });

  test("matches free text within each field instead of across concatenated fields", () => {
    const rows = [conversation({ title: "alpha", cwd: "beta" })];
    expect(
      persistentSessionsPayload(rows, { q: "alpha beta" }, CAPTURED).conversations,
    ).toHaveLength(0);
    expect(persistentSessionsPayload(rows, { q: "alpha" }, CAPTURED).conversations).toHaveLength(1);
  });
});
