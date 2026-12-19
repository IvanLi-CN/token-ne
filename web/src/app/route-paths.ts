/**
 * Every path the production router answers, as data.
 *
 * `router.tsx` owns the route tree and pulls in the whole page graph, so the
 * static host's build step cannot import it. This list is the runtime-free
 * projection of that tree; `router.test.tsx` asserts the two agree, which is
 * what keeps this from drifting into a second source of truth.
 */
export const deployedRoutePaths = [
  "/",
  "/login",
  "/live",
  "/live/sessions",
  "/live/records",
  "/live/analytics",
  "/live/operations",
  "/live/conversations/:downstream_key_id/:prompt_cache_key",
  "/live/upstreams/:upstream_id",
  "/stats",
  "/requests",
  "/models",
  "/upstreams",
  "/upstreams/trash",
  "/upstreams/new",
  "/upstreams/:upstream_id/edit",
  "/upstreams/:upstream_id",
  "/upstreams/:upstream_id/:tab",
  "/upstreams/hub-handoff/new",
  "/upstreams/hub-handoff/:upstream_id/edit",
  "/prices",
  "/price-sync",
  "/keys",
  "/system",
  "/system/models",
  "/system/models/:model_id/edit",
  "/system/prices",
  "/system/cores",
  "/system/cores/deployments",
  "/system/access-keys",
  "/system/api-keys",
  "/system/downstream-keys",
  "/system/proxy",
  "/system/proxy/subscriptions/new",
  "/system/proxy/subscriptions/:subscription_id/edit",
  "/system/proxy/egress/new",
  "/system/proxy/egress/:proxy_id/edit",
  "/system/proxy/import",
  "/system/tasks",
  "/system/tasks/recalc/:batch_id",
  "/system/features",
  "/system/settings",
] as const;

/**
 * Destinations a post-login redirect may point at. `/login` is excluded: it is
 * a route, but never a place to return to.
 */
export const returnPaths = deployedRoutePaths.filter((path) => path !== "/login");
