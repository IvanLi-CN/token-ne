import type { Upstream } from "../../features/upstreams/api";
import type { DemoState } from "./state-types";

export type BindingTierWrite =
  | { ok: true; upstream: Upstream }
  | { ok: false; status: 404 | 409; code: string; message: string };

/** Apply one binding tier write to the in-memory demo state. */
export function setBindingTier(
  state: DemoState,
  upstreamId: string,
  modelId: string,
  tier: Upstream["models"][number]["tier"],
  expected: number,
): BindingTierWrite {
  const current = state.upstreams.find((upstream) => upstream.id === upstreamId);
  if (!current?.models.some((capability) => capability.model_id === modelId)) {
    return { ok: false, status: 404, code: "not_found", message: "上游绑定不存在。" };
  }
  if (expected !== (current.capabilities_revision ?? 0)) {
    return { ok: false, status: 409, code: "conflict", message: "capabilities revision is stale" };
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
  return { ok: true, upstream: next };
}
