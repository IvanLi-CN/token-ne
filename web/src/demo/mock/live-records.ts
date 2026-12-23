import type { LiveRecord } from "../../features/live/contract";
import { fixtureId, iso, transportFacts, transportOf } from "./fixture-kit";
import { type DemoAffinityPlan, demoAffinityPlan } from "./live-affinity";
import { upstreamEgressMember } from "./live-inflight";
import type { DemoState } from "./state-types";

/** Every affinity source the card renders, including the two failover states. */
const AFFINITY_SOURCES: Array<LiveRecord["affinity_source"]> = [
  null,
  "exact",
  "manual",
  "fresh",
  "temporary_failover",
  "fault_failover",
];

/**
 * Two records are seeded to carry the card's affinity switches. Both ids are
 * 1 mod 12, which puts their conversation on the plan's automatic `exact`
 * bucket for the model they carry, while the call itself landed on the other
 * upstream — exactly the deviation REQ-LIVE-010 renders as `old → new` and
 * `绑定失效 → new`. Every other record keeps the plain source cycle.
 */
const FAILOVER_SEED: Record<number, LiveRecord["affinity_source"]> = {
  1: "temporary_failover",
  13: "fault_failover",
};

const outcomes = [
  "success",
  "success",
  "success",
  "success",
  "upstream_error",
  "success",
  "client_disconnected",
  "success",
  "local_error",
  "aborted",
] as const;

/**
 * Deterministic demo records. The scoped-history mock reads the same rows, so
 * a conversation's stored history and its live tail carry identical ids.
 */
/** The demo adds a TTFB the live wire never sends (REQ-RTC-011). */
export type DemoRecord = LiveRecord & { upstream_ttfb_ms?: number | null };

