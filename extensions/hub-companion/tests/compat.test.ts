import { describe, expect, it } from "vitest";
import { checkHubCompatibility } from "../src/core/compat";

describe("HUB compatibility gate", () => {
  it("allows the observed 0.9.x surface to write", () => {
    expect(checkHubCompatibility("v0.9.32")).toMatchObject({ supported: true, writeAllowed: true });
    expect(checkHubCompatibility("0.9.0")).toMatchObject({ supported: true, writeAllowed: true });
  });

  it("blocks unverified or unparsable versions", () => {
    for (const version of ["v1.0.0", "0.10.0", "garbage", null, undefined]) {
      const result = checkHubCompatibility(version);
      expect(result.writeAllowed).toBe(false);
      expect(result.reason).toBeTruthy();
    }
  });
});
