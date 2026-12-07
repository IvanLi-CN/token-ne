import type { LiveRecord } from "../../features/live/contract";
import { fixtureId } from "./fixture-kit";
import { demoLiveRecords } from "./live-records";
import type { DemoState } from "./state-types";
import { asNumber, failure, json, notFound, type Route } from "./transport-http";

interface DemoAffinityDetail {
  downstream_key_id: string;
  epoch: number;
  fallback: {
    upstream_id: string;
    upstream_name: string;
    updated_at: string;
  } | null;
  bindings: Array<{
    resolved_model_id: string;
    requested_model: string;
    upstream_id: string;
    upstream_name: string;
    source: "automatic" | "manual_seed";
    generation: number;
    created_at: string;
    updated_at: string;
    last_used_at: string;
  }>;
}

// Manual demo mutations survive drawer reopens but reset whenever fixture data is rebuilt.
const affinityMemory = new WeakMap<
  DemoState,
  { version: number; entries: Map<string, DemoAffinityDetail | null> }
>();

function affinityMemoryFor(state: DemoState): Map<string, DemoAffinityDetail | null> {
  const current = affinityMemory.get(state);
  if (current && current.version === state.dataVersion) return current.entries;
  const entries = new Map<string, DemoAffinityDetail | null>();
  affinityMemory.set(state, { version: state.dataVersion, entries });
  return entries;
}

function affinityPrompt(path: string) {
  return decodeURIComponent(path.split("/").at(-1) ?? "demo-conversation");
}

function affinityMutationPath(path: string) {
  return path.replace(/\/(?:fallback|reset)$/, "");
}

function affinityIdentity(path: string) {
  const downstream = path.split("/")[2] ?? "demo-downstream";
  return { downstream_key_id: downstream };
}

function affinityBinding(
  upstream: DemoState["upstreams"][number],
  model: DemoState["models"][number],
  source: "automatic" | "manual_seed",
  generation: number,
  ageMinutes: number,
) {
  return {
    resolved_model_id: model.model_id,
    requested_model: model.model_id,
    upstream_id: upstream.id,
    upstream_name: upstream.name,
    source,
    generation,
    created_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - ageMinutes * 60 * 1000).toISOString(),
    last_used_at: new Date(Date.now() - ageMinutes * 60 * 1000).toISOString(),
  };
}

/**
 * Every demo conversation gets a deterministic affinity shape so the drawer
 * exercises manual fallback, automatic exact, multi-model bindings and a fresh
 * conversation without making the list itself noisy. A fresh conversation
 * resolves to an empty snapshot, matching the management API.
 */
function defaultAffinityDetail(state: DemoState, path: string): DemoAffinityDetail | null {
  const prompt = affinityPrompt(path);
  const upstreams = state.upstreams.filter((upstream) => upstream.enabled);
  const models = state.models.filter((model) => model.enabled);
  if (upstreams.length === 0 || models.length === 0) return null;
  const suffix = Number(prompt.match(/(\d+)$/)?.[1] ?? prompt.length);
  const variant = ((suffix % 4) + 4) % 4;
  const identity = affinityIdentity(path);
  // The affinity key addresses the conversation, so a conversation with no
  // binding yet reads as epoch 0 with no fallback and no bindings rather than
  // as a missing resource.
  if (variant === 3) return { ...identity, epoch: 0, fallback: null, bindings: [] };
  // Rotate the upstream on a different phase than the variant, which follows
  // `suffix % 4`: a parity-based pick left one upstream with only the variants
  // that bind a single model, so its detail page read as empty.
  const target = upstreams[(Math.max(suffix, 1) + Math.floor(suffix / 4)) % upstreams.length];
  const epoch = 3 + (suffix % 5);
  if (variant === 0) {
    return {
      ...identity,
      epoch,
      fallback: {
        upstream_id: target.id,
        upstream_name: target.name,
        updated_at: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
      },
      bindings: [affinityBinding(target, models[0], "manual_seed", 2, 1)],
    };
  }
  if (variant === 1) {
    return {
      ...identity,
      epoch,
      fallback: null,
      bindings: [
        affinityBinding(target, models[Math.min(1, models.length - 1)], "automatic", 1, suffix),
      ],
    };
  }
  const bindings = models
    .slice(0, 2)
    .map((model, index) =>
      affinityBinding(target, model, "manual_seed", 2 + index, suffix + index),
    );
  return {
    ...identity,
    epoch,
    fallback: {
      upstream_id: target.id,
      upstream_name: target.name,
      updated_at: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
    },
    bindings,
  };
}

function affinityDetail(state: DemoState, path: string): DemoAffinityDetail | null {
  const memory = affinityMemoryFor(state);
  if (memory.has(path)) return memory.get(path) ?? null;
  return defaultAffinityDetail(state, path);
}

