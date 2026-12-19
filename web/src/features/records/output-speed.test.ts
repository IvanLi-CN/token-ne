import { describe, expect, it } from "vitest";
import { outputSpeedLabel } from "./output-speed";

describe("outputSpeedLabel", () => {
  it("divides output tokens by response time (duration minus TTFT)", () => {
    // 100 tokens over 1,200 ms total with 200 ms TTFT => 1,000 ms response.
    expect(outputSpeedLabel(100, 1_200, 200)).toBe("100.0 tok/s");
    expect(outputSpeedLabel(587, 5_300, 420)).toBe("120.3 tok/s");
  });

  it("never falls back to total duration when TTFT is missing", () => {
    expect(outputSpeedLabel(100, 1_200, null)).toBe("—");
    expect(outputSpeedLabel(100, 1_200, undefined)).toBe("—");
  });

  it("returns unknown for a non-positive response window or missing output", () => {
    expect(outputSpeedLabel(100, 1_200, 1_200)).toBe("—");
    expect(outputSpeedLabel(100, 1_200, 1_500)).toBe("—");
    expect(outputSpeedLabel(null, 1_200, 200)).toBe("—");
    expect(outputSpeedLabel(0, 1_200, 200)).toBe("0.0 tok/s");
  });
});
