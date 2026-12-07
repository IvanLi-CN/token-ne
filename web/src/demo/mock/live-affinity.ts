import type {
  ConversationAffinity,
  LiveConversation,
  LiveRecord,
  LiveUpstreamCard,
} from "../../features/live/contract";
import type { DemoState } from "./state";

/**
 * the card and the affinity drawer must agree, so both derive the same
 * deterministic shape from the conversation's trailing number; the switch comes
 * from the newest record's affinity source, the way the hub derives it from
 * terminal events.
 */
export function demoConversationAffinity(
  rows: LiveRecord[],
  state: DemoState,
): ConversationAffinity[] {
  const prompt = rows[0]?.prompt_cache_key ?? "";
  const suffix = Number(prompt.match(/(\d+)$/)?.[1] ?? prompt.length);
  const variant = ((suffix % 4) + 4) % 4;
  const models = [
    ...new Set(rows.map((row) => row.resolved_model ?? row.requested_model ?? "—")),
  ].sort();
  const upstreams = state.upstreams.filter((upstream) => upstream.enabled);
  // Same phase as the drawer: rotating on the variant's own modulus would tie
  // each upstream to one variant class and leave half of them with no bindings.
  const target =
    upstreams.length > 0
      ? upstreams[(Math.max(suffix, 1) + Math.floor(suffix / 4)) % upstreams.length]
      : undefined;
  const fallback = variant === 1 || variant === 3 ? undefined : target;
  const bound = new Map<
    string,
    {
      upstream: DemoState["upstreams"][number];
      source: "exact" | "manual_seed";
      generation: number;
    }
  >();
  if (target) {
    if (variant === 0) {
      bound.set(models[0], { upstream: target, source: "manual_seed", generation: 2 });
    }
    if (variant === 1 && models.length > 1) {
      bound.set(models[1], { upstream: target, source: "exact", generation: 1 });
    }
    if (variant === 2) {
      models.slice(0, 2).forEach((model, index) => {
        bound.set(model, { upstream: target, source: "manual_seed", generation: 2 + index });
      });
    }
  }
  return models.map((model) => {
    const exact = bound.get(model);
    const effective = exact?.upstream ?? fallback;
    const entry: ConversationAffinity = {
      model,
      effective_upstream_id: effective?.id ?? null,
      effective_upstream_name: effective?.name ?? null,
      source: exact ? exact.source : fallback ? "fallback" : "fresh",
      generation: exact?.generation ?? null,
    };
    const newest = rows.find((row) => (row.resolved_model ?? row.requested_model) === model);
    const source = newest?.affinity_source;
    if (source === "temporary_failover" || source === "fault_failover") {
      const to = upstreams.find(
        (upstream) => upstream.id === (newest?.affinity_upstream_id ?? newest?.upstream_id),
      );
      if (to && to.id !== effective?.id) {
        entry.switch = {
          from_upstream_id: source === "fault_failover" ? null : (effective?.id ?? null),
          from_upstream_name: source === "fault_failover" ? null : (effective?.name ?? null),
          to_upstream_id: to.id,
          to_upstream_name: to.name,
          reason: source,
        };
      }
    }
    return entry;
  });
}

/** Conversations whose effective target is this upstream for at least one model. */
export function withAffinityCounts(
  upstreams: LiveUpstreamCard[],
  conversations: LiveConversation[],
): LiveUpstreamCard[] {
  const byUpstream = new Map<string, { conversations: Set<string>; models: Set<string> }>();
  for (const conversation of conversations) {
    for (const entry of conversation.affinity ?? []) {
      const id = entry.effective_upstream_id;
      if (!id) continue;
      const bucket = byUpstream.get(id) ?? {
        conversations: new Set<string>(),
        models: new Set<string>(),
      };
      bucket.conversations.add(conversation.key);
      for (const model of conversation.models) bucket.models.add(model);
      byUpstream.set(id, bucket);
    }
  }
  return upstreams.map((upstream) => {
    const bucket = byUpstream.get(upstream.id);
    return {
      ...upstream,
      affinity_conversations: bucket?.conversations.size ?? 0,
      affinity_models: [...(bucket?.models ?? [])].sort(),
    };
  });
}
