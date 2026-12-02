import { expect, it } from "vitest";
import type { RequestSummary } from "./api";
import { requestCountLabel } from "./presentation";

function row(overrides: Partial<RequestSummary>): RequestSummary {
  return overrides as RequestSummary;
}

it("labels imported rollup buckets by provenance even for one request", () => {
  expect(
    requestCountLabel(
      row({ source: "archive", request_id: "rollup:1790000000", request_count: 1 }),
    ),
  ).toBe("1（小时汇总桶）");
});

it("does not fabricate a count for a missing imported bucket total", () => {
  expect(
    requestCountLabel(
      row({ source: "archive", request_id: "rollup:1790000000", request_count: null }),
    ),
  ).toBe("—（小时汇总桶）");
});

it("keeps gateway request counts plain", () => {
  expect(requestCountLabel(row({ source: "gateway", request_id: "req-1", request_count: 7 }))).toBe(
    "7",
  );
});

it("does not label per-call imported rows as hourly buckets", () => {
  expect(
    requestCountLabel(row({ source: "archive", request_id: "req-imported", request_count: 1 })),
  ).toBe("1");
});
