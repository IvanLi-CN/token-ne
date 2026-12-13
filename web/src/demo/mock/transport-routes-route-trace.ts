import type { AttemptFact } from "../../features/requests/api";
import type { RouteRejection, RouteTraceRequest } from "../../features/route-trace/api";
import { bindingTier, tierRoutable, upstreamTier } from "../../features/upstreams/tier";
import { fixtureId, iso } from "./fixture-kit";
import { type DemoRecord, demoLiveRecords } from "./live-records";
import type { DemoState } from "./state-types";
import { asNumber, json, type Route } from "./transport-http";
import { demoAttempts } from "./usage";

const windowMs: Record<string, number> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
};

/** Affinity sources that name a bound target; fresh/disabled do not. */
const affinityTargetSources: Record<string, true> = {
  exact: true,
  manual: true,
  fault_failover: true,
  temporary_failover: true,
};

/**
 * A retried request leaves its first upstream before reaching the terminal
 * one. Keeping that first send on a different enabled upstream makes the
 * upstream detail's "经过此上游" view distinct from "终态在此" instead of
 * collapsing both counts to the same rows.
 */
function routeAttempts(state: DemoState, record: DemoRecord): AttemptFact[] {
  const attempts = demoAttempts(record);
  if (attempts.length < 2) return attempts;
  const bindingModel = record.resolved_model ?? record.requested_model ?? "";
  const alternate = state.upstreams.find(
    (upstream) =>
      upstream.id !== record.upstream_id &&
      upstream.models.some(
        (model) =>
          model.model_id === bindingModel &&
          tierRoutable(bindingTier(upstreamTier(upstream), model.tier)),
      ),
  );
  if (!alternate) return attempts;
  const capability = alternate.models.find(
    (model) =>
      model.model_id === bindingModel &&
      tierRoutable(bindingTier(upstreamTier(alternate), model.tier)),
  );
  return attempts.map((attempt, index) =>
    index === attempts.length - 1
      ? attempt
      : {
          ...attempt,
          upstream_id: alternate.id,
          upstream_name: alternate.name,
          upstream_model:
            capability?.upstream_model_id ??
            attempt.upstream_model ??
            record.upstream_model ??
            null,
        },
  );
}

