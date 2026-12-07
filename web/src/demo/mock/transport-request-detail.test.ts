// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { demoLiveRecords } from "./live-records";
import { createDemoState } from "./state";
import { installMockTransport } from "./transport";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("demo request detail route", () => {
  it("resolves a live record's own id, which is not in the request pool", async () => {
    const state = createDemoState("live");
    const restore = installMockTransport(state);
    const [record] = demoLiveRecords(state, Date.now(), 1, 7);
    expect(state.requests.some((row) => row.request_id === record.request_id)).toBe(false);

    const live = await (await fetch(`/api/requests/${record.request_id}`)).json();
    // Ids that only look like a live id stay 404 rather than resolving to some
    // other record, and a pooled request id keeps resolving as it did.
    const notAnIndex = await fetch("/api/requests/demo-scene-live-request-not-a-number");
    const pooledShape = await fetch("/api/requests/demo-scene-request-9999");
    const pooled = await (await fetch(`/api/requests/${state.requests[0].request_id}`)).json();
    restore();

    // The detail is the deterministic record itself, so the drawer shows the
    // same identity and fields as the live row it was opened from.
    expect(live.request_id).toBe(record.request_id);
    expect(live.event_id).toBe(record.event_id);
    expect(live.upstream_id).toBe(record.upstream_id);
    expect(live.occurred_at).toBe(record.occurred_at);
    expect(notAnIndex.status).toBe(404);
    expect(pooledShape.status).toBe(404);
    expect(pooled.request_id).toBe(state.requests[0].request_id);
  });
});