/** Rows generated per scoped-history request; wide enough to page with a cursor. */
const HISTORY_RECORDS = 2_400;

/**
 * Stored calls of the URL's affinity key. They come from the same generator as
 * the live tail, so a record that is both stored and live deduplicates by id.
 */
function conversationHistory(
  state: DemoState,
  path: string,
  limit: number,
  offset: number,
): { records: LiveRecord[]; next_cursor: string | null } {
  const downstream = decodeURIComponent(path.split("/")[2] ?? "");
  // The route path ends with `/requests`, and the affinity key is the segment
  // before it.
  const prompt = affinityPrompt(path.replace(/\/requests$/, ""));
  const records = demoLiveRecords(state, Date.now(), HISTORY_RECORDS, 0)
    .filter(
      (record) => record.downstream_key_id === downstream && record.prompt_cache_key === prompt,
    )
    .sort(
      (left, right) =>
        right.occurred_at.localeCompare(left.occurred_at) ||
        right.event_id.localeCompare(left.event_id),
    );
  return {
    records: records.slice(offset, offset + limit),
    next_cursor:
      offset + limit < records.length ? fixtureId("affinity-cursor", offset + limit) : null,
  };
}

function bindAffinity(state: DemoState, path: string, body: unknown) {
  const input = (body ?? {}) as { upstream_id?: string };
  const upstream = state.upstreams.find(
    (candidate) => candidate.id === input.upstream_id && candidate.enabled,
  );
  if (!upstream) return failure(422, "upstream_unavailable", "目标上游不存在或已禁用。");
  const normalized = affinityMutationPath(path);
  const current = affinityDetail(state, normalized);
  const identity = affinityIdentity(normalized);
  const epoch = (current?.epoch ?? 0) + 1;
  const now = new Date().toISOString();
  const detail: DemoAffinityDetail = {
    ...identity,
    epoch,
    fallback: { upstream_id: upstream.id, upstream_name: upstream.name, updated_at: now },
    // Manual bind only rebinds exact buckets that already exist. A fresh
    // conversation gets a fallback; it does not fabricate model bindings.
    bindings: (current?.bindings ?? []).map((binding) => ({
      ...binding,
      upstream_id: upstream.id,
      upstream_name: upstream.name,
      source: "manual_seed",
      generation: binding.generation + 1,
      updated_at: now,
    })),
  };
  const memory = affinityMemoryFor(state);
  memory.set(normalized, detail);
  return detail;
}

function clearAffinityFallback(state: DemoState, path: string) {
  const normalized = affinityMutationPath(path);
  const current = affinityDetail(state, normalized);
  const detail: DemoAffinityDetail = {
    ...(current ?? { ...affinityIdentity(normalized), epoch: 0, fallback: null, bindings: [] }),
    epoch: (current?.epoch ?? 0) + 1,
    fallback: null,
    bindings: (current?.bindings ?? []).map((binding) => ({
      ...binding,
      source: "automatic",
      updated_at: new Date().toISOString(),
    })),
  };
  const memory = affinityMemoryFor(state);
  memory.set(normalized, detail);
  return detail;
}

function resetAffinity(state: DemoState, path: string) {
  const normalized = affinityMutationPath(path);
  const current = affinityDetail(state, normalized);
  const detail = {
    ...affinityIdentity(normalized),
    epoch: (current?.epoch ?? 0) + 1,
    fallback: null,
    bindings: [],
  } satisfies DemoAffinityDetail;
  const memory = affinityMemoryFor(state);
  memory.set(normalized, detail);
  return detail;
}

export const affinityRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+\/requests$/,
    handler: (state, call) => {
      const limit = asNumber(call.url.searchParams.get("limit")) ?? 50;
      const offset =
        asNumber(call.url.searchParams.get("cursor")?.match(/-(\d+)$/)?.[1] ?? null) ?? 0;
      return json(conversationHistory(state, call.path, limit, offset));
    },
  },
  {
    method: "GET",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+$/,
    handler: (state, call) => {
      const detail = affinityDetail(state, call.path);
      return detail ? json(detail) : notFound("会话亲和");
    },
  },
  {
    method: "PUT",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+\/fallback$/,
    handler: (state, call) => {
      const detail = bindAffinity(state, call.path, call.body);
      return "bindings" in detail ? { response: json(detail), label: "绑定会话亲和" } : detail;
    },
  },
  {
    method: "DELETE",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+\/fallback$/,
    handler: (state, call) => {
      const detail = clearAffinityFallback(state, call.path);
      return detail
        ? { response: json(detail), label: "清除会话亲和 fallback" }
        : notFound("fallback");
    },
  },
  {
    method: "POST",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+\/reset$/,
    handler: (state, call) => ({
      response: json(resetAffinity(state, call.path)),
      label: "重置会话亲和",
    }),
  },
];
