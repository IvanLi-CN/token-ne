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
import { bindingTier, tierRoutable, upstreamTier } from "../../features/upstreams/tier";
import type { DemoRuntime } from "../runtime";
import { demoConversationAffinity, withAffinityCounts } from "./live-affinity";
import { createDemoInflightTracker, demoPhase } from "./live-inflight";
import { demoLiveRecords } from "./live-records";
import { persistentSessionsPayload } from "./live-sessions";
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
      phase: demoPhase(index * 2_000 + 500),
      started_at: iso(now - (index * 2_000 + 500)),
      ttft_ms: index >= 2 ? 180 + index * 40 : null,
      attempt_count: index === 4 ? 2 : 1,
      request_bytes: 2_048,
      response_bytes: index >= 2 ? 24_000 : 0,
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
    const members = upstream.egress_proxy_ids.flatMap((id) =>
      state.egressProxies.filter((row) => row.id === id),
    );
    const degraded = preset === "egress-degraded" && index === 0;
    const models = state.models.map((model) => model.model_id);
    const model = upstream.models[0]?.upstream_model_id ?? models[0] ?? "demo-scene-model-1";
    const calls = 120 + index * 37;
    const failures = 8 + index * 4;
    const recent = [0, 1, 2].map((row) => {
      const failed = index % 4 === 3 && row === 2;
      return {
        event_id: fixtureId("live-upstream-call", index * 10 + row),
        request_id: fixtureId("live-upstream-request", index * 10 + row),
        occurred_at: iso(now - (row * 37 + 5) * 1000),
        endpoint: "/v1/chat/completions",
        requested_model: model,
        resolved_model: model,
        upstream_model: model,
        outcome: failed ? "upstream_error" : "success",
        http_status: failed ? 502 : 200,
        ttft_ms: 180 + row * 40,
        duration_ms: 900 + row * 300,
        prompt_cache_key: `demo-scene-cache-${(index * 3 + row) % 80}`,
        downstream_key_id: state.keys[0]?.id ?? null,
        downstream_key_name: state.keys[0]?.name ?? null,
        total_tokens: 1_200 + row * 300,
        input_tokens: 800 + row * 120,
        cached_input_tokens: 640 + row * 90,
        cost_usd: 0.003 + row * 0.001,
        error_class: failed ? "upstream_http_error" : null,
        error_code: failed ? "upstream_rate_limited" : null,
      };
    });
    return {
      id: upstream.id,
      name: upstream.name,
      enabled: upstream.enabled,
      egress_proxies: members.map((member, position) => {
        // degraded 预设把首个成员打坏：运行态与有效资格必须同时翻转。
        const failing = degraded && position === 0;
        return {
          id: member.id,
          name: member.name,
          runtime_state: failing ? "degraded" : member.runtime_state,
          effective: !failing && member.enabled && member.effective_enabled,
        };
      }),
      bound_models: upstream.models.filter((model) =>
        tierRoutable(bindingTier(upstreamTier(upstream), model.tier)),
      ).length,
      windows: {
        m5: { requests: 12 + index * 3, success: 11 + index * 3, failure: 1 },
        h1: { requests: 140 + index * 21, success: 132 + index * 21, failure: 8 },
      },
      usage: {
        requests: calls,
        success: calls - failures,
        failure: failures,
        total_tokens: 2_400_000 + index * 650_000,
        input_tokens: 1_600_000 + index * 410_000,
        cached_input_tokens: 1_100_000 + index * 300_000,
        output_tokens: 800_000 + index * 240_000,
        cost_usd: degraded ? null : 12.4 + index * 3.1,
        failure_cost_usd: degraded ? null : 0.42 + index * 0.11,
        m5_requests: 12 + index * 3,
        m5_total_tokens: 38_000 + index * 5_400,
        m5_cost_usd: degraded ? null : 0.21 + index * 0.05,
        ttft_avg_ms: degraded ? null : 620 + index * 35,
        ttfb_avg_ms: degraded ? null : 140 + index * 9,
      },
      inflight:
        upstream.enabled && !degraded
          ? { queued: 1, requesting: 1, responding: 2, unknown: 0, total: 4 }
          : { queued: 0, requesting: 0, responding: 0, unknown: 0, total: 0 },
      recent,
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
      bound_upstreams: state.upstreams.filter((upstream) =>
        upstream.egress_proxy_ids.includes(proxy.id),
      ).length,
      last_test: degraded
        ? { ok: false, at: iso(now - 4 * MINUTE), error_class: "connect_error" }
        : proxy.runtime_state === "ready"
          ? { ok: true, at: iso(now - 12 * MINUTE), error_class: null }
          : { ok: false, at: iso(now - 30 * MINUTE), error_class: "connect_error" },
      affected_upstreams: degraded
        ? state.upstreams
            .filter((upstream) => upstream.egress_proxy_ids.includes(proxy.id))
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
      state: unreachable ? "unknown" : instance.state,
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
      state: preset === "core-unreachable" ? "unknown" : "running",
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
  window: string,
  now: number,
  empty: boolean,
  activeCount: number,
  keyedActiveCount: number,
  timezone: string,
): LiveSummaryPayload {
  const scale = window === "5m" ? 0.12 : window === "1h" ? 0.4 : window === "24h" ? 1.12 : 1;
  const requests = empty ? 0 : Math.round(1_840 * scale);
  const span =
    window === "5m"
      ? 5 * MINUTE
      : window === "1h"
        ? HOUR
        : window === "24h"
          ? DAY
          : window === "48h"
            ? 2 * DAY
            : window === "1w"
              ? 7 * DAY
              : 0;
  const bounds =
    window === "all" ? { from: null, to: iso(now) } : { from: iso(now - span), to: iso(now) };
  const success = empty ? 0 : Math.round(requests * 0.956);
  const failure = requests - success;
  const tokens = empty ? 0 : Math.round(requests * 1_240);
  return {
    window,
    timezone,
    bounds,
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
  const records = empty ? [] : demoLiveRecords(state, now, many ? 180 : 60, 0, preset);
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

/** Deterministic demo conversations shared by live topics and the detail API. */
export function demoConversations(state: DemoState, now = Date.now()): LiveConversation[] {
  if (state.preset === "empty") return [];
  const count = state.preset === "many-conversations" ? 180 : 60;
  const records = demoLiveRecords(state, now, count, 0, state.preset);
  return makeConversations(records, now, state);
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
        typeof params?.window === "string" ? params.window : "24h",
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
    case "live.sessions": {
      return persistentSessionsPayload(
        fixture.conversations,
        params as Record<string, unknown> | undefined,
        fixture.capturedAt,
      );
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
      const window = typeof params?.window === "string" ? params.window : "24h";
      const width =
        window === "5m"
          ? 5 * MINUTE
          : window === "1h"
            ? HOUR
            : window === "24h"
              ? DAY
              : window === "48h"
                ? 2 * DAY
                : window === "1w"
                  ? 7 * DAY
                  : 30 * DAY;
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
    case "live.heatmap":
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
      // `fast` and `slow` only change the arrival rates. Every preset shares the
      // same lifecycle so an in-flight row keeps one stable `started_at` until
      // it completes into a terminal record with the same request id.
      const rates =
        preset === "fast"
          ? { activeMs: 1_000, recordsMs: 3_000, recordsBurst: 2, spawnMs: 1_000 }
          : preset === "slow"
            ? { activeMs: 8_000, recordsMs: 8_000, recordsBurst: 1, spawnMs: 8_000 }
            : { activeMs: 2_000, recordsMs: 3_000, recordsBurst: 1, spawnMs: 2_000 };
      const activeBlocked = preset === "empty" || preset === "core-unreachable";
      const tracker = createDemoInflightTracker({
        state: runtime.state,
        active: fixture.active,
        now,
        spawn: !activeBlocked,
        spawnMs: rates.spawnMs,
        nextEventSeq: () => recordSequence++,
        preset,
      });
      const tick = () => {
        const at = Date.now();
        const completed = tracker.advance(at);
        fixture.active = tracker.active;
        if (completed.length > 0) {
          fixture.records = [...completed, ...fixture.records].slice(0, 200);
          frame("live.records", "live", {
            records: completed,
            next_cursor: fixtureId("live-cursor", completed.length),
          } satisfies LiveRecordsPayload);
        }
        frame("live.active", "live", fixture.active);
        frame("live.system", "live", makeSystem(runtime.state, at, preset));
        schedule(tick, rates.activeMs);
      };
      schedule(tick, rates.activeMs);
      const recordsTick = () => {
        const at = Date.now();
        const count = preset === "empty" ? 0 : rates.recordsBurst;
        const records = demoLiveRecords(runtime.state, at, count, recordSequence, preset);
        recordSequence += count;
        // A tail row is what just happened. The generator borrows the pooled
        // request's own time, and that pool's newest sample is older than the
        // working set's five-minute window, so every window the live views cut
        // would stay empty. The tick names the event's own instant instead.
        const stamped = records.map((record) => ({ ...record, occurred_at: iso(at) }));
        if (stamped.length > 0) {
          fixture.records = [...stamped, ...fixture.records].slice(0, 200);
        }
        frame("live.records", "live", {
          records: stamped,
          next_cursor: stamped.length > 0 ? fixtureId("live-cursor", stamped.length) : null,
        } satisfies LiveRecordsPayload);
        schedule(recordsTick, rates.recordsMs);
      };
      schedule(recordsTick, rates.recordsMs);
      const aggregateTick = () => {
        const at = Date.now();
        const empty = preset === "empty";
        const summaryWindow =
          ((
            options.topics.find((topic) => topic.name === "live.summary")?.params as
              | Record<string, unknown>
              | undefined
          )?.window as string | undefined) ?? "24h";
        frame(
          "live.summary",
          "live",
          makeSummary(
            summaryWindow,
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
        const sessionsTopic = options.topics.find((topic) => topic.name === "live.sessions");
        frame(
          "live.sessions",
          "live",
          persistentSessionsPayload(
            conversations,
            sessionsTopic?.params as Record<string, unknown> | undefined,
            iso(at),
          ),
        );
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
          upstreams: withAffinityCounts(makeUpstreams(runtime.state, at, preset), conversations),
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
        for (const name of ["live.timeseries", "live.heatmap"] as const) {
          if (!options.topics.some((topic) => topic.name === name)) continue;
          frame(name, "live", {
            metric: "requests",
            points: series,
          } satisfies LiveTimeseriesPayload);
        }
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