function trace(state: DemoState, record: DemoRecord, focusUpstreamId?: string): RouteTraceRequest {
  const attempts = routeAttempts(state, record);
  const modelName = record.upstream_model ?? record.resolved_model ?? "unknown";
  const bindingModel = record.resolved_model ?? record.requested_model ?? "";
  // Keep the demo affinity target on the first attempt so the recorded target
  // and the attempt chain cannot contradict each other after a failover.
  const affinityTarget =
    record.affinity_source != null && affinityTargetSources[record.affinity_source] && attempts[0]
      ? attempts[0].upstream_id
      : (record.affinity_upstream_id ?? null);
  const affinitySource = affinityTarget ? (record.affinity_source ?? null) : null;
  const decisionCode =
    affinitySource === "exact"
      ? "affinity_exact_binding"
      : affinitySource === "manual"
        ? "affinity_manual_binding"
        : affinitySource === "fault_failover" || affinitySource === "temporary_failover"
          ? "affinity_fault_failover"
          : affinitySource === "tier_preference"
            ? "affinity_tier_preference"
            : "stable_order";
  const bindingSource =
    affinitySource === "exact"
      ? "automatic"
      : affinitySource === "manual"
        ? "manual_seed"
        : affinitySource === "fault_failover" || affinitySource === "temporary_failover"
          ? "automatic"
          : null;
  const hasRoutableBinding = (upstream: DemoState["upstreams"][number]) =>
    upstream.models.some(
      (model) =>
        model.model_id === bindingModel &&
        tierRoutable(bindingTier(upstreamTier(upstream), model.tier)),
    );
  const ordered = new Map<string, { upstreamId: string; upstreamModel: string; tier: string }>();
  for (const attempt of attempts) {
    const key = `${attempt.upstream_id}\u0000${attempt.upstream_model ?? ""}`;
    if (!ordered.has(key)) {
      ordered.set(key, {
        upstreamId: attempt.upstream_id,
        upstreamModel: attempt.upstream_model ?? modelName,
        tier:
          state.upstreams.find((upstream) => upstream.id === attempt.upstream_id)?.tier ??
          "standard",
      });
    }
  }
  for (const upstream of state.upstreams.filter((item) => hasRoutableBinding(item))) {
    const key = `${upstream.id}\u0000${modelName}`;
    if (!ordered.has(key)) {
      ordered.set(key, {
        upstreamId: upstream.id,
        upstreamModel: modelName,
        tier: upstream.tier ?? "standard",
      });
    }
  }
  const candidates = [...ordered.values()].map((candidate, index) => ({
    upstream_id: candidate.upstreamId,
    upstream_model: candidate.upstreamModel,
    tier: candidate.tier,
    order: index + 1,
    state: state.upstreams.some(
      (upstream) => upstream.id === candidate.upstreamId && hasRoutableBinding(upstream),
    )
      ? ("available" as const)
      : ("disabled" as const),
    selected: index === 0,
    reason: null,
    reason_code:
      index === 0 ? (affinitySource ? decisionCode : "stable_order") : "no_affinity_binding",
  }));
  const candidateUpstreams = new Set(
    [...ordered.values()].map((candidate) => candidate.upstreamId),
  );
  const excluded = state.upstreams
    .filter(
      (upstream) =>
        !candidateUpstreams.has(upstream.id) &&
        upstream.models.some((model) => model.model_id === bindingModel),
    )
    .map((upstream) => {
      const binding = upstream.models.find((model) => model.model_id === bindingModel);
      return {
        upstream_id: upstream.id,
        upstream_model: modelName,
        reason: binding?.tier != null ? "binding_disabled" : "upstream_disabled",
      };
    });
  const affinity =
    affinityTarget && affinitySource
      ? {
          source: affinitySource,
          epoch: record.affinity_epoch ?? null,
          generation: record.affinity_generation ?? null,
          target_upstream_id: affinityTarget,
          binding_source: bindingSource,
          recent_upstreams: [affinityTarget],
          hard: false,
          blocked: false,
        }
      : null;
  const terminalUpstream = attempts.at(-1)?.upstream_id ?? record.upstream_id ?? "";
  const attemptsHere = focusUpstreamId
    ? attempts.filter((attempt) => attempt.upstream_id === focusUpstreamId).length
    : 0;
  const relation = focusUpstreamId
    ? terminalUpstream === focusUpstreamId
      ? attempts[0]?.upstream_id === focusUpstreamId
        ? "terminal"
        : "failover_in"
      : attemptsHere > 0
        ? "failover_away"
        : null
    : null;
  return {
    request_id: record.request_id,
    event_id: record.event_id,
    occurred_at: record.occurred_at,
    requested_model: record.requested_model ?? null,
    resolved_model: record.resolved_model ?? null,
    outcome: record.outcome,
    upstream_id: record.upstream_id ?? null,
    upstream_name: record.upstream_name ?? null,
    trace_source: "recorded",
    attempts,
    route_trace: {
      requested_model: record.requested_model ?? "unknown",
      resolved_model: record.resolved_model ?? "unknown",
      resolution: {
        requested_model: record.requested_model ?? "unknown",
        resolved_model: record.resolved_model ?? "unknown",
        rule_id: "demo-rule",
        scope: "global" as const,
        position: 1,
        match: "glob" as const,
        decision: {
          code: affinity ? decisionCode : "stable_order",
          selected_candidate_order: candidates[0]?.order ?? 1,
          selected_upstream_id: candidates[0]?.upstream_id ?? "",
          selected_upstream_model: candidates[0]?.upstream_model,
          tier: candidates[0]?.tier,
          binding_source: affinity?.binding_source ?? null,
          binding_generation: affinity?.generation ?? null,
          recent_success: affinity
            ? affinity.recent_upstreams.includes(candidates[0]?.upstream_id ?? "")
            : false,
        },
      },
      affinity,
      candidates,
      excluded,
      truncated: false,
    },
    ...(focusUpstreamId
      ? {
          attempts_here: attemptsHere,
          attempts_total: attempts.length,
          relation,
          terminal_upstream_id: terminalUpstream,
        }
      : {}),
  };
}

