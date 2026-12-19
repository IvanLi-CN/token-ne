// @vitest-environment jsdom
import { expect, it } from "vitest";
import { createDemoState } from "./state";
import { installMockTransport } from "./transport";

it("applies the shared request filters to the demo request list", async () => {
  const state = createDemoState("requests");
  const restore = installMockTransport(state);
  try {
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 86_400_000).toISOString();
    const query = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    const sample = state.requests.find(
      (row) =>
        row.outcome === "success" &&
        row.http_status === 200 &&
        row.downstream_key_id != null &&
        row.resolved_model != null &&
        row.upstream_id != null,
    );
    expect(sample).toBeTruthy();
    if (!sample) return;
    const params = new URLSearchParams(query);
    params.set("limit", "100");
    params.append("model", sample.requested_model ?? "");
    params.set("resolved_model", sample.resolved_model ?? "");
    params.append("upstream", sample.upstream_id ?? "");
    params.append("downstream_key", sample.downstream_key_id ?? "");
    params.append("status", "200");
    params.append("outcome", "success");
    params.set("source", "gateway");
    const filtered = await (await fetch(`/api/requests?${params}`)).json();
    expect(filtered.data.length).toBeGreaterThan(0);
    for (const row of filtered.data) {
      expect(row.requested_model).toBe(sample.requested_model);
      expect(row.resolved_model).toBe(sample.resolved_model);
      expect(row.upstream_id).toBe(sample.upstream_id);
      expect(row.downstream_key_id).toBe(sample.downstream_key_id);
      expect(row.http_status).toBe(200);
      expect(row.outcome).toBe("success");
      expect(row.source).toBe("gateway");
    }
    const failures = await (
      await fetch(`/api/requests?${query}&outcome=upstream_error&limit=100`)
    ).json();
    expect(failures.data.length).toBeGreaterThan(0);
    expect(
      failures.data.every((row: { outcome: string }) => row.outcome === "upstream_error"),
    ).toBe(true);
    const blankParams = new URLSearchParams(query);
    blankParams.set("limit", "100");
    blankParams.set("resolved_model", "");
    blankParams.set("source", "");
    blankParams.append("downstream_key", "");
    blankParams.append("outcome", "");
    blankParams.append("status", "");
    blankParams.append("model", "");
    blankParams.append("upstream", "");
    const blank = await (await fetch(`/api/requests?${blankParams}`)).json();
    const baseline = await (
      await fetch(
        `/api/requests?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(query)), limit: "100" })}`,
      )
    ).json();
    expect(blank.data.length).toBe(baseline.data.length);
    expect(blank.data.length).toBeGreaterThan(0);
  } finally {
    restore();
  }
});
