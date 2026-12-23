import { describe, expect, it } from "vitest";
import { demoAffinityPlan } from "./live-affinity";
import { upstreamEgressMember } from "./live-inflight";
import { demoLiveRecords } from "./live-records";
import { createDemoState } from "./state";

const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);

/**
 * The scoped-history merge dedupes by `request_id`, so two events sharing one
 * id silently collapse into a single row on the conversation page.
 */
describe("demo live record identity", () => {
  it("mints one request id per event instead of repeating a pooled id", () => {
    const state = createDemoState("live");
    const batch = demoLiveRecords(state, NOW, 240, 0);
    expect(new Set(batch.map((record) => record.request_id)).size).toBe(batch.length);
    expect(batch.every((record) => record.request_id.includes("live-request"))).toBe(true);

    // The live tail resumes past the stored batch at a different `startId`: its
    // ids are unique there too and never collide with a stored row.
    const tail = demoLiveRecords(state, NOW, 40, 240);
    expect(new Set([...batch, ...tail].map((record) => record.request_id)).size).toBe(280);
  });

  it("names the same event's upstream in a one-row tail and in the stored batch", () => {
    const state = createDemoState("live");
    // More than one upstream is what makes a batch-index pick observable.
    expect(state.upstreams.length).toBeGreaterThan(1);
    const batch = demoLiveRecords(state, NOW, 60, 0);
    for (const recordId of [0, 1, 7, 23, 41, 59]) {
      const [single] = demoLiveRecords(state, NOW, 1, recordId);
      const stored = batch[recordId];
      expect(single.event_id).toBe(stored.event_id);
      expect(single.request_id).toBe(stored.request_id);
      expect(single.upstream_id).toBe(stored.upstream_id);
      expect(single.upstream_name).toBe(stored.upstream_name);
      expect(single.prompt_cache_key).toBe(stored.prompt_cache_key);
    }
  });

  it("uses the pooled request occurred_at for a generated record", () => {
    const state = createDemoState("live");
    const request = state.requests[0];
    expect(request).toBeDefined();
    const [record] = demoLiveRecords(state, NOW, 1, 0);
    expect(record.occurred_at).toBe(request?.occurred_at);
  });

  it("keeps preset fixture records strictly before the snapshot time", () => {
    const [record] = demoLiveRecords(createDemoState("live"), NOW, 1, 0, "fast");
    expect(Date.parse(record.occurred_at)).toBeLessThan(NOW);
  });

  it("refreshes a live-tail timestamp after history cached the same id", () => {
    const state = createDemoState("live");
    const [history] = demoLiveRecords(state, NOW, 1, 60);
    const liveAt = NOW + 10 * 60_000;
    const [live] = demoLiveRecords(state, liveAt, 1, 60, "fast");
    expect(live.occurred_at).toBe(new Date(liveAt - 6_000).toISOString());
    expect(live.occurred_at).not.toBe(history.occurred_at);
  });
});

describe("demo live record egress pools", () => {
  it("never names a member on a direct row", () => {
    for (const preset of ["active", "egress-degraded"]) {
      const batch = demoLiveRecords(createDemoState("live"), NOW, 240, 0, preset);
      for (const record of batch) {
        if (record.egress_mode === "direct") expect(record.egress_proxy_id).toBeNull();
        if (record.egress_mode === "proxy") expect(record.egress_proxy_id).not.toBeNull();
      }
    }
  });

  it("skips the painted failing member by pool order, not by available order", () => {
    const state = createDemoState("live");
    const upstream = state.upstreams[0];
    const first = state.egressProxies.find((row) => row.id === upstream.egress_proxy_ids[0]);
    const second = state.egressProxies.find((row) => row.id === upstream.egress_proxy_ids[1]);
    if (!first || !second) throw new Error("fixture pool members missing");
    first.enabled = false;
    first.effective_enabled = false;
    second.enabled = true;
    second.effective_enabled = true;
    second.runtime_state = "ready";
    const picked = upstreamEgressMember(state, upstream, "egress-degraded");
    expect(picked?.id).toBe(second.id);
  });
});

/**
 * A record's affinity fields answer two questions the card reads: which bucket
 * the first attempt used, and which target a takeover left behind. They must
 * never be the upstream that happened to answer last.
 */
describe("demo live record affinity", () => {
  const state = createDemoState("live");
  const batch = demoLiveRecords(state, NOW, 60, 0);

  it("carries no affinity facts on a record without an affinity key", () => {
    const keyless = batch.filter((record) => record.prompt_cache_key === null);
    expect(keyless.length).toBeGreaterThan(0);
    for (const record of keyless) {
      expect(record.affinity_source).toBeNull();
      expect(record.affinity_epoch).toBeNull();
      expect(record.affinity_generation).toBeNull();
      expect(record.affinity_upstream_id).toBeNull();
      expect(record.affinity_previous_upstream_id).toBeNull();
    }
  });

  it("binds a temporary failover to the bucket it deviated from", () => {
    const bound = batch.filter(
      (record) =>
        record.affinity_source === "temporary_failover" && record.affinity_upstream_id !== null,
    );
    expect(bound.length).toBeGreaterThan(0);
    for (const record of bound) {
      const plan = demoAffinityPlan(state, record.prompt_cache_key ?? "");
      expect(record.affinity_upstream_id).toBe(plan.target?.id);
      // The attempt itself left that bucket, which is what renders as a switch.
      expect(record.upstream_id).not.toBe(plan.target?.id);
      expect(record.affinity_previous_upstream_id).toBeNull();
    }
  });

  it("records the old target only on a fault takeover", () => {
    const takeovers = batch.filter((record) => record.affinity_source === "fault_failover");
    expect(takeovers.length).toBeGreaterThan(0);
    const seeded = takeovers.filter((record) => record.affinity_previous_upstream_id !== null);
    expect(seeded.length).toBeGreaterThan(0);
    for (const record of seeded) {
      const plan = demoAffinityPlan(state, record.prompt_cache_key ?? "");
      // A takeover starts from a bucket that is gone, so it claims none.
      expect(record.affinity_upstream_id).toBeNull();
      expect(record.affinity_previous_upstream_id).toBe(plan.target?.id);
    }
    for (const record of batch) {
      if (record.affinity_source === "fault_failover") continue;
      expect(record.affinity_previous_upstream_id).toBeNull();
    }
  });
});
