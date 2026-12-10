import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";

export const queryKeys = {
  session: ["auth", "me"] as const,
  authConfig: ["auth", "config"] as const,
  authSettings: ["settings", "auth"] as const,
  generalSettings: ["settings", "general"] as const,
  upstreamEgress: ["settings", "upstream-egress"] as const,
  features: ["features"] as const,
  version: ["system", "version"] as const,
  overview: (filters: object = {}) => ["overview", filters] as const,
  stats: (filters: object = {}) => ["stats", filters] as const,
  usageSources: ["usage", "sources"] as const,
  requests: (filters: object = {}) => ["requests", filters] as const,
  request: (id: string) => ["requests", "detail", id] as const,
  modelAttributionCorrections: (filters: object = {}) =>
    ["usage", "model-attribution-corrections", filters] as const,
  modelAttributionCorrection: (id: string) =>
    ["usage", "model-attribution-corrections", "detail", id] as const,
  conversationAffinity: (downstream: string, prompt: string) =>
    ["live", "affinity", downstream, prompt] as const,
  models: ["models"] as const,
  upstreamProviders: ["upstream-providers"] as const,
  upstreams: ["upstreams"] as const,
  upstreamName: (id: string) => ["upstreams", "name", id] as const,
  upstreamsTrash: ["upstreams", "trash"] as const,
  upstreamsIncludingArchived: ["upstreams", "including-archived"] as const,
  egressProxies: ["egress-proxies"] as const,
  proxySubscriptions: ["proxy-subscriptions"] as const,
  proxySubscriptionURL: (id: string) => ["proxy-subscription-url", id] as const,
  planTasks: ["plan-tasks"] as const,
  scheduledTasks: ["scheduled-tasks"] as const,
  scheduledTaskRuns: (key: string) => ["scheduled-tasks", key, "runs"] as const,
  scheduledTaskRunsAll: ["scheduled-task-runs"] as const,
  modelRoutes: ["model-routes"] as const,
  catalog: (upstreamId: string) => ["upstreams", upstreamId, "catalog"] as const,
  upstreamPolicy: (upstreamId: string) => ["upstreams", upstreamId, "policy"] as const,
  prices: ["prices"] as const,
  recalcBatches: ["pricing-recalc-batches"] as const,
  priceSources: ["price-sources"] as const,
  priceSourceCatalog: (sourceId: string, q: string, vendor: string) =>
    ["price-source-catalog", sourceId, q, vendor] as const,
  priceSnapshotState: ["price-snapshots"] as const,
  priceSnapshotUpdates: (snapshotId: string) => ["price-snapshots", snapshotId, "updates"] as const,

  keys: ["downstream-keys"] as const,
  systemAPIKeys: ["system-api-keys"] as const,
  cores: ["cores"] as const,
  dataPlane: ["cores", "data-plane"] as const,
};
export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 1,
      },
      mutations: { retry: false },
    },
  });
}
export const queryClient = createQueryClient();
