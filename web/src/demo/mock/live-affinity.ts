import type {
  ConversationAffinity,
  LiveActivePayload,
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
 * The fallback and bindings a demo write (bind / clear / reset) left for one
 * conversation. `transport-affinity.ts` owns that memory; the live frame reads
 * it through the same key, so the card, the frame and the API read one state.
 */
export interface DemoAffinityMutation {
  epoch: number;
  fallback: { upstream_id: string; upstream_name: string } | null;
  bindings: Array<{
    resolved_model_id: string;
    requested_model?: string;
    upstream_id: string;
    upstream_name: string;
    source: "automatic" | "manual_seed";
    generation: number;
  }>;
}

/** One model's bucket: the plan's, or the one a demo write replaced it with. */
interface DemoAffinityBucket {
  upstream_id: string | null;
  upstream_name: string | null;
  source: "exact" | "manual_seed";
  generation: number | null;
}

/**
 * The card's per-model summary of the same plan, or of the remembered mutation
 * when a demo write superseded it. The newest terminal event per model only
 * contributes an affinity switch: the binding decides the target, and
 * fallback/manual_seed are hard constraints (REQ-AFF-017).
 */
export function demoConversationAffinity(
  rows: LiveRecord[],
  state: DemoState,
  mutation?: DemoAffinityMutation | null,
  activeRows: LiveActivePayload["records"] = [],
): ConversationAffinity[] {
  const prompt = rows[0]?.prompt_cache_key ?? activeRows[0]?.prompt_cache_key ?? "";
  const models = [
    ...new Set(
      [...rows, ...activeRows].map((row) => row.resolved_model ?? row.requested_model ?? "—"),
    ),
  ].sort();
  const plan = demoAffinityPlan(state, prompt);
  // A demo write repoints every binding it kept and replaces the fallback; the
  // source decides whether the bucket is still automatic.
  const bucketOf = (model: string): DemoAffinityBucket | null => {
    if (mutation) {
      const written = mutation.bindings.find(
        (binding) => binding.resolved_model_id === model || binding.requested_model === model,
      );
      return written
        ? {
            upstream_id: written.upstream_id,
            upstream_name: written.upstream_name,
            source: written.source === "manual_seed" ? "manual_seed" : "exact",
            generation: written.generation,
          }
        : null;
    }
    const planned = plan.bindings.find((binding) => binding.model === model);
    return planned
      ? {
          upstream_id: plan.target?.id ?? null,
          upstream_name: plan.target?.name ?? null,
          source: planned.source,
          generation: planned.generation,
        }
      : null;
  };
  const fallback = mutation
    ? mutation.fallback
    : plan.fallback
      ? { upstream_id: plan.fallback.id, upstream_name: plan.fallback.name }
      : null;
  return models.map((model) => {
    const bound = bucketOf(model);
    const entry: ConversationAffinity = {
      model,
      effective_upstream_id: (bound ?? fallback)?.upstream_id ?? null,
      effective_upstream_name: (bound ?? fallback)?.upstream_name ?? null,
      source: bound ? bound.source : fallback ? "fallback" : "fresh",
      generation: bound?.generation ?? null,
    };
    const newest = rows.find((row) => (row.resolved_model ?? row.requested_model) === model);
    // The attempt is looked up in the full catalogue: a failover destination is
    // often a disabled upstream, which the binding pool never contains.
    const attempt = state.upstreams.find((upstream) => upstream.id === newest?.upstream_id);
    const source = newest?.affinity_source;
    // A switch is a deviation from a binding, so a manual seed and a fallback —
    // hard constraints — never report one, while a conversation whose binding
    // is gone reports the fault takeover (REQ-AFF-017).
    if (attempt && entry.source !== "manual_seed" && entry.source !== "fallback") {
      if (source === "fault_failover" && bound?.upstream_id !== attempt.id) {
        // The old target comes from the event, never from the replaced binding.
        const previous = state.upstreams.find(
          (upstream) => upstream.id === newest?.affinity_previous_upstream_id,
        );
        entry.switch = {
          from_upstream_id: previous?.id ?? null,
          from_upstream_name: previous?.name ?? null,
          to_upstream_id: attempt.id,
          to_upstream_name: attempt.name,
          reason: "fault_failover",
        };
      } else if (source === "temporary_failover" && bound && bound.upstream_id !== attempt.id) {
        // Only a standing automatic bucket can be temporarily overridden, and
        // only an attempt that left it is a deviation.
        entry.switch = {
          from_upstream_id: bound.upstream_id,
          from_upstream_name: bound.upstream_name,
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
    const affinity = conversation.affinity ?? [];
    // One count per upstream, however many of the conversation's models resolve
    // to it: counting per affinity entry reported a conversation with two
    // models on one target twice, exactly what the server's `upstreamCounts`
    // deduplicates.
    const targets = new Set<string>();
    for (const entry of affinity) {
      if (entry.effective_upstream_id) targets.add(entry.effective_upstream_id);
    }
    for (const id of targets) {
      const bucket = byUpstream.get(id) ?? {
        conversations: new Set<string>(),
        models: new Set<string>(),
        targets: new Map(),
      };
      bucket.conversations.add(conversation.key);
      // A counted conversation contributes a row for every model it has,
      // including the ones targeting another upstream, as the server does.
      for (const member of affinity) {
        bucket.models.add(member.model);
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
