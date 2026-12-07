import {
  type EgressProfileRuntime,
  isLiveTopicName,
  type LiveActivePayload,
  type LiveConversation,
  type LiveEgressPayload,
  type LiveErrorPayload,
  type LiveModelMetric,
  type LiveModelsPayload,
  type LiveRecord,
  type LiveRecordsPayload,
  type LiveRoutingPayload,
  type LiveSummaryPayload,
  type LiveSystemPayload,
  type LiveTimeseriesPayload,
  type LiveTopicName,
  type LiveTopicSpec,
  type LiveUpstreamCard,
  type RoutingDecision,
  type RoutingLane,
} from "../../features/live/contract";
import type {
  LiveStreamHandle,
  LiveStreamOptions,
  OpenLiveStream,
} from "../../features/live/transport";
import type { DemoRuntime } from "../runtime";
import { transportFacts, transportOf } from "./fixture-kit";
import { demoConversationAffinity, withAffinityCounts } from "./live-affinity";
import { demoLiveRecords } from "./live-records";
import { upstreamDetailPage } from "./live-upstream-detail";
import { type DemoState, fixtureId } from "./state";
import { rememberedAffinity } from "./transport-affinity";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DEMO_UNAVAILABLE_TOPICS = ["live.errors", "live.egress"] as const;

interface LiveFixture {
  records: LiveRecord[];
  /** Business zone the day windows are floored in; follows the saved setting. */
  timezone: string;
  active: LiveActivePayload;
  conversations: LiveConversation[];
  models: LiveModelMetric[];
  errors: Record<"service" | "client" | "abort" | "all", LiveErrorPayload>;
  routing: RoutingDecision[];
  egress: EgressProfileRuntime[];
  system: LiveSystemPayload;
  upstreams: LiveUpstreamCard[];
  /** Hub tick the affinity summaries and upstream counters were built for. */
  capturedAt: string;
  timeseries: Array<{
    bucket: string;
    requests: number;
    total_tokens: number;
    cost_usd: number;
    upload_bytes: number;
    download_bytes: number;
  }>;
}

function iso(at: number) {
  return new Date(at).toISOString();
}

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

function makeRecords(state: DemoState, now: number, count: number, startId = 0): LiveRecord[] {
  const models = state.models.length
    ? state.models.map((model) => model.model_id)
    : ["demo-scene-model-1"];
  const upstreams = state.upstreams;
  const keys = state.keys;
  const instance = state.cores.instances[0];
  return Array.from({ length: count }, (_, index) => {
    const recordId = startId + index;
    const outcome = outcomes[index % outcomes.length];
    const model = models[index % models.length];
    const upstream = upstreams[index % Math.max(1, upstreams.length)];
    const key = keys[recordId % Math.max(1, keys.length)];
    const request = state.requests.length
      ? state.requests[recordId % state.requests.length]
      : undefined;
    const succeeded = request ? request.outcome === "success" : outcome === "success";
    const tokens = request
      ? (request.total_tokens ?? null)
      : succeeded
        ? 320 + ((index * 97) % 2_100)
        : null;
    const cost = request ? (request.cost_usd ?? null) : tokens === null ? null : tokens * 0.0000021;
    const affinitySource = AFFINITY_SOURCES[recordId % AFFINITY_SOURCES.length];
    const affinityBound = affinitySource === "exact" || affinitySource === "manual";
    const affinityGeneration = affinityBound ? 1 + (recordId % 3) : null;
    return {
      event_id: fixtureId("live-event", recordId),
      request_id: request?.request_id ?? fixtureId("live-request", recordId),
      occurred_at: request?.occurred_at ?? iso(now - index * 6_000),
      endpoint: request?.endpoint ?? "/v1/chat/completions",
      requested_model: request?.requested_model ?? model,
      resolved_model: request?.resolved_model ?? model,
      upstream_model: request?.upstream_model ?? model,
      upstream_id: request?.upstream_id ?? upstream?.id ?? null,
      upstream_name: request?.upstream_name ?? upstream?.name ?? null,
      upstream_archived: request?.upstream_archived ?? false,
      downstream_key_id: request?.downstream_key_id ?? key?.id ?? null,
      downstream_key_name: request?.downstream_key_name ?? key?.name ?? null,
      prompt_cache_key: recordId % 4 === 0 ? null : `demo-scene-cache-${recordId % 80}`,
      source: request?.source ?? instance?.id ?? fixtureId("core", 0),
      egress_mode: request?.egress_mode ?? (upstream?.egress_proxy_id ? "proxy" : "direct"),
      egress_proxy_id: request?.egress_proxy_id ?? upstream?.egress_proxy_id ?? null,
      affinity_source: affinitySource,
      affinity_epoch: affinitySource === null ? null : 3 + (recordId % 5),
      affinity_generation: affinityGeneration,
      affinity_upstream_id:
        affinityBound ||
        affinitySource === "temporary_failover" ||
        affinitySource === "fault_failover"
          ? (upstream?.id ?? null)
          : null,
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
      duration_ms: request?.duration_ms ?? (succeeded ? 640 + ((index * 53) % 3_200) : null),
      total_tokens: request?.total_tokens ?? tokens,
      input_tokens: request
        ? (request.input_tokens ?? null)
        : tokens === null
          ? null
          : Math.round(tokens * 0.6),
      cached_input_tokens: request
        ? (request.cached_input_tokens ?? null)
        : tokens === null
          ? null
          : Math.round(tokens * 0.3),
      cache_write_tokens: request
        ? (request.cache_write_tokens ?? null)
        : tokens === null
          ? null
          : Math.round(tokens * 0.05),
      output_tokens: request
        ? (request.output_tokens ?? null)
        : tokens === null
          ? null
          : Math.round(tokens * 0.4),
      reasoning_tokens: request
        ? (request.reasoning_tokens ?? null)
        : tokens === null
          ? null
          : index % 7 === 0
            ? Math.round(tokens * 0.1)
            : 0,
      cost_usd: request?.cost_usd ?? cost,
      error_class: request
        ? (request.error_class ?? null)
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
        ? (request.error_code ?? null)
        : outcome === "upstream_error"
          ? "upstream_rate_limited"
          : null,
      // 实时话题发的是同一个 RequestSummary：有请求行的记录直接抄过来，
      // 没有的按上游启用的请求压缩自己算一份。
      ...(request
        ? transportOf(request)
        : transportFacts(
            succeeded ? 2_048 : 512,
            succeeded ? 78_000 + ((index * 1_024) % 40_000) : 640,
            upstream?.request_compression_algorithm ?? null,
          )),
    };
  });
}

