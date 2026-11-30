// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../lib/query-client";
import { AppProviders } from "./providers";
import { routes } from "./router";

const timestamp = "2026-11-22T00:00:00Z";
const admin = { id: "admin-1", username: "operator" };
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
function version() {
  return {
    version: "9.9.9",
    commit: "abcdef1234567",
    built_at: timestamp,
  };
}
const model = {
  model_id: "example",
  enabled: true,
  shutdown_date: null,
  billing: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
  billing_state: {
    source: "manual",
    source_id: null,
    locked: false,
    price_revision_id: "rev-global-0001",
    revision_created_at: timestamp,
    updated_at: timestamp,
  },
  created_at: timestamp,
  updated_at: timestamp,
};
function install() {
  const fetch = vi.fn((url: string) => {
    if (url === "/api/auth/me") return Promise.resolve(response(admin));
    if (url === "/api/version") return Promise.resolve(response(version()));
    if (url === "/api/features")
      return Promise.resolve(
        response({
          data: [
            {
              key: "prices.sync",
              name: "价格同步",
              description: "价格同步",
              enabled: true,
              source: "database",
              revision: 1,
              default_enabled: false,
              local_surface: "/prices",
            },
          ],
        }),
      );
    if (url === "/api/models") return Promise.resolve(response({ data: [model] }));
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    if (url === "/api/prices") return Promise.resolve(response({ data: [] }));
    if (url === "/api/price-sources") return Promise.resolve(response({ data: [] }));
    if (url.startsWith("/api/price-sources/"))
      return Promise.resolve(
        response({ source_id: "builtin", fetched_at: timestamp, vendors: [], data: [] }),
      );
    if (url === "/api/model-routes") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({ data: [] }));
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
function mount() {
  const router = createMemoryRouter(routes, { initialEntries: ["/models"] });
  render(
    <AppProviders client={createQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("model navigation", () => {
  it("puts Models and Prices in the main navigation", async () => {
    install();
    const router = mount();
    await screen.findByRole("heading", { name: "Models" });
    fireEvent.click(await screen.findByRole("link", { name: "Prices" }));
    expect(await screen.findByRole("heading", { name: "Prices" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/prices");
  });

  it("keeps the Prices entry available without a deployment switch", async () => {
    install();
    mount();
    await screen.findByRole("heading", { name: "Models" });
    expect(screen.getByRole("link", { name: "Prices" })).toBeTruthy();
  });
});
