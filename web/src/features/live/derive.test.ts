import { describe, expect, it } from "vitest";
import { activityBuckets, MINUTE, seriesStride } from "./derive";

function bucket(minute: number): string {
  return new Date(Date.UTC(2026, 11, 3, 0, minute)).toISOString();
}

describe("seriesStride", () => {
  it("detects a compacted ten-minute grid", () => {
    const points = [0, 10, 20].map((minute) => ({ bucket: bucket(minute) }));
    expect(seriesStride(points)).toBe(10 * MINUTE);
  });

  it("falls back to five minutes for a single point", () => {
    expect(seriesStride([{ bucket: bucket(0) }])).toBe(5 * MINUTE);
  });
});

describe("activityBuckets", () => {
  it("does not fabricate empty buckets between compacted points", () => {
    const points = [0, 10, 20].map((minute) => ({
      bucket: bucket(minute),
      requests: 5,
    }));
    const result = activityBuckets(points, Date.parse(bucket(0)), Date.parse(bucket(25)));
    expect(result.stride).toBe(10 * MINUTE);
    expect(result.points.map((point) => point.bucket)).toEqual([bucket(0), bucket(10), bucket(20)]);
    expect(result.points.map((point) => point.requests)).toEqual([5, 5, 5]);
  });

  it("keeps the delivered phase for compacted points", () => {
    const points = [5, 15, 25].map((minute) => ({
      bucket: bucket(minute),
      requests: 2,
    }));
    const result = activityBuckets(points, Date.parse(bucket(0)), Date.parse(bucket(30)));
    expect(result.points.map((point) => point.bucket)).toEqual([bucket(5), bucket(15), bucket(25)]);
  });

  it("keeps the first partial bucket for a rolling window", () => {
    const points = [{ bucket: bucket(0), requests: 3 }];
    const result = activityBuckets(
      points,
      Date.parse(bucket(0)) + 30 * MINUTE,
      Date.parse(bucket(0)) + 2 * 60 * MINUTE,
      60 * MINUTE,
    );
    expect(result.points.map((point) => point.bucket)).toEqual([bucket(0), bucket(60)]);
    expect(result.points.map((point) => point.requests)).toEqual([3, 0]);
  });

  it("fills a genuine five-minute gap with zero", () => {
    const points = [0, 5, 15].map((minute, index) => ({
      bucket: bucket(minute),
      requests: index + 1,
    }));
    const result = activityBuckets(points, Date.parse(bucket(0)), Date.parse(bucket(20)));
    expect(result.stride).toBe(5 * MINUTE);
    expect(result.points.map((point) => point.requests)).toEqual([1, 2, 0, 3]);
  });

  it("uses the window fallback stride for a single all-window point", () => {
    const point = { bucket: bucket(0), requests: 12 };
    const result = activityBuckets(
      [point],
      Date.parse(bucket(0)),
      Date.parse(bucket(0)) + 24 * 60 * MINUTE,
      24 * 60 * MINUTE,
      true,
    );
    expect(result.stride).toBe(24 * 60 * MINUTE);
    expect(result.points[0]?.requests).toBe(12);
    expect(result.points.every((entry) => entry.bucket.endsWith("T00:00:00.000Z"))).toBe(true);
  });

  it("keeps delivered daily buckets across DST gaps for all", () => {
    const points = [
      { bucket: "2026-03-08T05:00:00.000Z", requests: 1 },
      { bucket: "2026-03-09T04:00:00.000Z", requests: 2 },
    ];
    const result = activityBuckets(
      points,
      Date.parse(points[0].bucket),
      Date.parse(points[1].bucket) + 1,
      24 * 60 * MINUTE,
      true,
    );
    expect(result.stride).toBe(24 * 60 * MINUTE);
    expect(result.points.map((point) => point.bucket)).toEqual(points.map((point) => point.bucket));
    expect(result.points.map((point) => point.requests)).toEqual([1, 2]);
  });

  it("keeps a 25-hour delivered bucket that overlaps the window start", () => {
    const start = Date.UTC(2026, 10, 1, 4, 0, 0);
    const next = start + 25 * 60 * MINUTE;
    const points = [
      { bucket: new Date(start).toISOString(), requests: 1 },
      { bucket: new Date(next).toISOString(), requests: 2 },
    ];
    const result = activityBuckets(
      points,
      start + 24.5 * 60 * MINUTE,
      next + 1,
      24 * 60 * MINUTE,
      true,
    );
    expect(result.points.map((point) => point.bucket)).toEqual(points.map((point) => point.bucket));
  });
});