function makeActive(records: LiveRecord[], now: number, empty: boolean): LiveActivePayload {
  if (empty) return { captured_at: iso(now), overflow: 0, instances: [], records: [] };
  const instances = ["demo-scene-core-1", "demo-scene-core-2"];
  return {
    captured_at: iso(now),
    overflow: 2,
    instances: [],
    records: records.slice(0, 6).map((record, index) => ({
      request_id: fixtureId("live-active", index),
      instance_id: instances[index % instances.length],
      downstream_key_id: record.downstream_key_id,
      prompt_cache_key: record.prompt_cache_key,
      requested_model: record.requested_model,
      resolved_model: record.resolved_model,
      upstream_id: record.upstream_id,
      upstream_model: record.upstream_model,
      phase: (["queued", "requesting", "responding"] as const)[index % 3],
      started_at: iso(now - (index * 37_000 + 12_000)),
      ttft_ms: index % 3 === 2 ? 180 + index * 40 : null,
      attempt_count: index === 4 ? 2 : 1,
      request_bytes: 2_048,
      response_bytes: index % 3 === 2 ? 24_000 : 0,
      egress_mode: record.egress_mode,
      egress_proxy_id: record.egress_proxy_id,
      error_class: index === 4 ? "upstream_http_error" : null,
    })),
  };
}

