import { describe, expect, it } from "vitest";
import { presetsFor } from "../scenes";
import { createDemoState } from "./state";

const share = { persona: "operator", network: "instant", data: "full" } as const;

describe("proxy scene presets", () => {
  it("exposes review states for every proxy inventory shape", () => {
    expect(presetsFor("proxy").map((preset) => preset.id)).toEqual([
      "default",
      "empty",
      "subscriptions-only",
      "failures",
      "manual-only",
      "all-disabled",
    ]);
  });

  it("seeds empty, partial and failure inventories", () => {
    const full = createDemoState("proxy", "default", share);
    expect([full.proxySubscriptions.length, full.egressProxies.length]).toEqual([2, 6]);

    const empty = createDemoState("proxy", "empty", share);
    expect([empty.proxySubscriptions.length, empty.egressProxies.length]).toEqual([0, 0]);
    expect(empty.proxyRuns).toEqual({});

    const only = createDemoState("proxy", "subscriptions-only", share);
    expect(only.proxySubscriptions).toHaveLength(2);
    expect(only.proxySubscriptions.every((row) => row.node_count === 0)).toBe(true);
    expect(only.egressProxies).toHaveLength(0);

    const failures = createDemoState("proxy", "failures", share);
    expect(failures.proxySubscriptions.every((row) => row.last_error)).toBe(true);
    expect(failures.egressProxies.map((row) => row.runtime_state)).toEqual([
      "degraded",
      "disabled",
    ]);
    expect(failures.egressProxies[1].source_state).toBe("missing");
  });

  it("keeps manual-only and all-disabled states distinct", () => {
    const manual = createDemoState("proxy", "manual-only", share);
    expect(manual.proxySubscriptions).toHaveLength(0);
    expect(manual.egressProxies).toHaveLength(3);
    expect(manual.egressProxies.every((row) => row.source === "manual")).toBe(true);

    const disabled = createDemoState("proxy", "all-disabled", share);
    expect(
      disabled.proxySubscriptions.every((row) => !row.enabled && row.next_run_at === null),
    ).toBe(true);
    expect(disabled.egressProxies.every((row) => !row.enabled && !row.effective_enabled)).toBe(
      true,
    );
  });
});
