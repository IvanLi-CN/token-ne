import type { Upstream, UpstreamTier } from "./api";

export const tierLabels: Record<UpstreamTier, string> = {
  primary: "主力",
  standard: "普通",
  last_resort: "兜底",
  blocked: "禁入",
  disabled: "关闭",
};

export const tierTones: Record<UpstreamTier, "success" | "warning" | "error" | "neutral"> = {
  primary: "success",
  standard: "neutral",
  last_resort: "warning",
  blocked: "warning",
  disabled: "error",
};

export const tierOptions: { value: UpstreamTier; label: string }[] = [
  { value: "primary", label: "主力" },
  { value: "standard", label: "普通" },
  { value: "last_resort", label: "兜底" },
  { value: "blocked", label: "禁入" },
  { value: "disabled", label: "关闭" },
];

export function upstreamTier(upstream: Upstream): UpstreamTier {
  return upstream.tier ?? (upstream.enabled ? "standard" : "disabled");
}

/** A binding's effective tier: an explicit override wins, otherwise inherit. */
export function bindingTier(
  upstreamTierValue: UpstreamTier,
  override: UpstreamTier | null,
): UpstreamTier {
  return override ?? upstreamTierValue;
}

export function tierRoutable(tier: UpstreamTier): boolean {
  return tier === "primary" || tier === "standard" || tier === "last_resort";
}