function makeConversations(
  records: LiveRecord[],
  now: number,
  state: DemoState,
): LiveConversation[] {
  const groups = new Map<string, LiveRecord[]>();
  for (const record of records) {
    // The conversation view only presents real prompt-key conversations;
    // single requests remain visible through active/records.
    if (!record.prompt_cache_key) continue;
    const key = `${record.downstream_key_id ?? "none"}|${record.prompt_cache_key}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.entries()].map(([key, rows]) => {
    const first = rows[0];
    const success = rows.filter((row) => row.outcome === "success");
    const total = rows.reduce((sum, row) => sum + (row.total_tokens ?? 0), 0);
    const sparkline = Array.from({ length: 12 }, (_, index) => {
      const bucket = now - (11 - index) * 30_000;
      return {
        bucket: iso(bucket),
        requests: rows.filter((row) => Math.abs(Date.parse(row.occurred_at) - bucket) < 30_000)
          .length,
      };
    });
    return {
      key,
      downstream_key_id: first.downstream_key_id ?? null,
      prompt_cache_key: first.prompt_cache_key ?? null,
      models: [...new Set(rows.map((row) => row.resolved_model ?? row.requested_model ?? "—"))],
      // A demo bind / clear / reset lives in the transport's affinity memory;
      // the frame reads it through the same key, or the card would show the plan
      // the just-written epoch already replaced.
      affinity: demoConversationAffinity(
        rows,
        state,
        rememberedAffinity(state, first.downstream_key_id, first.prompt_cache_key),
      ),
      requests: rows.length,
      success_requests: success.length,
      failure_requests: rows.length - success.length,
      total_tokens: total,
      input_tokens: Math.round(total * 0.6),
      cached_input_tokens: Math.round(total * 0.3),
      cache_write_tokens: Math.round(total * 0.05),
      output_tokens: Math.round(total * 0.4),
      reasoning_tokens: 0,
      cost_usd: total * 0.0000021,
      first_at: rows[rows.length - 1].occurred_at,
      last_at: first.occurred_at,
      recent: rows.slice(0, 4),
      sparkline,
    };
  });
}

function makeModels(records: LiveRecord[], now: number): LiveModelMetric[] {
  const groups = new Map<string, LiveRecord[]>();
  for (const record of records) {
    if (record.outcome !== "success" || record.total_tokens == null) continue;
    const model = record.resolved_model ?? "—";
    groups.set(model, [...(groups.get(model) ?? []), record]);
  }
  return [...groups.entries()].map(([model, rows]) => {
    const lastMinute = rows.filter((row) => now - Date.parse(row.occurred_at) < MINUTE);
    const responses = rows
      .map((row) => row.duration_ms)
      .filter((value): value is number => value != null);
    const ttfts = rows.map((row) => row.ttft_ms).filter((value): value is number => value != null);
    return {
      model,
      requests: rows.length,
      tpm: lastMinute.reduce((sum, row) => sum + (row.total_tokens ?? 0), 0),
      streaming_requests: rows.filter((row) => row.stream).length,
      avg_response_ms: responses.length
        ? Math.round(responses.reduce((a, b) => a + b, 0) / responses.length)
        : null,
      avg_ttft_ms: ttfts.length
        ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length)
        : null,
      wall_clock_ms: 6 * MINUTE,
      cumulative_ms: responses.reduce((sum, value) => sum + value, 0),
      parallelism: Math.max(1, Math.round(rows.length / 12)),
    };
  });
}

/**
 * `status_rewritten_from` 是尝试事件上的事实：上游返回的原始状态被网关改写了
 * (usage/event.go)，请求行与实时行都不携带它 (REQ-RTC-011)，demo 因此按行自身
 * 能观察到的东西复现同一分布：成功的行来自一次被改写成 200 的上游 429，
 * 失败的行里重试过的那些是改写成终态的 429。
 */
function rewrittenFrom(record: LiveRecord): number | null {
  if (record.outcome === "success") return record.http_status === 200 ? 429 : null;
  // 失败行的上游原始状态不在列表载荷上（REQ-RTC-011）：不替它编一个 429。
  return null;
}

type ErrorScopeKey = "service" | "client" | "abort" | "all";

function inScope(record: LiveRecord, scope: ErrorScopeKey): boolean {
  if (record.outcome === "success") return false;
  if (scope === "all") return true;
  if (scope === "client") return record.outcome === "client_disconnected";
  if (scope === "abort") return record.outcome === "aborted";
  return record.outcome === "upstream_error" || record.outcome === "local_error";
}

function makeErrors(records: LiveRecord[], serviceCount: number): LiveFixture["errors"] {
  const totals = {
    service: serviceCount,
    client: records.filter((record) => inScope(record, "client")).length,
    abort: records.filter((record) => inScope(record, "abort")).length,
    all: records.filter((record) => record.outcome !== "success").length,
  };
  const build = (scope: ErrorScopeKey) => {
    const rows = records.filter((record) => inScope(record, scope));
    const byReason = new Map<string, number>();
    for (const row of rows) {
      const reason = row.error_code ?? row.error_class ?? "unknown";
      byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
    }
    return {
      scope,
      total_failures: rows.length,
      actionable_failure_rate: totals.all === 0 ? null : Math.min(1, serviceCount / totals.all),
      attempt_count: rows.reduce((sum, row) => sum + row.attempt_count, 0),
      // 重试后的失败是网关改写客户端状态码的那批;失败行的原始状态不在列表载荷里。
      rewritten_count: rows.filter((row) => row.attempt_count > 1).length,
      top: [...byReason.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((left, right) => right.count - left.count)
        .slice(0, 8),
    };
  };
  return {
    service: build("service"),
    client: build("client"),
    abort: build("abort"),
    all: build("all"),
  };
}

function makeRouting(records: LiveRecord[], state: DemoState, preset: string): RoutingDecision[] {
  const upstreams = state.upstreams;
  return records.slice(0, 60).map((record, index) => {
    const upstream = upstreams[index % Math.max(1, upstreams.length)];
    return {
      at: record.occurred_at,
      request_id: record.request_id,
      model: record.resolved_model,
      upstream_id: upstream?.id ?? null,
      upstream_name: upstream?.name ?? null,
      upstream_model: record.upstream_model,
      attempt: index === 3 ? 2 : 1,
      retry_reason: index === 3 ? "status_rewritten_429" : null,
      status_rewritten_from: rewrittenFrom(record),
      egress_mode: record.egress_mode,
      result: record.outcome,
      candidates: upstreams.slice(0, 3).map((candidate, candidateIndex) => ({
        upstream_id: candidate.id,
        upstream_name: candidate.name,
        upstream_model: candidate.models[0]?.upstream_model_id ?? null,
        state:
          preset === "egress-degraded" && candidateIndex === 0
            ? "proxy_unavailable"
            : candidate.enabled
              ? "available"
              : "disabled",
        selected: candidateIndex === 0,
        attempt: 1,
        reason:
          preset === "egress-degraded" && candidateIndex === 0 ? "egress proxy degraded" : null,
      })),
    };
  });
}

function makeLanes(decisions: RoutingDecision[]): RoutingLane[] {
  const lanes = new Map<string, RoutingLane>();
  for (const decision of decisions) {
    if (!decision.model || !decision.upstream_id) continue;
    const key = `${decision.model}|${decision.upstream_id}`;
    const lane = lanes.get(key) ?? {
      model: decision.model,
      upstream_id: decision.upstream_id,
      upstream_name: decision.upstream_name ?? null,
      upstream_model: decision.upstream_model ?? null,
      decisions: 0,
      successes: 0,
      failures: 0,
      first_at: decision.at,
      last_at: decision.at,
    };
    lane.decisions += 1;
    if (decision.result === "success") lane.successes += 1;
    else lane.failures += 1;
    if (decision.at < lane.first_at) lane.first_at = decision.at;
    if (decision.at > lane.last_at) lane.last_at = decision.at;
    lanes.set(key, lane);
  }
  return [...lanes.values()].sort((left, right) =>
    left.model === right.model
      ? left.upstream_id.localeCompare(right.upstream_id)
      : left.model.localeCompare(right.model),
  );
}

function makeUpstreams(state: DemoState, now: number, preset: string): LiveUpstreamCard[] {
  return state.upstreams.map((upstream, index) => {
    const profile = state.egressProxies.find((row) => row.id === upstream.egress_proxy_id);
    const degraded = preset === "egress-degraded" && index === 0;
    return {
      id: upstream.id,
      name: upstream.name,
      enabled: upstream.enabled,
      egress_proxy_id: upstream.egress_proxy_id ?? null,
      runtime_state: degraded ? "degraded" : (profile?.runtime_state ?? null),
      bound_models: upstream.models.filter((model) => model.enabled).length,
      windows: {
        m5: { requests: 12 + index * 3, success: 11 + index * 3, failure: 1 },
        h1: { requests: 140 + index * 21, success: 132 + index * 21, failure: 8 },
      },
      last_error: degraded
        ? "outbound proxy is unavailable"
        : index % 3 === 0
          ? "upstream_http_error"
          : null,
      last_test: {
        ok: !degraded,
        at: iso(now - (degraded ? 4 : 12) * MINUTE),
        error_class: degraded ? "connect_error" : null,
      },
    };
  });
}

function makeEgress(state: DemoState, now: number, preset: string): EgressProfileRuntime[] {
  return state.egressProxies.map((proxy, index) => {
    const degraded = preset === "egress-degraded" && index === 0;
    const proxyCount = proxy.effective_enabled ? 40 + index * 17 : 0;
    return {
      id: proxy.id,
      name: proxy.name,
      runtime_state: degraded ? "degraded" : proxy.runtime_state,
      effective_enabled: degraded ? false : proxy.effective_enabled,
      bound_upstreams: state.upstreams.filter((upstream) => upstream.egress_proxy_id === proxy.id)
        .length,
      last_test: degraded
        ? { ok: false, at: iso(now - 4 * MINUTE), error_class: "connect_error" }
        : proxy.runtime_state === "ready"
          ? { ok: true, at: iso(now - 12 * MINUTE), error_class: null }
          : { ok: false, at: iso(now - 30 * MINUTE), error_class: "connect_error" },
      affected_upstreams: degraded
        ? state.upstreams
            .filter((upstream) => upstream.egress_proxy_id === proxy.id)
            .map((upstream) => ({ id: upstream.id, name: upstream.name }))
        : [],
      last_error: degraded ? "上游连接在握手阶段失败；不会回退直连。" : proxy.last_error,
      windows: {
        m5: { direct: 12, proxy: proxyCount },
        h1: { direct: 140, proxy: proxyCount * 9 },
        h24: { direct: 2_640, proxy: proxyCount * 120 },
        d7: { direct: 18_480, proxy: proxyCount * 840 },
      },
      trend: Array.from({ length: 28 }, (_, bucketIndex) => ({
        bucket: iso(now - (27 - bucketIndex) * 6 * HOUR),
        direct: 8 + ((bucketIndex * 13) % 20),
        proxy: proxy.effective_enabled ? proxyCount * (1 + (bucketIndex % 4)) : 0,
      })),
    };
  });
}

function makeSystem(state: DemoState, now: number, preset: string): LiveSystemPayload {
  const instances = state.cores.instances.map((instance, index) => {
    const unreachable = preset === "core-unreachable" && index === 0;
    return {
      instance_id: instance.id,
      state: unreachable ? "unreachable" : instance.state,
      weight: instance.weight,
      inflight: unreachable ? undefined : instance.inflight,
      config_revision: instance.config_revision_applied ?? 12,
      heartbeat_age_ms: unreachable ? 9 * MINUTE : 1_500 + index * 400,
      live_supported: !unreachable,
    };
  });
  if (instances.length === 0)
    instances.push({
      instance_id: fixtureId("core", 0),
      state: preset === "core-unreachable" ? "unreachable" : "running",
      weight: 100,
      inflight: 3,
      config_revision: 12,
      heartbeat_age_ms: preset === "core-unreachable" ? 9 * MINUTE : 1_800,
      live_supported: preset !== "core-unreachable",
    });
  const spool = state.spool[0];
  return {
    last_event_at: iso(now - 800),
    ingest_lag_ms: preset === "core-unreachable" ? null : 240,
    spool: spool
      ? {
          attached: spool.attached ?? true,
          unacked_events: spool.unacked_events,
          bytes: spool.bytes,
          oldest_unacked_at: spool.oldest_unacked_at,
        }
      : null,
    instances,
    connection: { status: "live", last_message_at: iso(now), skipped: 0 },
    active_overflow: preset === "core-unreachable" ? undefined : 2,
  };
}

function makeTimeseries(now: number, empty: boolean) {
  if (empty) return [];
  const start = Math.floor((now - 7 * DAY) / (5 * MINUTE)) * 5 * MINUTE;
  const end = Math.floor(now / (5 * MINUTE)) * 5 * MINUTE;
  const points: LiveFixture["timeseries"] = [];
  for (let at = start; at <= end; at += 5 * MINUTE) {
    const hour = new Date(at).getHours();
    const wave = Math.max(2, Math.round(18 + 26 * Math.sin(((hour - 4) / 24) * Math.PI * 2)));
    const requests = wave + ((at / (5 * MINUTE)) % 7);
    const tokens = requests * 420;
    points.push({
      bucket: iso(at),
      requests,
      total_tokens: tokens,
      cost_usd: tokens * 0.0000021,
      upload_bytes: requests * 2_048,
      download_bytes: requests * 81_920,
    });
  }
  return points;
}

/** Offset of `zone` at `at`, read from the engine's own tz database. */
function zoneOffsetMs(zone: string, at: number): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(new Date(at))
    .find((part) => part.type === "timeZoneName")?.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(name ?? "");
  if (!match) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3])) * 60_000;
}

/** Start of the local day containing `at`, pinned to its wall-clock date. */
function zoneDayStart(zone: string, at: number): number {
  // Flooring the timestamp with a guessed offset can land on a neighbouring
  // day when the offset changes near midnight, so pin the wall-clock date.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(at));
  const wall = new Map(parts.map((item) => [item.type, item.value]));
  const wallMidnight = Date.UTC(
    Number(wall.get("year")),
    Number(wall.get("month")) - 1,
    Number(wall.get("day")),
  );
  // One refinement, like Go's time.Date: look the offset up at the wall
  // midnight, then again at the instant that produces. A fixed-point loop
  // oscillates when the midnight is skipped or repeated.
  const guess = wallMidnight - zoneOffsetMs(zone, wallMidnight);
  return wallMidnight - zoneOffsetMs(zone, guess);
}

function makeSummary(
  range: string,
  now: number,
  empty: boolean,
  activeCount: number,
  keyedActiveCount: number,
  timezone: string,
): LiveSummaryPayload {
  const scale = range === "yesterday" ? 0.86 : range === "24h" ? 1.12 : 1;
  const requests = empty ? 0 : Math.round(1_840 * scale);
  // Floor the day in the operator's business zone. The offset at the boundary
  // can differ from the one at `now` on a DST day, so settle it on the floor.
  const day = zoneDayStart(timezone, now);
  const window =
    range === "yesterday"
      ? { from: iso(zoneDayStart(timezone, day - 1)), to: iso(day) }
      : range === "24h"
        ? { from: iso(now - DAY), to: iso(now) }
        : { from: iso(day), to: iso(now) };
  const success = empty ? 0 : Math.round(requests * 0.956);
  const failure = requests - success;
  const tokens = empty ? 0 : Math.round(requests * 1_240);
  return {
    range,
    timezone,
    window,
    totals: {
      requests,
      success_requests: success,
      failure_requests: failure,
      success_rate: requests === 0 ? null : success / requests,
      total_tokens: tokens,
      input_tokens: Math.round(tokens * 0.6),
      // 文本输入是含明细的总量减掉缓存读与缓存写 (ADR 0019)。
      text_input_tokens: Math.round(tokens * 0.25),
      cached_input_tokens: Math.round(tokens * 0.3),
      // 合成窗口里每一行都记了两个计数，成对口径与全量合计相等。
      cached_input_tokens_paired: Math.round(tokens * 0.3),
      input_tokens_paired: Math.round(tokens * 0.6),
      cache_write_tokens: Math.round(tokens * 0.05),
      output_tokens: Math.round(tokens * 0.4),
      text_output_tokens: Math.round(tokens * 0.35),
      reasoning_tokens: Math.round(tokens * 0.05),
      audio_input_tokens: 0,
      audio_output_tokens: 0,
      cost_usd: empty ? 0 : tokens * 0.0000021,
      cost_known_requests: empty ? 0 : success,
      cost_unknown_requests: empty ? 0 : Math.round(failure * 0.4),
      p50_ttft_ms: empty ? null : 220,
      p95_ttft_ms: empty ? null : 960,
      p50_latency_ms: empty ? null : 1_420,
      p95_latency_ms: empty ? null : 5_400,
      avg_ttft_ms: empty ? null : 380,
      avg_attempts: empty ? null : 1.08,
    },
    rates: { tpm: empty ? 0 : 8_420, spend_per_min: empty ? 0 : 0.42 },
    active: {
      inflight: activeCount,
      queued: empty ? 0 : 1,
      parallel_conversations: empty ? 0 : keyedActiveCount,
    },
    comparisons: {
      requests: empty ? null : 0.042,
      total_tokens: empty ? null : -0.013,
      cost_usd: empty ? null : 0.021,
      p95_ttft_ms: empty ? null : 0.086,
      p95_latency_ms: empty ? null : null,
      success_rate: empty ? null : 0.004,
      tpm: empty ? null : 0.031,
      spend_per_min: empty ? null : -0.02,
      success_requests: empty ? null : 0.04,
      failure_requests: empty ? null : -0.06,
      avg_ttft_ms: empty ? null : -0.012,
      p50_ttft_ms: empty ? null : 0.018,
      p50_latency_ms: empty ? null : -0.015,
      avg_attempts: empty ? null : 0.009,
      cached_input_tokens: empty ? null : 0.07,
      cache_write_tokens: empty ? null : -0.03,
      inflight: null,
      queued: null,
      parallel_conversations: null,
    },
  };
}

function buildFixture(state: DemoState, preset: string, now: number): LiveFixture {
  const empty = preset === "empty";
  const many = preset === "many-conversations";
  const records = empty ? [] : demoLiveRecords(state, now, many ? 180 : 60);
  const active = makeActive(records, now, empty || preset === "core-unreachable");
  const conversations = empty ? [] : makeConversations(records, now, state);
  const serviceFailures = records.filter(
    (record) => record.outcome === "upstream_error" || record.outcome === "local_error",
  ).length;
  return {
    timezone: state.generalSettings.timezone,
    records,
    active,
    conversations,
    capturedAt: iso(now),
    models: empty ? [] : makeModels(records, now),
    errors: makeErrors(records, serviceFailures),
    routing: empty ? [] : makeRouting(records, state, preset),
    egress: makeEgress(state, now, preset),
    system: makeSystem(state, now, preset),
    upstreams: withAffinityCounts(makeUpstreams(state, now, preset), conversations),
    timeseries: makeTimeseries(now, empty),
  };
}

function filterRecords(records: LiveRecord[], params: Record<string, unknown> | undefined) {
  const filters = (params?.filters ?? {}) as Record<string, string>;
  return records.filter(
    (record) =>
      (!filters.model || record.requested_model === filters.model) &&
      (!filters.resolved_model || record.resolved_model === filters.resolved_model) &&
      (!filters.upstream || record.upstream_id === filters.upstream) &&
      (!filters.status || record.outcome === filters.status) &&
      (!filters.downstream_key || record.downstream_key_id === filters.downstream_key) &&
      (!filters.source || record.source === filters.source),
  );
}

function payloadFor(topic: LiveTopicSpec, fixture: LiveFixture, now: number): unknown {
  const params = topic.params as Record<string, unknown> | undefined;
  switch (topic.name as LiveTopicName) {
    case "live.summary":
      return makeSummary(
        typeof params?.range === "string" ? params.range : "today",
        now,
        fixture.records.length === 0,
        fixture.active.records.length,
        fixture.active.records.filter((record) => record.prompt_cache_key).length,
        fixture.timezone,
      );
    case "live.active":
      return fixture.active;
    case "live.records": {
      const limit = typeof params?.limit === "number" ? params.limit : 50;
      const filtered = filterRecords(fixture.records, params);
      return {
        records: filtered.slice(0, limit),
        next_cursor: filtered.length > limit ? fixtureId("live-cursor", limit) : null,
      } satisfies LiveRecordsPayload;
    }
    case "live.conversations": {
      const limit = typeof params?.limit === "number" ? params.limit : 20;
      return {
        conversations: fixture.conversations.slice(0, limit),
        has_more: fixture.conversations.length > limit,
        captured_at: fixture.capturedAt,
      };
    }
    case "live.models":
      return { models: fixture.models } satisfies LiveModelsPayload;
    case "live.errors": {
      const scope = typeof params?.scope === "string" ? params.scope : "service";
      return fixture.errors[
        (scope as ErrorScopeKey) in fixture.errors ? (scope as ErrorScopeKey) : "service"
      ];
    }
    case "live.routing": {
      const window = typeof params?.window === "string" ? params.window : "1h";
      const width =
        window === "15m" ? 15 * MINUTE : window === "6h" ? 6 * HOUR : window === "24h" ? DAY : HOUR;
      const limit = typeof params?.limit === "number" ? Math.min(100, params.limit) : 100;
      const decisions = fixture.routing.filter(
        (decision) => now - Date.parse(decision.at) <= width,
      );
      const sliced = decisions.slice(0, limit);
      return { decisions: sliced, lanes: makeLanes(sliced) } satisfies LiveRoutingPayload;
    }
    case "live.egress":
      return { profiles: fixture.egress } satisfies LiveEgressPayload;
    case "live.system":
      return fixture.system;
    case "live.upstreams":
      return { upstreams: fixture.upstreams, captured_at: fixture.capturedAt };
    case "live.upstream-detail":
      return upstreamDetailPage({
        params,
        records: fixture.records,
        conversations: fixture.conversations,
        capturedAt: fixture.capturedAt,
        dayStart: zoneDayStart(fixture.timezone, now),
      });
    case "live.timeseries":
      return {
        metric: "requests",
        points: fixture.timeseries,
      } satisfies LiveTimeseriesPayload;
    default:
      return undefined;
  }
}

function unavailableTopic(preset: string, name: string): boolean {
  return (
    preset === "topic-unavailable" && (DEMO_UNAVAILABLE_TOPICS as readonly string[]).includes(name)
  );
}

/**
 * Demo live channel. It replaces `openLiveStream` before the first render, and
 * every topic is synthetic. Unknown topics fail closed with `unavailable`; the
 * mock never falls back to the real network.
 */
function seedKey(state: DemoState): string {
  return `${state.scene}|${state.preset}|${state.dataVersion}|${state.share.persona}|${state.share.network}|${state.share.data}`;
}

export function createDemoLiveTransport(runtime: DemoRuntime): OpenLiveStream {
  let active: LiveStreamHandle | null = null;
  let seed = seedKey(runtime.state);
  // Only fixture rebuilds and scene/preset/share changes reseed the channel.
  // Simulated mutations notify subscribers too, but must not freeze the stream.
  runtime.subscribe(() => {
    const next = seedKey(runtime.state);
    if (next === seed) return;
    seed = next;
    active?.close();
    active = null;
  });

  return (options: LiveStreamOptions) => {
    let stopped = false;
    const timers: number[] = [];
    let sequence = 0;
    const preset = runtime.state.preset;
    const now = Date.now();
    const fixture = buildFixture(runtime.state, preset, now);
    let recordSequence = fixture.records.length;
    const frame = (
      topic: LiveTopicName,
      type: "snapshot" | "replay" | "live",
      payload: unknown,
    ) => {
      if (stopped) return;
      sequence += 1;
      options.onFrame({ type, topic, cursor: `${topic}:${sequence}`, payload });
    };
    const unavailable = (topic: string, message: string) => {
      if (stopped) return;
      options.onFrame({
        type: "unavailable",
        topic,
        cursor: `${topic}:${++sequence}`,
        payload: {},
        error_code: "demo_topic_unavailable",
        message,
      });
    };
    const schedule = (callback: () => void, delay: number) => {
      const timer = window.setTimeout(() => {
        if (!stopped) callback();
      }, delay);
      timers.push(timer);
    };
    const handle: LiveStreamHandle = {
      close() {
        stopped = true;
        for (const timer of timers) window.clearTimeout(timer);
        timers.length = 0;
        if (active === handle) active = null;
      },
    };
    active = handle;

    schedule(() => options.onOpen?.(), 10);
    schedule(() => {
      for (const topic of options.topics) {
        if (!isLiveTopicName(topic.name)) {
          unavailable(topic.name, "demo 未覆盖该 topic；不会回落到真实网络。");
          continue;
        }
        if (unavailableTopic(preset, topic.name)) {
          unavailable(topic.name, "演示：该 topic 单独失败，其他区域继续更新。");
          continue;
        }
        frame(topic.name, "snapshot", payloadFor(topic, fixture, now));
      }
      if (preset === "offline") {
        schedule(
          () =>
            options.onError({
              message: "演示断线：控制面事件流不可达。",
              retryable: true,
            }),
          1_200,
        );
      }
    }, 20);

    if (preset !== "stale" && preset !== "offline") {
      // New in-flight and completed events keep the working set and records live.
      const tick = () => {
        const at = Date.now();
        const [minted] = demoLiveRecords(runtime.state, at, 1, recordSequence++);
        // A tail row is what just happened. The generator borrows the pooled
        // request's own time, and that pool's newest sample is older than the
        // working set's five-minute window, so every window the live views cut
        // would stay empty. The tick names the event's own instant instead.
        const latest = { ...minted, occurred_at: iso(at) };
        fixture.records = [latest, ...fixture.records].slice(0, 200);
        fixture.active = makeActive(
          fixture.records,
          at,
          preset === "empty" || preset === "core-unreachable",
        );
        frame("live.active", "live", fixture.active);
        frame("live.system", "live", makeSystem(runtime.state, at, preset));
        schedule(tick, 2_000);
      };
      schedule(tick, 2_000);
      const recordsTick = () => {
        const at = Date.now();
        frame("live.records", "live", {
          records:
            preset === "empty" ? [] : demoLiveRecords(runtime.state, at, 1, recordSequence++),
          next_cursor: fixtureId("live-cursor", 1),
        } satisfies LiveRecordsPayload);
        schedule(recordsTick, 3_000);
      };
      schedule(recordsTick, 3_000);
      const aggregateTick = () => {
        const at = Date.now();
        const empty = preset === "empty";
        const summaryRange =
          ((
            options.topics.find((topic) => topic.name === "live.summary")?.params as
              | Record<string, unknown>
              | undefined
          )?.range as string | undefined) ?? "today";
        frame(
          "live.summary",
          "live",
          makeSummary(
            summaryRange,
            at,
            empty,
            empty ? 0 : fixture.active.records.length,
            empty ? 0 : fixture.active.records.filter((record) => record.prompt_cache_key).length,
            runtime.state.generalSettings.timezone,
          ),
        );
        const conversationLimit =
          (
            options.topics.find((topic) => topic.name === "live.conversations")?.params as
              | Record<string, unknown>
              | undefined
          )?.limit ?? 20;
        const limitedLimit = typeof conversationLimit === "number" ? conversationLimit : 20;
        const conversations = empty ? [] : makeConversations(fixture.records, at, runtime.state);
        frame("live.conversations", "live", {
          conversations: conversations.slice(0, limitedLimit),
          has_more: conversations.length > limitedLimit,
          captured_at: iso(at),
        });
        frame("live.models", "live", {
          models: empty ? [] : makeModels(fixture.records, at),
        } satisfies LiveModelsPayload);
        const errorScope =
          ((
            options.topics.find((topic) => topic.name === "live.errors")?.params as
              | Record<string, unknown>
              | undefined
          )?.scope as ErrorScopeKey) ?? "service";
        frame(
          "live.errors",
          "live",
          empty ? makeErrors([], 0)[errorScope] : makeErrors(fixture.records, 12)[errorScope],
        );
        const routingDecisions = empty
          ? []
          : makeRouting(fixture.records, runtime.state, preset).slice(0, 100);
        frame("live.routing", "live", {
          decisions: routingDecisions,
          lanes: makeLanes(routingDecisions),
        });
        frame("live.upstreams", "live", {
          upstreams: withAffinityCounts(
            makeUpstreams(runtime.state, at, preset),
            empty ? [] : makeConversations(fixture.records, at, runtime.state),
          ),
          captured_at: iso(at),
        });
        // A detail page's 5-minute window has to age with the tick: answering
        // the topic only at subscribe time froze it, exactly unlike the same
        // snapshot the hub rebuilds for every subscribed topic.
        for (const topic of options.topics) {
          if (topic.name !== "live.upstream-detail") continue;
          frame(
            "live.upstream-detail",
            "live",
            upstreamDetailPage({
              params: topic.params as Record<string, unknown> | undefined,
              records: fixture.records,
              conversations,
              capturedAt: iso(at),
              dayStart: zoneDayStart(runtime.state.generalSettings.timezone, at),
            }),
          );
        }
        schedule(aggregateTick, 5_000);
      };
      schedule(aggregateTick, 5_000);
      const seriesTick = () => {
        const at = Date.now();
        const series = makeTimeseries(at, preset === "empty");
        frame("live.timeseries", "live", {
          metric: "requests",
          points: series,
        } satisfies LiveTimeseriesPayload);
        schedule(seriesTick, 15_000);
      };
      schedule(seriesTick, 15_000);
    } else if (preset === "stale") {
      // Heartbeats stay healthy, but snapshot frames never refresh: the page
      // must degrade to stale instead of believing the cached snapshot.
      const beat = () => {
        if (stopped) return;
        options.onHeartbeat?.();
        schedule(beat, 5_000);
      };
      schedule(beat, 5_000);
    }
    return handle;
  };
}
