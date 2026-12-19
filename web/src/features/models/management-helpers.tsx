import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";
import { UpstreamEditRedirect } from "../../app/legacy-redirects";
import { createQueryClient } from "../../lib/query-client";
import UpstreamDetailPage from "../upstreams/detail";
import UpstreamsPage from "../upstreams/page";

/** `fetch` as the component sees it, written against plain strings. */
// `fetch` is declared three times in tsconfig's libs, so assignment needs a direct cast.
export type Handler = (url: string, init?: RequestInit) => Promise<Response | undefined>;
export const setFetch = (fetch: Handler) => {
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
};

export const model = {
  model_id: "example",
  enabled: true,
  shutdown_date: null,
  billing: { input_usd_per_mtok: null, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
  created_at: "2026-11-22T00:00:00Z",
  updated_at: "2026-11-22T00:00:00Z",
};
export const upstream = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://example.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1234",
  enabled: true,
  tier: "standard",
  egress_proxy_ids: [],
  egress_selection: "sticky",
  capabilities_revision: 1,
  models: [{ upstream_model_id: model.model_id, model_id: model.model_id, tier: null }],
  created_at: model.created_at,
  updated_at: model.updated_at,
};
export const key = {
  id: "key-1",
  name: "Application",
  key_prefix: "tn_123",
  enabled: true,
  allowed_models: [],
  max_inflight: 64,
  created_at: model.created_at,
  last_used_at: null,
};
export function response(body: unknown, status = 200) {
  return status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
}
export function mock(
  handler?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
) {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      handler?.(url, init) ??
        (url.endsWith("/model-policy")
          ? response({
              upstream_id: url.split("/")[3],
              default_action: "allow",
              allow_patterns: [],
              deny_patterns: [],
            })
          : init.method === "POST" || init.method === "PUT" || init.method === "DELETE"
            ? response(upstream, init.method === "POST" ? 201 : 200)
            : url === "/api/egress-proxies"
              ? response({ data: [] })
              : response({
                  data:
                    url === "/api/models"
                      ? [model]
                      : url === "/api/upstreams"
                        ? [upstream]
                        : url === "/api/model-routes"
                          ? []
                          : [key],
                })),
    ),
  );
  setFetch(fetch);
  return fetch;
}
/** Minimal stub for the editor's model-options query, assigned before mount. */
export function modelFetch() {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      (init.method ?? "GET") === "GET" &&
        !url.endsWith("/model-policy") &&
        !url.endsWith("/models/fetch")
        ? response({
            data:
              url === "/api/models"
                ? [model]
                : url === "/api/upstreams"
                  ? [upstream]
                  : url === "/api/model-routes"
                    ? []
                    : [],
          })
        : (undefined as unknown as Response),
    ),
  );
  setFetch(fetch);
  return fetch;
}
export function mount(Page: ComponentType) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  // One query function per page: a resolving fetch with an unknown URL would
  // otherwise leave the editor without models and freeze its spinner.
  const router = createMemoryRouter(
    [
      { path: "/", Component: Page },
      { path: "/upstreams", Component: Page },
      { path: "/upstreams/new", Component: Page },
      { path: "/upstreams/:upstream_id/edit", Component: UpstreamEditRedirect },
      { path: "/upstreams/:upstream_id", Component: UpstreamDetailPage },
      { path: "/upstreams/:upstream_id/:tab", Component: UpstreamDetailPage },
      { path: "/other", element: <h1>Other</h1> },
    ],
    { initialEntries: ["/"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}
export async function openUpstreamPicker(region: HTMLElement) {
  const trigger = within(region).getByRole("combobox", { name: "上游模型 ID" });
  fireEvent.click(trigger);
  const search = await screen.findByRole("searchbox", { name: "搜索上游模型 ID" });
  return { trigger, search };
}
export function mountUpstreams(path = "/upstreams", state?: unknown) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  // The list and create/edit pages are separate routes; the matched path owns
  // which editor state renders.
  const router = createMemoryRouter(
    [
      { path: "/upstreams", Component: UpstreamsPage },
      { path: "/upstreams/new", Component: UpstreamsPage },
      { path: "/upstreams/:upstream_id/edit", Component: UpstreamEditRedirect },
      { path: "/upstreams/:upstream_id", Component: UpstreamDetailPage },
      { path: "/upstreams/:upstream_id/:tab", Component: UpstreamDetailPage },
      { path: "/other", element: <h1>Other</h1> },
    ],
    { initialEntries: [{ pathname: path, state }] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}
