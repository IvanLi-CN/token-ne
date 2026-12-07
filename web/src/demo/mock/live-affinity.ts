import type {
  ConversationAffinity,
  LiveConversation,
  LiveRecord,
  LiveUpstreamCard,
} from "../../features/live/contract";
import type { DemoState } from "./state";

export interface DemoAffinityBinding {
  model: string;
  source: "exact" | "manual_seed";
  generation: number;
}

export interface DemoAffinityPlan {
  /** Seed of the conversation's shape: the trailing number of its cache key. */
  suffix: number;
  /** Enabled upstream the buckets point at; absent when nothing can bind. */
  target?: DemoState["upstreams"][number];
  fallback?: DemoState["upstreams"][number];
  bindings: DemoAffinityBinding[];
  /** 0 is "no epoch row": the conversation has nothing bound yet. */
  epoch: number;
}

/**
 * Deterministic affinity shape of one demo conversation. It is shared by the
 * working-set card and the affinity detail API so they cannot disagree about
 * which model a bucket names, which upstream owns it, or whether the
 * conversation has an epoch row at all (REQ-LIVE-010/027).
 */
export function demoAffinityPlan(state: DemoState, promptCacheKey: string): DemoAffinityPlan {
  const upstreams = state.upstreams.filter((upstream) => upstream.enabled);
  const catalogue = state.models.filter((model) => model.enabled).map((model) => model.model_id);
  const suffix = Number(promptCacheKey.match(/(\d+)$/)?.[1] ?? promptCacheKey.length);
  const variant = ((suffix % 4) + 4) % 4;
  if (upstreams.length === 0 || catalogue.length === 0) return { suffix, bindings: [], epoch: 0 };
  // Rotate the upstream on a different phase than the variant, which follows
  // `suffix % 4`: a parity-based pick left one upstream with only the variants
  // that bind a single model, so its detail page read as empty.
  const target = upstreams[(Math.max(suffix, 1) + Math.floor(suffix / 4)) % upstreams.length];
  // A conversation with no epoch row reads as epoch 0 with no fallback and no
  // bindings rather than as a missing resource.
  if (variant === 3) return { suffix, target, bindings: [], epoch: 0 };
  const manual = (model: string, index: number): DemoAffinityBinding => ({
    model,
    source: "manual_seed",
    generation: 2 + index,
  });
  const epoch = 3 + (suffix % 5);
  if (variant === 0)
    return { suffix, target, fallback: target, bindings: [manual(catalogue[0], 0)], epoch };
  if (variant === 1)
    return {
      suffix,
      target,
      bindings: [
        { model: catalogue[Math.min(1, catalogue.length - 1)], source: "exact", generation: 1 },
      ],
      epoch,
    };
  return {
    suffix,
    target,
    fallback: target,
    bindings: catalogue.slice(0, 2).map(manual),
    epoch,
  };
}

/**
 * The card's per-model summary of the same plan. The newest terminal event per
 * model only contributes an affinity switch: the binding decides the target,
 * and fallback/manual_seed are hard constraints (REQ-AFF-017).
 */
export function demoConversationAffinity(
  rows: LiveRecord[],
  state: DemoState,
): ConversationAffinity[] {
  const prompt = rows[0]?.prompt_cache_key ?? "";
  const models = [
    ...new Set(rows.map((row) => row.resolved_model ?? row.requested_model ?? "—")),
  ].sort();
  const plan = demoAffinityPlan(state, prompt);
  return models.map((model) => {
    const bound = plan.bindings.find((binding) => binding.model === model);
    const effective = bound ? plan.target : plan.fallback;
    const entry: ConversationAffinity = {
      model,
      effective_upstream_id: effective?.id ?? null,
      effective_upstream_name: effective?.name ?? null,
      source: bound ? bound.source : plan.fallback ? "fallback" : "fresh",
      generation: bound?.generation ?? null,
    };
    const newest = rows.find((row) => (row.resolved_model ?? row.requested_model) === model);
    // The attempt is looked up in the full catalogue: a failover destination is
    // often a disabled upstream, which the binding pool never contains.
    const attempt = state.upstreams.find((upstream) => upstream.id === newest?.upstream_id);
    const source = newest?.affinity_source;
    if (attempt && source === "fault_failover") {
      // The old target comes from the event, never from the replaced binding.
      const previous = state.upstreams.find(
        (upstream) => upstream.id === newest?.affinity_previous_upstream_id,
      );
      if (attempt.id !== effective?.id) {
        entry.switch = {
          from_upstream_id: previous?.id ?? null,
          from_upstream_name: previous?.name ?? null,
          to_upstream_id: attempt.id,
          to_upstream_name: attempt.name,
          reason: "fault_failover",
        };
      }
    } else if (attempt && source === "temporary_failover" && bound?.source === "exact") {
      // Only the automatic exact bucket can be temporarily overridden: fallback
      // and manual_seed are hard constraints and never produce a switch.
      if (attempt.id !== effective?.id) {
        entry.switch = {
          from_upstream_id: effective?.id ?? null,
          from_upstream_name: effective?.name ?? null,
          to_upstream_id: attempt.id,
          to_upstream_name: attempt.name,
          reason: "temporary_failover",
        };
      }
    }
    return entry;
  });
}

/**
 * Conversations whose effective target is this upstream for at least one model,
 * plus one `affinity_targets` row per (model, effective target) seen among them
 * (REQ-LIVE-025). A model whose effective target differs per conversation splits
 * into two rows, and a 待分配 model keeps a null target.
 */
export function withAffinityCounts(
  upstreams: LiveUpstreamCard[],
  conversations: LiveConversation[],
): LiveUpstreamCard[] {
  type Target = LiveUpstreamCard["affinity_targets"];
  const byUpstream = new Map<
    string,
    {
      conversations: Set<string>;
      models: Set<string>;
      targets: Map<string, { target: string | null; name: string | null; count: number }>;
    }
  >();
  for (const conversation of conversations) {
    for (const entry of conversation.affinity ?? []) {
      const id = entry.effective_upstream_id;
      if (!id) continue;
      const bucket = byUpstream.get(id) ?? {
        conversations: new Set<string>(),
        models: new Set<string>(),
        targets: new Map(),
      };
      bucket.conversations.add(conversation.key);
      for (const model of conversation.models) bucket.models.add(model);
      for (const member of conversation.affinity ?? []) {
        const key = `${member.model}|${member.effective_upstream_id ?? ""}`;
        const row = bucket.targets.get(key) ?? {
          target: member.effective_upstream_id ?? null,
          name: member.effective_upstream_name ?? null,
          count: 0,
        };
        row.count += 1;
        bucket.targets.set(key, row);
      }
      byUpstream.set(id, bucket);
    }
  }
  return upstreams.map((upstream) => {
    const bucket = byUpstream.get(upstream.id);
    const targets = [...(bucket?.targets ?? new Map()).entries()]
      .map(([key, row]) => {
        const [model] = key.split("|");
        return {
          model,
          effective_upstream_id: row.target,
          effective_upstream_name: row.name,
          conversation_count: row.count,
        };
      })
      .sort((left, right) =>
        left.model === right.model
          ? String(left.effective_upstream_id).localeCompare(String(right.effective_upstream_id))
          : left.model.localeCompare(right.model),
      );
    return {
      ...upstream,
      affinity_conversations: bucket?.conversations.size ?? 0,
      affinity_models: [...(bucket?.models ?? [])].sort(),
      affinity_targets: targets as Target,
    };
  });
}
