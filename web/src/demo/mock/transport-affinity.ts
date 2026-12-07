import type { LiveRecord } from "../../features/live/contract";
import { fixtureId, fixturePrefix } from "./fixture-kit";
import { type DemoAffinityMutation, demoAffinityPlan } from "./live-affinity";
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
 * conversation without making the list itself noisy. It is the *same* plan the
 * working-set card renders (`demoAffinityPlan`), so a card and this drawer can
 * never disagree about which model a bucket names, which upstream owns it, or
 * whether the conversation has an epoch row at all; the drawer only adds the
 * timestamps the card does not carry. A fresh conversation resolves to an
 * empty snapshot, matching the management API.
 */
function defaultAffinityDetail(state: DemoState, path: string): DemoAffinityDetail | null {
  const prompt = affinityPrompt(path);
  const upstreams = state.upstreams.filter((upstream) => upstream.enabled);
  const models = state.models.filter((model) => model.enabled);
  if (upstreams.length === 0 || models.length === 0) return null;
  const plan = demoAffinityPlan(state, prompt);
  const identity = affinityIdentity(path);
  const target = plan.target;
  // Bindings only exist when the plan has a target; without one the
  // conversation reads as the empty snapshot rather than a fabricated row.
  const bindings = target
    ? plan.bindings.flatMap((binding, index) => {
        const model = models.find((candidate) => candidate.model_id === binding.model);
        if (!model) return [];
        return [
          affinityBinding(
            target,
            model,
            binding.source === "manual_seed" ? "manual_seed" : "automatic",
            binding.generation,
            plan.suffix + index,
          ),
        ];
      })
    : [];
  return {
    ...identity,
    epoch: plan.epoch,
    fallback: plan.fallback
      ? {
          upstream_id: plan.fallback.id,
          upstream_name: plan.fallback.name,
          updated_at: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
        }
      : null,
    bindings,
  };
}

function affinityDetail(state: DemoState, path: string): DemoAffinityDetail | null {
  const memory = affinityMemoryFor(state);
  if (memory.has(path)) return memory.get(path) ?? null;
  return defaultAffinityDetail(state, path);
}

/** The API path of one conversation, encoded exactly like the drawer's fetch. */
function affinityDetailPath(downstreamKeyID: string, promptCacheKey: string): string {
  return `/affinity-bindings/${encodeURIComponent(downstreamKeyID)}/${encodeURIComponent(promptCacheKey)}`;
}

/**
 * The mutation a demo write left for one conversation, or `null` when the plan
 * still stands. The live frame overlays it so the card cannot show the target
 * the just-written epoch replaced.
 */
export function rememberedAffinity(
  state: DemoState,
  downstreamKeyID: string | null | undefined,
  promptCacheKey: string | null | undefined,
): DemoAffinityMutation | null {
  if (!downstreamKeyID || !promptCacheKey) return null;
  // Every other frame asks for the same memory, so an untouched demo must not
  // pay for building a path per conversation.
  const memory = affinityMemoryFor(state);
  if (memory.size === 0) return null;
  return memory.get(affinityDetailPath(downstreamKeyID, promptCacheKey)) ?? null;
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
    // `fixtureId` numbers from 1, so this string decodes to `offset + limit`;
    // minting `offset + limit` decoded one past the boundary and skipped a row.
    next_cursor:
      offset + limit < records.length ? fixtureId("affinity-cursor", offset + limit - 1) : null,
  };
}

/**
 * The 1-based `<prefix>-affinity-cursor-<n>` a page minted decodes to its next
 * offset, or to `null` for a cursor this endpoint never minted: restarting the
 * walk silently would drop or repeat rows.
 */
function cursorOffset(cursor: string | null): number | null {
  if (cursor === null || cursor === "") return 0;
  const prefix = `${fixturePrefix}-affinity-cursor-`;
  if (!cursor.startsWith(prefix)) return null;
  const raw = cursor.slice(prefix.length);
  return /^\d+$/.test(raw) ? Number(raw) : null;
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
      // The documented contract: only an unknown downstream key is a 404, an
      // existing key without records is an empty 200 page, and a cursor this
      // endpoint never minted is a 422 rather than a silent restart.
      const downstream = decodeURIComponent(call.path.split("/")[2] ?? "");
      if (!state.keys.some((key) => key.id === downstream)) return notFound("下游 Key");
      const offset = cursorOffset(call.url.searchParams.get("cursor"));
      if (offset === null) {
        return failure(422, "validation_failed", "游标不是本接口签发的不透明游标。", [
          { path: "cursor", reason: "must be a cursor returned by this endpoint" },
        ]);
      }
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