export function demoLiveRecords(
  state: DemoState,
  now: number,
  count: number,
  startId = 0,
  preset?: string,
): DemoRecord[] {
  const models = state.models.length
    ? state.models.map((model) => model.model_id)
    : ["demo-scene-model-1"];
  const upstreams = state.upstreams;
  const keys = state.keys;
  const instance = state.cores.instances[0];
  // A record's affinity facts are read from its conversation's plan, so the
  // plan is computed once per prompt key instead of once per record.
  const plans = new Map<string, DemoAffinityPlan>();
  if (!state.liveRecordTimes) state.liveRecordTimes = new Map();
  const recordTimes = state.liveRecordTimes;
  const planFor = (prompt: string): DemoAffinityPlan => {
    const cached = plans.get(prompt);
    if (cached) return cached;
    const plan = demoAffinityPlan(state, prompt);
    plans.set(prompt, plan);
    return plan;
  };
  return Array.from({ length: count }, (_, index) => {
    const recordId = startId + index;
    const request = state.requests.length
      ? state.requests[recordId % state.requests.length]
      : undefined;
    // Live-tail batches always carry fresh timestamps: a no-preset history
    // read may have cached pooled request times for the same id minutes or
    // hours ago, and reusing those would drop the live record out of the
    // five-minute working set.
    const presetTime = preset && preset !== "empty" ? iso(now - (index + 1) * 6_000) : null;
    const occurredAt =
      presetTime ??
      recordTimes.get(recordId) ??
      request?.occurred_at ??
      iso(now - (index + 1) * 6_000);
    recordTimes.set(recordId, occurredAt);
    const outcome = outcomes[index % outcomes.length];
    const model = models[index % models.length];
    // Key every per-event choice off the global `recordId`, never the batch
    // index: the live tail generates one record at a time (index 0), so an
    // index-keyed pick would land every tail event on the first upstream and
    // name a different upstream than the same event's stored history row.
    const upstream = upstreams[recordId % Math.max(1, upstreams.length)];
    const key = keys[recordId % Math.max(1, keys.length)];
    const succeeded = request ? request.outcome === "success" : outcome === "success";
    const tokens = request
      ? (request.total_tokens ?? null)
      : succeeded
        ? 320 + ((index * 97) % 2_100)
        : null;
    const cost = request ? (request.cost_usd ?? null) : tokens === null ? null : tokens * 0.0000021;
    // REQ-AFF-014: only a request that carries an affinity key carries affinity
    // facts; a record without one leaves every affinity field null.
    const prompt = recordId % 4 === 0 ? null : `demo-scene-cache-${recordId % 80}`;
    const plan = prompt === null ? null : planFor(prompt);
    const binding = plan?.bindings.find(
      (candidate) => candidate.model === (request?.resolved_model ?? model),
    );
    const cycled = AFFINITY_SOURCES[recordId % AFFINITY_SOURCES.length];
    // A source that names a binding must have one: usage ingest rejects
    // exact/manual/temporary_failover with `attempt_count > 0` and no target,
    // and the card's own plan reports such a conversation as fresh.
    const affinitySource =
      plan === null ? null : binding ? (FAILOVER_SEED[recordId] ?? cycled) : "fresh";
    // `affinity_upstream_id` is the first attempt's binding target, read from
    // the conversation's own plan — never the terminal upstream. A takeover
    // starts without one (REQ-AFF-014).
    const bindingTarget = binding ? (plan?.target?.id ?? null) : null;
    const affinityUpstreamID =
      affinitySource === "exact" ||
      affinitySource === "manual" ||
      affinitySource === "temporary_failover"
        ? bindingTarget
        : null;
    // One pick per record: a `direct` row must never carry a member id, and a
    // `proxy` row must name the member that actually serves traffic.
    const egressMember = upstreamEgressMember(state, upstream, preset);
    const direct = request?.egress_mode
      ? request.egress_mode === "direct"
      : egressMember === undefined;
    const egressProxyId = direct ? null : (request?.egress_proxy_id ?? egressMember?.id ?? null);
    return {
      event_id: fixtureId("live-event", recordId),
      // Identity is minted per event, not borrowed from the request pool: a
      // pooled id repeats every `state.requests.length` rows, so unrelated
      // events shared one id and the scoped-history merge collapsed them. The
      // pool still supplies the pooled row's field values, never its identity.
      request_id: fixtureId("live-request", recordId),
      occurred_at: occurredAt,
      endpoint: request?.endpoint ?? "/v1/chat/completions",
      requested_model: request?.requested_model ?? model,
      resolved_model: request?.resolved_model ?? model,
      upstream_model: request?.upstream_model ?? model,
      // The record's own upstream, not the request fixture's: the affinity
      // snapshot targets every enabled upstream, so borrowing the request
      // row's two-upstream pool would leave the other upstreams with no calls
      // at all and every upstream detail page showing honest zeros.
      upstream_id: upstream?.id ?? null,
      upstream_name: upstream?.name ?? null,
      downstream_key_id: request?.downstream_key_id ?? key?.id ?? null,
      prompt_cache_key: prompt,
      source: request?.source ?? instance?.id ?? fixtureId("core", 0),
      egress_mode: direct ? "direct" : "proxy",
      egress_proxy_id: egressProxyId,
      affinity_source: affinitySource,
      affinity_epoch: affinitySource === null ? null : 3 + (recordId % 5),
      // The demo claims no observed bucket generation, so the field stays null
      // rather than inventing a token the server never captured.
      affinity_generation: null,
      affinity_upstream_id: affinityUpstreamID,
      affinity_previous_upstream_id: affinitySource === "fault_failover" ? bindingTarget : null,
      stream: request?.stream ?? index % 3 !== 0,
      http_status:
        request?.http_status ??
        (succeeded
          ? 200
          : outcome === "upstream_error"
            ? 502
            : outcome === "local_error"
              ? 500
              : 499),
      outcome: request?.outcome ?? outcome,
      attempt_count: request?.attempt_count ?? (outcome === "upstream_error" ? 2 + (index % 2) : 1),
      ttft_ms: request?.ttft_ms ?? (succeeded ? 110 + ((index * 37) % 680) : null),
      // A failed call still has wall-clock duration and a first upstream byte:
      // only TTFT stays absent, so the upstream detail metrics keep a real
      // sample instead of rendering 0 of 0 for every row.
      duration_ms: request?.duration_ms ?? 640 + ((index * 53) % 3_200),
      upstream_ttfb_ms: 85 + ((index * 11) % 240),
      total_tokens: request?.total_tokens ?? tokens,
      input_tokens: request
        ? succeeded
          ? 256
          : null
        : tokens === null
          ? null
          : Math.round(tokens * 0.6),
      cached_input_tokens: request
        ? succeeded
          ? 176
          : null
        : tokens === null
          ? null
          : Math.round(tokens * 0.3),
      cache_write_tokens: request ? null : tokens === null ? null : Math.round(tokens * 0.05),
      output_tokens: request
        ? succeeded
          ? 416
          : null
        : tokens === null
          ? null
          : Math.round(tokens * 0.4),
      reasoning_tokens: request
        ? null
        : index % 7 === 0 && tokens !== null
          ? Math.round(tokens * 0.1)
          : 0,
      audio_input_tokens: request ? null : 0,
      audio_output_tokens: request ? null : 0,
      cost_usd: request?.cost_usd ?? cost,
      error_class: request
        ? succeeded
          ? null
          : "upstream_http_error"
        : outcome === "success"
          ? null
          : outcome === "client_disconnected"
            ? "client_disconnected"
            : outcome === "aborted"
              ? "aborted"
              : outcome === "local_error"
                ? "local_validation_error"
                : "upstream_http_error",
      error_code: request
        ? succeeded
          ? null
          : "upstream_rate_limited"
        : outcome === "upstream_error"
          ? "upstream_rate_limited"
          : null,
      // The live topic sends the same RequestSummary: a record with a request
      // row copies its transport facts, otherwise the demo computes one.
      ...(request
        ? transportOf(request)
        : transportFacts(
            succeeded ? 2_048 : 512,
            succeeded ? 78_000 + ((index * 1_024) % 40_000) : 640,
            upstream?.request_compression_algorithm ?? null,
          )),
      status_rewritten_from: request
        ? request.http_status === 200
          ? 429
          : null
        : outcome === "upstream_error" && index % 2 === 0
          ? 429
          : null,
      request_bytes: request ? (succeeded ? 2_048 : 512) : 2_048,
      response_bytes: request
        ? succeeded
          ? 38_400
          : 640
        : succeeded
          ? 78_000 + ((index * 1_024) % 40_000)
          : 640,
    };
  });
}
