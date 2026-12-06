// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
              local_surface: "/system/models#prices",
            },
          ],
        }),
      );
    if (url === "/api/models") return Promise.resolve(response({ data: [model] }));
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    if (url === "/api/prices") return Promise.resolve(response({ data: [] }));
    if (url === "/api/price-sources") return Promise.resolve(response({ data: [] }));
    if (url === "/api/price-snapshots")
      return Promise.resolve(
        response({ snapshot: null, candidate_count: 0, retained: 0, reminder: false }),
      );
    if (url.startsWith("/api/price-sources/"))
      return Promise.resolve(
        response({
          source_id: "builtin",
          fetched_at: timestamp,
          vendors: [],
          data: [],
        }),
      );
    if (url === "/api/model-routes") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({ data: [] }));
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
function mount() {
  const router = createMemoryRouter(routes, { initialEntries: ["/system/models"] });
  render(
    <AppProviders client={createQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}
Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
  configurable: true,
  value: vi.fn(),
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("model navigation", () => {
  it("keeps model configuration under the system tree", async () => {
    install();
    const router = mount();
    await screen.findByRole("heading", { name: "模型" });
    const main = screen.getByRole("navigation", { name: "主导航" });
    expect(within(main).queryByRole("link", { name: "Models" })).toBeNull();
    expect(within(main).queryByRole("link", { name: "Prices" })).toBeNull();
    const tree = screen.getByRole("navigation", { name: "系统子导航" });
    expect(within(tree).getByRole("link", { name: "模型" })).toBeTruthy();
    fireEvent.click(within(tree).getByRole("link", { name: "价格" }));
    await waitFor(() => expect(router.state.location.hash).toBe("#prices"));
    expect(router.state.location.pathname).toBe("/system/models");
  });

  it("keeps the price section available without a deployment switch", async () => {
    install();
    mount();
    await screen.findByRole("heading", { name: "模型" });
    expect(await screen.findByRole("heading", { name: "价格源" })).toBeTruthy();
  });

  it("redirects the old model and price paths into the system page", async () => {
    install();
    const router = createMemoryRouter(routes, { initialEntries: ["/models"] });
    render(
      <AppProviders client={createQueryClient()}>
        <RouterProvider router={router} />
      </AppProviders>,
    );
    await screen.findByRole("heading", { name: "模型" });
    expect(router.state.location.pathname).toBe("/system/models");
    await router.navigate("/prices");
    await waitFor(() => expect(router.state.location.hash).toBe("#prices"));
    expect(router.state.location.pathname).toBe("/system/models");
  });

  it("places 代理 between Cores and 功能 and routes to the proxy page", async () => {
    install();
    const router = mount();
    await screen.findByRole("heading", { name: "模型" });
    const tree = screen.getByRole("navigation", { name: "系统子导航" });
    const labels = within(tree)
      .getAllByRole("link")
      .map((link) => link.textContent);
    const proxyIndex = labels.indexOf("代理");
    expect(labels.indexOf("Cores")).toBeLessThan(proxyIndex);
    expect(proxyIndex).toBeLessThan(labels.indexOf("计划任务"));
    expect(labels.indexOf("计划任务")).toBeLessThan(labels.indexOf("功能"));
    expect(within(tree).getByRole("link", { name: "订阅" }).getAttribute("href")).toBe(
      "/system/proxy#subscriptions",
    );
    expect(within(tree).getByRole("link", { name: "添加的代理" }).getAttribute("href")).toBe(
      "/system/proxy#profiles",
    );
    expect(within(tree).getByRole("link", { name: "全部代理" }).getAttribute("href")).toBe(
      "/system/proxy#inventory",
    );
    fireEvent.click(within(tree).getByRole("link", { name: "代理" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/system/proxy"));
    expect(await screen.findByRole("heading", { name: "代理" })).toBeTruthy();
  });

  it("marks the subscription tree item active for the anchor and editor routes", async () => {
    install();
    const router = mount();
    await screen.findByRole("heading", { name: "模型" });
    const tree = screen.getByRole("navigation", { name: "系统子导航" });
    const subscriptionLink = within(tree).getByRole("link", { name: "订阅" });
    await router.navigate("/system/proxy#subscriptions");
    await screen.findByRole("heading", { name: "代理" });
    await waitFor(() => expect(subscriptionLink.getAttribute("aria-current")).toBe("location"));
    await router.navigate("/system/proxy/subscriptions/new");
    await screen.findByRole("heading", { name: "新增代理订阅" });
    await waitFor(() => expect(subscriptionLink.getAttribute("aria-current")).toBe("location"));
    await router.navigate("/system/models");
    await screen.findByRole("heading", { name: "模型" });
    expect(subscriptionLink.getAttribute("aria-current")).toBeNull();
    await router.navigate("/system/proxy/subscriptions/new/");
    await screen.findByRole("heading", { name: "新增代理订阅" });
    await waitFor(() => expect(subscriptionLink.getAttribute("aria-current")).toBe("location"));
    fireEvent.click(screen.getByRole("button", { name: "打开导航菜单" }));
    const drawer = await screen.findByRole("dialog", { name: "token-ne" });
    expect(within(drawer).getByRole("link", { name: "订阅" }).getAttribute("aria-current")).toBe(
      "location",
    );
  });
});
