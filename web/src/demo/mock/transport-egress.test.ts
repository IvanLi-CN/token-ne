// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createDemoState } from "./state";
import { installMockTransport } from "./transport";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("demo upstream egress", () => {
  it("rejects disabling relaxed egress with the real upstream conflict", async () => {
    const state = createDemoState("settings");
    const restore = installMockTransport(state);
    const upstream = state.upstreams[0];
    const original = upstream.base_url;
    upstream.base_url = "https://10.0.0.5";
    state.upstreamEgress = {
      allow_insecure_upstreams: true,
      effective_source: { allow_insecure_upstreams: "database" },
    };
    const response = await fetch("/api/settings/upstream-egress", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allow_insecure_upstreams: false }),
    });
    const payload = await response.json();
    upstream.base_url = original;
    restore();
    expect(response.status).toBe(409);
    expect(payload.error.code).toBe("insecure_upstreams_present");
    expect(payload.error.details).toEqual([
      {
        path: `upstreams.${upstream.id}.base_url`,
        reason: `${upstream.name}: uses a non-public address`,
      },
    ]);
  });
});
