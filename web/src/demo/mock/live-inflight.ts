import type { ActiveRecord, LiveActivePayload, LiveRecord } from "../../features/live/contract";
import { fixtureId, iso } from "./fixture-kit";
import type { DemoState } from "./state-types";

type DemoPhase = "queued" | "requesting" | "responding";

export function demoPhase(elapsed: number): DemoPhase {
  if (elapsed < 1_000) return "queued";
  if (elapsed < 3_000) return "requesting";
  return "responding";
}

/** The pool member a proxy-backed demo request actually used: the first one the
 * control plane still considers available. Demo records must not name a
 * disabled or degraded member, which the contract says never serves traffic. */
export function upstreamEgressMember(
  state: DemoState,
  upstream: DemoState["upstreams"][number] | undefined,
  preset?: string,
): DemoState["egressProxies"][number] | undefined {
  if (!upstream) return undefined;
  const ordered = upstream.egress_proxy_ids.flatMap((id) =>
    state.egressProxies.filter((proxy) => proxy.id === id),
  );
  const available = ordered.filter((proxy) => proxy.enabled && proxy.effective_enabled);
  // The degraded preset breaks the first member of the first upstream in the
  // live cards only; records must agree and skip it instead of naming a member
  // that the view already paints as failing.
  const failingFirst = preset === "egress-degraded" && state.upstreams[0]?.id === upstream.id;
  return (failingFirst ? available.slice(1) : available)[0];
}

/** One newly started request; `started_at` never moves after this call. */
function demoActiveRecord(
  state: DemoState,
  at: number,
  seq: number,
  preset?: string,
): ActiveRecord {
  const models = state.models;
  const upstreams = state.upstreams;
  const keys = state.keys;
  const instance = state.cores.instances[0];
  const model = models[seq % Math.max(1, models.length)]?.model_id ?? "demo-scene-model-1";
  const upstream = upstreams[seq % Math.max(1, upstreams.length)];
  const key = keys[seq % Math.max(1, keys.length)];
  const member = upstreamEgressMember(state, upstream, preset);
  return {
    request_id: fixtureId("live-active", seq),
    instance_id: instance?.id ?? fixtureId("core", 0),
    downstream_key_id: key?.id ?? null,
    prompt_cache_key: seq % 4 === 0 ? null : `demo-scene-cache-${seq % 80}`,
    requested_model: model,
    resolved_model: model,
    upstream_id: upstream?.id ?? null,
    upstream_model: upstream?.models[0]?.upstream_model_id ?? model,
    phase: "queued",
    started_at: iso(at),
    ttft_ms: null,
    attempt_count: seq % 9 === 4 ? 2 : 1,
    request_bytes: 2_048,
    response_bytes: 0,
    egress_mode: member ? "proxy" : "direct",
    egress_proxy_id: member?.id ?? null,
    error_class: null,
  };
}

/** The completion of an in-flight request; keeps the request id so the table
 * can promote the row instead of inventing a second event for the same call. */
function demoTerminalRecord(
  state: DemoState,
  active: ActiveRecord,
  at: number,
  elapsed: number,
  seq: number,
): LiveRecord {
  const failed = seq % 11 === 0;
  const tokens = failed ? null : 320 + (seq % 2_100);
  return {
    event_id: fixtureId("live-event", seq),
    request_id: active.request_id,
    occurred_at: iso(at),
    endpoint: "/v1/chat/completions",
    requested_model: active.requested_model ?? null,
    resolved_model: active.resolved_model ?? null,
    upstream_model: active.upstream_model ?? null,
    upstream_id: active.upstream_id ?? null,
    upstream_name: state.upstreams.find((row) => row.id === active.upstream_id)?.name ?? null,
    downstream_key_id: active.downstream_key_id ?? null,
    downstream_key_name:
      state.keys.find((row) => row.id === active.downstream_key_id)?.name ?? null,
    prompt_cache_key: active.prompt_cache_key ?? null,
    source: active.instance_id,
    egress_mode: active.egress_mode ?? null,
    egress_proxy_id: active.egress_proxy_id ?? null,
    stream: true,
    http_status: failed ? 502 : 200,
    outcome: failed ? "upstream_error" : "success",
    attempt_count: active.attempt_count ?? 1,
    ttft_ms: active.ttft_ms ?? null,
    duration_ms: elapsed,
    total_tokens: tokens,
    cost_usd: tokens === null ? null : tokens * 0.0000021,
    error_class: failed ? "upstream_http_error" : null,
  };
}

export interface DemoInflightTracker {
  /** Latest active snapshot; replaced on every `advance`. */
  readonly active: LiveActivePayload;
  /** Advance phases, complete finished requests and spawn a new one. */
  advance(at: number): LiveRecord[];
}

/**
 * Per-connection in-flight lifecycle. Seeded rows keep their original
 * `started_at` and complete on a staggered schedule; newly spawned requests
 * keep one identity from start to terminal. The records tick and the active
 * tick share `nextEventSeq`, so event ids stay unique across both streams.
 */
export function createDemoInflightTracker({
  state,
  active,
  now,
  spawn,
  spawnMs,
  nextEventSeq,
  preset,
}: {
  state: DemoState;
  active: LiveActivePayload;
  now: number;
  spawn: boolean;
  spawnMs: number;
  nextEventSeq: () => number;
  preset?: string;
}): DemoInflightTracker {
  const inflight = new Map<string, ActiveRecord>();
  const endsAt = new Map<string, number>();
  active.records.forEach((record, index) => {
    inflight.set(record.request_id, record);
    endsAt.set(record.request_id, now + 4_000 + index * 1_000);
  });
  let nextActive = active.records.length;
  let lastSpawnAt = now;
  let current: LiveActivePayload = { ...active, overflow: 0, records: [...active.records] };

  return {
    get active() {
      return current;
    },
    advance(at: number) {
      const completed: LiveRecord[] = [];
      for (const [id, record] of inflight) {
        const started = Date.parse(record.started_at ?? "");
        const elapsed = Number.isNaN(started) ? 0 : Math.max(0, at - started);
        if (at >= (endsAt.get(id) ?? at)) {
          completed.push(demoTerminalRecord(state, record, at, elapsed, nextEventSeq()));
          inflight.delete(id);
          endsAt.delete(id);
          continue;
        }
        const phase = demoPhase(elapsed);
        inflight.set(id, {
          ...record,
          phase,
          ttft_ms: phase === "responding" ? (record.ttft_ms ?? 180 + (elapsed % 400)) : null,
          response_bytes: phase === "responding" ? Math.max(record.response_bytes ?? 0, 12_000) : 0,
        });
      }
      if (spawn && at - lastSpawnAt >= spawnMs) {
        lastSpawnAt = at;
        const record = demoActiveRecord(state, at, nextActive, preset);
        nextActive += 1;
        inflight.set(record.request_id, record);
        endsAt.set(record.request_id, at + 5_000 + (nextActive % 6) * 1_500);
      }
      current = {
        captured_at: iso(at),
        overflow: 0,
        instances: [],
        records: [...inflight.values()].slice(0, 100),
      };
      return completed;
    },
  };
}
