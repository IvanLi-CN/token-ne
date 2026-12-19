// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { EgressProxy } from "./api";
import UpstreamDetailPage from "./detail";
import UpstreamsPage from "./page";

const timestamp = "2026-11-22T00:00:00Z";

const model = {
  model_id: "example",
  enabled: true,

  shutdown_date: null,
  billing: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
  created_at: timestamp,
  updated_at: timestamp,
};
const readyProxy: EgressProxy = {
  id: "egress-1",
  name: "Office SOCKS5",
  source: "manual",
  subscription_id: null,
  source_name: null,
  source_state: "active",
  last_seen_at: null,
  protocol: "socks5",
  server: "proxy.example.test",
  port: 1080,
  transport: { network: "tcp" },
  tls: { mode: "none" },
  enabled: true,
  effective_enabled: true,
  runtime_state: "ready",
  swap_phase: null,
  inbound_port: 15001,
  last_error: null,
  has_credentials: true,
  created_at: timestamp,
  updated_at: timestamp,
};
const degradedProxy: EgressProxy = {
  ...readyProxy,
  id: "egress-2",
  name: "Edge VLESS",
  protocol: "vless",
  server: "edge.example.test",
  port: 443,
  transport: { network: "ws", path: "/ray" },
  enabled: true,
  effective_enabled: false,
  runtime_state: "degraded",
  swap_phase: null,
  inbound_port: 15002,
  last_error: "对账未修复",
  updated_at: "2026-11-22T01:00:00Z",
};
const upstream = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://primary.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1111",
  enabled: true,
  egress_proxy_ids: [],
  egress_selection: "sticky",
  capabilities_revision: 4,
  models: [
    {
      upstream_model_id: "provider-example",
      model_id: "example",
      enabled: true,
    },
  ],
  created_at: timestamp,
  updated_at: timestamp,
};
const boundToDegraded = {
  ...upstream,
  id: "upstream-2",
  name: "Bound",
  egress_proxy_ids: ["egress-2"],
};

function response(body: unknown, status = 200) {
  return status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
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
type Handler = (url: string, init: RequestInit) => Response | undefined;
function mock(handler?: Handler) {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      handler?.(url, init) ??
        response(
          { error: { code: "not_found", message: "no fixture", request_id: "t", details: [] } },
          404,
        ),
    ),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
function base(overrides: { proxies?: EgressProxy[]; upstreams?: unknown[] } = {}): Handler {
  return (url) => {
    if (url === "/api/version") return response(version());
    if (url === "/api/models") return response({ data: [model] });
    if (url === "/api/upstreams")
      return response({ data: overrides.upstreams ?? [upstream, boundToDegraded] });
    if (url === "/api/egress-proxies")
      return response({ data: overrides.proxies ?? [readyProxy, degradedProxy] });
    return undefined;
  };
}
function mount() {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [
      { path: "/", Component: UpstreamsPage },
      { path: "/upstreams", Component: UpstreamsPage },
      { path: "/upstreams/new", Component: UpstreamsPage },
      { path: "/upstreams/:upstream_id", Component: UpstreamDetailPage },
      { path: "/upstreams/:upstream_id/:tab", Component: UpstreamDetailPage },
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
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("upstreams egress binding", () => {
  it("renders direct and unavailable bindings instead of falling back to direct", async () => {
    mock(base());
    mount();
    const list = await screen.findByRole("table", { name: "上游列表" });
    expect(within(list).getByText("直连")).toBeTruthy();
    expect(within(list).getByText("池 · Edge VLESS · 不可用")).toBeTruthy();
    expect(within(list).queryByText(/^池 · Edge VLESS$/)).toBeNull();
  });

  it("keeps only the binding selector and links to the system proxy page", async () => {
    mock(base());
    mount();
    await screen.findByRole("table", { name: "上游列表" });
    // 完整出站代理管理区域已离开 Upstreams。
    expect(screen.queryByRole("table", { name: "出站代理档案" })).toBeNull();
    expect(screen.queryByRole("button", { name: "创建出站代理档案" })).toBeNull();
    expect(screen.getByRole("link", { name: "出站代理" }).getAttribute("href")).toBe(
      "/system/proxy",
    );
    const [edit] = await screen.findAllByRole("button", { name: "详情" });
    fireEvent.click(edit);
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const page = document.querySelector(".upstream-editor-page-frame") as HTMLElement;
    expect(within(page).getByRole("combobox", { name: "出站代理池" })).toBeTruthy();
    const link = within(page).getByRole("link", { name: "系统 → 代理" });
    expect(link.getAttribute("href")).toBe("/system/proxy");
  });

  it("saves a selected unavailable profile and says so", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body));
        return response({ ...upstream, egress_proxy_ids: ["egress-2"] });
      }
      return base()(url, init);
    });
    mount();
    fireEvent.click((await screen.findAllByRole("button", { name: "详情" }))[0]);
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const page = document.querySelector(".upstream-editor-page-frame") as HTMLElement;
    const picker = within(page).getByRole("combobox", { name: "出站代理池" });
    expect(picker.textContent).toContain("直连");
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("option", { name: /Edge VLESS/ }));
    expect(
      await within(page).findByText(/成员 「Edge VLESS」 当前不可用（运行异常）/),
    ).toBeTruthy();
    fireEvent.click(within(page).getByRole("button", { name: "最久未用" }));
    fireEvent.click(within(page).getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(screen.queryByRole("table", { name: "上游列表" })).toBeNull();
    expect(body).toMatchObject({ egress_proxy_ids: ["egress-2"], egress_selection: "lru" });
  });

  it("saves a fixed upstream wire protocol", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body));
        return response({ ...upstream, wire_protocol: "openai_chat_completions" });
      }
      return base()(url, init);
    });
    mount();
    fireEvent.click((await screen.findAllByRole("button", { name: "详情" }))[0]);
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const page = document.querySelector(".upstream-editor-page-frame") as HTMLElement;
    const select = within(page).getByRole("combobox", { name: "上游线协议" });
    expect(select.textContent).toContain("沿用下游");
    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "OpenAI Chat Completions" }));
    fireEvent.click(within(page).getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(screen.queryByRole("table", { name: "上游列表" })).toBeNull();
    expect(body).toMatchObject({ wire_protocol: "openai_chat_completions" });
  });
});
