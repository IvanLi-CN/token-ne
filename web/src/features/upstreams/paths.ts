export type UpstreamDetailTab = "conversations" | "models" | "records" | "route" | "settings";

export const upstreamDetailTabs: readonly UpstreamDetailTab[] = [
  "conversations",
  "models",
  "records",
  "route",
  "settings",
];

export function isUpstreamDetailTab(value: string | null | undefined): value is UpstreamDetailTab {
  return typeof value === "string" && (upstreamDetailTabs as readonly string[]).includes(value);
}

export function upstreamDetailPath(
  upstreamId: string,
  tab: UpstreamDetailTab = "conversations",
): string {
  return `/upstreams/${encodeURIComponent(upstreamId)}/${tab}`;
}

export type UpstreamDetailSource = "live" | "list";

export interface UpstreamDetailLocationState {
  upstreamDetailFrom: UpstreamDetailSource;
}

export const upstreamDetailSourceState = (
  from: UpstreamDetailSource,
): UpstreamDetailLocationState => ({
  upstreamDetailFrom: from,
});

/** Only a value this app wrote is accepted; anything else falls back to the list. */
export function upstreamDetailSource(state: unknown): UpstreamDetailSource {
  if (typeof state !== "object" || state === null) return "list";
  if (!("upstreamDetailFrom" in state)) return "list";
  const from = state.upstreamDetailFrom;
  return from === "live" || from === "list" ? from : "list";
}

export const upstreamLivePath = "/upstreams?presentation=live";
export const upstreamListPath = "/upstreams?presentation=list";