function tracePage(state: DemoState, url: URL) {
  const all = demoLiveRecords(state, Date.now(), 2_400, 0).sort((left, right) =>
    right.occurred_at.localeCompare(left.occurred_at),
  );
  const downstream = url.searchParams.get("downstream_key_id");
  const prompt = url.searchParams.get("prompt_cache_key");
  const upstream = url.searchParams.get("upstream_id");
  const scope = url.searchParams.get("scope") === "touched" ? "touched" : "terminal";
  const limit = asNumber(url.searchParams.get("limit")) ?? 20;

  if (upstream) {
    const terminal = all.filter((record) => record.upstream_id === upstream);
    const touched = all.filter((record) =>
      routeAttempts(state, record).some((attempt) => attempt.upstream_id === upstream),
    );
    const matching = scope === "touched" ? touched : terminal;
    return {
      data: matching.slice(0, limit).map((record) => trace(state, record, upstream)),
      counts: { terminal: terminal.length, touched: touched.length },
    };
  }

  const matching = all.filter(
    (record) =>
      (!downstream || record.downstream_key_id === downstream) &&
      (!prompt || record.prompt_cache_key === prompt),
  );
  return {
    data: matching.slice(0, limit).map((record) => trace(state, record)),
    counts: { terminal: 0, touched: 0 },
  };
}

function rejections(state: DemoState, window: string): RouteRejection[] {
  const now = Date.now();
  const core = state.cores.instances[0]?.id ?? "demo-core";
  const rows: RouteRejection[] = [
    {
      id: fixtureId("route-rejection", 1),
      occurred_at: iso(now - 2 * 60_000),
      core_instance: core,
      request_id: fixtureId("rejected-request", 1),
      downstream_key_id: state.keys[0]?.id ?? null,
      requested_model: state.models[0]?.model_id ?? "atlas-1",
      endpoint: "/v1/chat/completions",
      reason: "model_not_allowed",
      detail: null,
      http_status: 403,
      count: 1,
      sampled: false,
    },
    {
      id: fixtureId("route-rejection", 2),
      occurred_at: iso(now - 20 * 60_000),
      core_instance: core,
      request_id: fixtureId("rejected-request", 2),
      downstream_key_id: state.keys[0]?.id ?? null,
      requested_model: state.models[0]?.model_id ?? "atlas-1",
      endpoint: "/v1/chat/completions",
      reason: "payload_too_large",
      detail: "request body exceeded 32 MiB",
      http_status: 413,
      count: 1,
      sampled: false,
    },
    {
      id: fixtureId("route-rejection", 3),
      occurred_at: iso(now - 2 * 60 * 60_000),
      core_instance: core,
      request_id: fixtureId("rejected-request", 3),
      downstream_key_id: state.keys[0]?.id ?? null,
      requested_model: state.models[0]?.model_id ?? "atlas-1",
      endpoint: "/v1/embeddings",
      reason: "no_compatible_upstream",
      detail: null,
      http_status: 503,
      count: 1,
      sampled: false,
    },
  ];
  const span = windowMs[window] ?? windowMs["15m"];
  return rows.filter((row) => Date.parse(row.occurred_at) >= now - span);
}

export const routeTraceRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/route-traces$/,
    handler: (state, call) => json(tracePage(state, call.url)),
  },
  {
    method: "GET",
    pattern: /^\/route-rejections$/,
    handler: (state, call) => {
      const window = call.url.searchParams.get("window") ?? "15m";
      const limit = asNumber(call.url.searchParams.get("limit")) ?? 50;
      return json({ data: rejections(state, window).slice(0, limit) });
    },
  },
];
