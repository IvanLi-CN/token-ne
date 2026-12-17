import { describe, expect, it } from "vitest";
import type { LiveUpstreamEgressMember } from "./contract";
import { egressPoolLabel, egressPoolTone } from "./format";

const member = (
  id: string,
  overrides: Partial<LiveUpstreamEgressMember> = {},
): LiveUpstreamEgressMember => ({
  id,
  name: id,
  runtime_state: "ready",
  effective: true,
  ...overrides,
});

describe("live upstream egress pools", () => {
  it("treats effective swapping members as available", () => {
    const pool = [member("a", { runtime_state: "swapping" })];
    expect(egressPoolTone(pool)).toBe("success");
    expect(egressPoolLabel(pool)).toBe("切换中");
  });

  it("reports a partially degraded pool by eligibility, not runtime", () => {
    const pool = [member("a"), member("b", { runtime_state: "degraded", effective: false })];
    expect(egressPoolTone(pool)).toBe("warning");
    expect(egressPoolLabel(pool)).toBe("1/2 可用");
  });

  it("marks a pool with no eligible member as unavailable", () => {
    const pool = [member("a", { runtime_state: "ready", effective: false })];
    expect(egressPoolTone(pool)).toBe("error");
    expect(egressPoolLabel(pool)).toBe("不可用");
  });

  it("keeps an administrative disable neutral instead of reporting a fault", () => {
    const disabled = [member("a", { runtime_state: "disabled", effective: false })];
    expect(egressPoolTone(disabled)).toBe("neutral");
    expect(egressPoolLabel(disabled)).toBe("停用");
    const pending = [member("b", { runtime_state: "pending", effective: false })];
    expect(egressPoolTone(pending)).toBe("neutral");
    expect(egressPoolLabel(pending)).toBe("待生效");
  });

  it("keeps an unknown runtime state readable", () => {
    expect(egressPoolLabel([member("a", { runtime_state: null })])).toBe("未知");
    expect(egressPoolTone([])).toBe("neutral");
    expect(egressPoolLabel([])).toBe("0/0 可用");
  });

  it("keeps a multi-member administrative disable neutral", () => {
    const disabled = [
      member("a", { runtime_state: "disabled", effective: false }),
      member("b", { runtime_state: "disabled", effective: false }),
    ];
    expect(egressPoolTone(disabled)).toBe("neutral");
    expect(egressPoolLabel(disabled)).toBe("已停用");
  });

  it("labels a multi-member pending pool as pending instead of disabled", () => {
    const pending = [
      member("a", { runtime_state: "pending", effective: false }),
      member("b", { runtime_state: "pending", effective: false }),
    ];
    expect(egressPoolTone(pending)).toBe("neutral");
    expect(egressPoolLabel(pending)).toBe("待生效");
    const mixed = [
      member("a", { runtime_state: "disabled", effective: false }),
      member("b", { runtime_state: "pending", effective: false }),
    ];
    expect(egressPoolLabel(mixed)).toBe("待生效");
  });
});
