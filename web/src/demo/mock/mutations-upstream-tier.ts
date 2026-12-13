import type { Upstream } from "../../features/upstreams/api";
import type { DemoState } from "./state-types";

/** Apply one binding tier write to the in-memory demo state. */
export function setBindingTier(
  state: DemoState,
  upstreamId: string,
  modelId: string,
  tier: Upstream["models"][number]["tier"],
): Upstream | undefined {
  const current = state.upstreams.find((upstream) => upstream.id === upstreamId);
  if (!current?.models.some((capability) => capability.model_id === modelId)) {
    return undefined;
  }
  const next: Upstream = {
    ...current,
    models: current.models.map((capability) =>
      capability.model_id === modelId ? { ...capability, tier } : capability,
    ),
    capabilities_revision: (current.capabilities_revision ?? 0) + 1,
    updated_at: new Date().toISOString(),
  };
  state.upstreams = state.upstreams.map((upstream) =>
    upstream.id === upstreamId ? next : upstream,
  );
  return next;
}
