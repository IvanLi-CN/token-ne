import { describe, expect, it } from "vitest";
import { compactDuration, compactNumber, durationSpec, numberSpec } from "./adaptive-value";

describe("adaptive live values", () => {
  it("scales large token counts into compact units", () => {
    expect(compactNumber(4_177_545_318)).toBe("4.18B");
    expect(numberSpec(4_177_545_318).preferred).toBe(1);
    expect(numberSpec(4_177_545_318).full).toBe("4,177,545,318");
    expect(compactNumber(757_237)).toBe("757K");
    expect(compactNumber(840)).toBe("840");
  });

  it("scales milliseconds into readable durations", () => {
    expect(compactDuration(10_040.46)).toBe("10.04 s");
    expect(compactDuration(950)).toBe("950 ms");
    expect(compactDuration(125_000)).toBe("2.1 min");
    expect(durationSpec(10_040.46).candidates[0]).toBe("10.04 s");
  });
});
