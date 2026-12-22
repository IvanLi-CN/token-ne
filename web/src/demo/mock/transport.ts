import { recordMutation } from "./mutations";
import type { DemoState } from "./state-types";
import { affinityRoutes } from "./transport-affinity";
import { parseBody, type Route, unmapped } from "./transport-http";
import { authRoutes } from "./transport-routes-auth";
import { conversationRoutes } from "./transport-routes-conversations";
import { coreRoutes } from "./transport-routes-cores";
import { ledgerRoutes } from "./transport-routes-ledgers";
import { modelRoutes } from "./transport-routes-models";
import { pricingRoutes } from "./transport-routes-pricing";
import { routeTraceRoutes } from "./transport-routes-route-trace";
import { taskRoutes } from "./transport-routes-tasks";
import { usageRoutes } from "./transport-routes-usage";

const routes: Route[] = [
  ...affinityRoutes,
  ...authRoutes,
  ...conversationRoutes,
  ...usageRoutes,
  ...modelRoutes,
  ...ledgerRoutes,
  ...pricingRoutes,
  ...routeTraceRoutes,
  ...taskRoutes,
  ...coreRoutes,
];

/**
 * Install the mock transport. Must run before `createRoot().render()` so the
 * production `sessionLoader` already sees the demo identity (REQ-DEMO-002).
 * `/api/*` never falls through: an unmodelled call fails loudly.
 */
export function installMockTransport(state: DemoState, onMutation?: () => void): () => void {
  const original = window.fetch;
  const mock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, window.location.origin);
    if (!url.pathname.startsWith("/api/")) return original(input, init);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const path = url.pathname.slice("/api".length);
    // The `slow` network toggle only delays the mock; nothing leaves the page.
    if (state.share.network === "slow") await new Promise((resolve) => setTimeout(resolve, 400));
    const route = routes.find((entry) => entry.method === method && entry.pattern.test(path));
    if (!route) return unmapped(path, method);
    if (route.delayMs) await new Promise((resolve) => setTimeout(resolve, route.delayMs));
    const result = route.handler(state, { method, path, url, body: parseBody(init) });
    if (result instanceof Response) return result;
    if (method !== "GET") {
      recordMutation(state, method, `/api${path}`, result.label);
      // Let the Inspector re-render and refresh the production queries.
      onMutation?.();
    }
    return result.response;
  };
  window.fetch = mock as typeof window.fetch;
  return () => {
    if (window.fetch === (mock as typeof window.fetch)) window.fetch = original;
  };
}
