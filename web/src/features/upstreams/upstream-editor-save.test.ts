import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchLatestCapabilities } from "./upstream-editor-save";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchLatestCapabilities", () => {
  it("reports a binding added inside an existing group", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: "upstream-1",
              name: "Primary",
              capabilities_revision: 2,
              models: [
                { upstream_model_id: "shared", model_id: "alpha", tier: "standard" },
                { upstream_model_id: "shared", model_id: "beta", tier: "standard" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const latest = await fetchLatestCapabilities("upstream-1", [
      { upstream_model_id: "shared", model_id: "alpha", tier: "standard" },
    ]);
    expect(latest.note).toContain("新增 shared / beta");
    expect(latest.note).toContain("移除 无");
  });
});
