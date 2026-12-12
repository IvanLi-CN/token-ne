import { describe, expect, it } from "vitest";
import { applyTimeRange, type TimeRange, timeRangeFromParams } from "./time-range";

const fallback: TimeRange = { preset: "今天" };

describe("time range URL state", () => {
  it("parses preset slugs and legacy labels", () => {
    expect(timeRangeFromParams(new URLSearchParams("range=7d"), fallback)).toEqual({
      preset: "近 7 天",
    });
    expect(timeRangeFromParams(new URLSearchParams("range=近 30 天"), fallback)).toEqual({
      preset: "近 30 天",
    });
  });

  it("parses a complete custom range and rejects an incomplete one", () => {
    const from = "2026-12-01T00:00:00.000Z";
    const to = "2026-12-02T00:00:00.000Z";
    expect(
      timeRangeFromParams(new URLSearchParams({ range: "custom", from, to }), fallback),
    ).toEqual({ preset: "自定义", from, to });
    expect(timeRangeFromParams(new URLSearchParams("range=custom&from=bad"), fallback)).toBe(
      fallback,
    );
  });

  it("writes presets and clears stale custom bounds", () => {
    const current = new URLSearchParams("range=custom&from=a&to=b&scope=history");
    const next = applyTimeRange(current, { preset: "近 7 天" });
    expect(next.get("range")).toBe("7d");
    expect(next.get("from")).toBeNull();
    expect(next.get("to")).toBeNull();
    expect(next.get("scope")).toBe("history");
  });

  it("writes custom bounds without dropping unrelated params", () => {
    const next = applyTimeRange(new URLSearchParams("scope=history"), {
      preset: "自定义",
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-02T00:00:00.000Z",
    });
    expect(next.get("range")).toBe("custom");
    expect(next.get("from")).toBe("2026-12-01T00:00:00.000Z");
    expect(next.get("to")).toBe("2026-12-02T00:00:00.000Z");
    expect(next.get("scope")).toBe("history");
  });
});
