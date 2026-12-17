// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import SystemProxyPage from "../../pages/system/proxy";
import SystemProxyEgressPage from "../../pages/system/proxy/egress";
import SystemProxyImportPage from "../../pages/system/proxy/import";
import SystemProxySubscriptionPage from "../../pages/system/proxy/subscription";
import type { EgressProxy } from "../upstreams/api";
import type { ProxyImportView, ProxySubscription, ProxySubscriptionRun } from "./api";

const timestamp = "2026-11-22T00:00:00Z";
const fullURL = "https://xp.example.test/api/sub?token=secret";

function subscription(overrides: Partial<ProxySubscription> = {}): ProxySubscription {
  return {
    id: "subscription-1",
    name: "XP 主订阅",
    url: "https://xp.example.test/••••••",
    has_url: true,
    interval_seconds: 3600,
    cron_expression: "0 * * * *",
    enabled: true,
    last_refresh_at: timestamp,
    last_success_at: timestamp,
    last_error: null,
    consecutive_failures: 0,
    next_run_at: "2026-11-22T01:00:00Z",
    node_count: 3,
    created_at: timestamp,
    updated_at: timestamp,
    ...overrides,
  };
}

const manualProxy: EgressProxy = {
  id: "egress-manual",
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

const subscriptionProxy: EgressProxy = {
  id: "egress-sub",
  name: "XP 主订阅 / 东京 01",
  source: "subscription",
  subscription_id: "subscription-1",
  source_name: "东京 01",
  source_state: "active",
  last_seen_at: timestamp,
  protocol: "vless",
  server: "xp.example.test",
  port: 443,
  transport: { network: "xhttp", path: "/xhttp", mode: "auto" },
  tls: { mode: "reality", server_name: "xp.example.test" },
  enabled: false,
  effective_enabled: false,
  runtime_state: "disabled",
  swap_phase: null,
  inbound_port: null,
  last_error: null,
  has_credentials: true,
  created_at: timestamp,
  updated_at: timestamp,
};

const missingProxy: EgressProxy = {
  ...subscriptionProxy,
  id: "egress-missing",
  name: "XP 主订阅 / 大阪 03",
  source_name: "大阪 03",
  source_state: "missing",
  server: "osaka.example.test",
  enabled: false,
  updated_at: "2026-11-22T02:00:00Z",
};

const upstream = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://primary.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1111",
  enabled: true,
  egress_proxy_ids: ["egress-sub"],
  egress_selection: "sticky",
  capabilities_revision: 1,
  models: [],
  created_at: timestamp,
  updated_at: timestamp,
};

const refreshRun: ProxySubscriptionRun = {
  id: "run-1",
  task_key: "proxy.subscription.refresh",
  trigger: "scheduled",
  status: "succeeded",
  started_at: timestamp,
  finished_at: "2026-11-22T00:00:01.300Z",
  summary: { Discovered: 3, Added: 1, Updated: 2, Missing: 0, Rejected: 0 },
  error: null,
};

function previewView(): ProxyImportView {
  return {
    format: "raw",
    entries: [
      {
        line: 1,
        name: "demo-node",
        protocol: "vless",
        server: "demo.invalid",
        port: 443,
        has_credentials: true,
        status: "valid",
      },
      {
        line: 2,
        status: "invalid",
        code: "proxy_import_invalid_node",
        message: "无法识别的代理节点",
      },
    ],
  };
}

function response(body: unknown, status = 200) {
  return status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
}

type Handler = (
  url: string,
  init: RequestInit,
) => Response | undefined | Promise<Response | undefined>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function base(
  overrides: { subscriptions?: ProxySubscription[]; proxies?: EgressProxy[] } = {},
): Handler {
  return (url) => {
    if (url === "/api/proxy-subscriptions")
      return response({ data: overrides.subscriptions ?? [subscription()] });
    if (url === "/api/proxy-subscriptions/subscription-1/url") return response({ url: fullURL });
    if (url === "/api/egress-proxies")
      return response({
        data: overrides.proxies ?? [manualProxy, subscriptionProxy, missingProxy],
      });
    if (url === "/api/upstreams") return response({ data: [upstream] });
    if (url === "/api/upstreams?state=archived") return response({ data: [] });
    return undefined;
  };
}

function mock(handler?: Handler) {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      handler?.(url, init) ??
        base()(url, init) ??
        response(
          { error: { code: "not_found", message: "no fixture", request_id: "t", details: [] } },
          404,
        ),
    ),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function mount() {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [
      { path: "/system/proxy", Component: SystemProxyPage },
      { path: "/system/proxy/subscriptions/new", Component: SystemProxySubscriptionPage },
      {
        path: "/system/proxy/subscriptions/:subscription_id/edit",
        Component: SystemProxySubscriptionPage,
      },
      { path: "/system/proxy/egress/new", Component: SystemProxyEgressPage },
      { path: "/system/proxy/egress/:proxy_id/edit", Component: SystemProxyEgressPage },
      { path: "/system/proxy/import", Component: SystemProxyImportPage },
    ],
    {
      initialEntries: ["/system/proxy"],
    },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}

function choose(label: string, option: RegExp | string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: option }));
}

async function subscriptionRow(name: string) {
  const table = await screen.findByRole("table", { name: "代理订阅" });
  const row = within(table)
    .getAllByRole("row")
    .find((item) => item.textContent?.includes(name));
  if (!row) throw new Error(`subscription row ${name} missing`);
  return row;
}

async function profileRow(name: string) {
  const table = await screen.findByRole("table", { name: "全部代理" });
  const row = within(table)
    .getAllByRole("row")
    .find((item) => item.textContent?.includes(name));
  if (!row) throw new Error(`profile row ${name} missing`);
  return row;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("system proxy page", () => {
  it("renders the subscription and profile sections with masked URLs and source state", async () => {
    mock();
    mount();
    expect(await screen.findByRole("heading", { name: "代理" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "订阅" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "添加的代理" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "全部代理" })).toBeTruthy();
    const subscriptions = await screen.findByRole("table", { name: "代理订阅" });
    expect(within(subscriptions).getByText("XP 主订阅")).toBeTruthy();
    expect(within(subscriptions).getByText("https://xp.example.test/••••••")).toBeTruthy();
    expect(within(subscriptions).getByText("每小时")).toBeTruthy();
    expect(within(subscriptions).getByText("3")).toBeTruthy();

    const added = await screen.findByRole("table", { name: "添加的代理" });
    const profiles = await screen.findByRole("table", { name: "全部代理" });
    expect(within(added).getByText("Office SOCKS5")).toBeTruthy();
    expect(within(added).queryByText("XP 主订阅 / 东京 01")).toBeNull();
    expect(within(profiles).getByText("manual")).toBeTruthy();
    expect(within(profiles).getAllByText("subscription").length).toBeGreaterThan(1);
    expect(within(profiles).getByText("missing")).toBeTruthy();
    // 未分配端口的出站代理显示破折号。
    expect(within(await profileRow("XP 主订阅 / 东京 01")).getByText("—")).toBeTruthy();
    // 订阅节点绑定上游可见。
    expect(within(await profileRow("XP 主订阅 / 东京 01")).getByText("Primary")).toBeTruthy();
  });

  it("labels irreversible proxy removal as retirement", async () => {
    mock();
    mount();
    const manual = await profileRow("Office SOCKS5");
    expect(within(manual).getByRole("button", { name: "退役" })).toBeTruthy();
    expect(within(manual).queryByRole("button", { name: "删除" })).toBeNull();
    const missing = await profileRow("XP 主订阅 / 大阪 03");
    expect(within(missing).getByRole("button", { name: "退役" })).toBeTruthy();
    const subscriptions = await screen.findByRole("table", { name: "代理订阅" });
    const subRow = within(subscriptions)
      .getAllByRole("row")
      .find((row) => row.textContent?.includes("XP 主订阅"));
    if (!subRow) throw new Error("subscription row missing");
    expect(within(subRow).getByRole("button", { name: "退役" })).toBeTruthy();
  });

  it("shows archived upstream bindings and blocks missing-node retirement", async () => {
    mock((url) => {
      if (url !== "/api/upstreams?state=archived") return undefined;
      return response({
        data: [
          {
            ...upstream,
            id: "upstream-archived",
            name: "Archived",
            egress_proxy_ids: ["egress-missing"],
            archived_at: timestamp,
            archived_by: "admin",
            archive_reason: null,
            binding_count: 0,
            route_count: 0,
            price_override_count: 0,
            egress_proxy_names: ["XP 主订阅 / 大阪 03"],
            external_reference_count: 0,
          },
        ],
      });
    });
    mount();
    const row = await profileRow("XP 主订阅 / 大阪 03");
    expect(within(row).getByText("Archived（已归档）")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "退役" })).toBeNull();
  });

  it("reveals and copies the full subscription URL only on demand", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    mock();
    mount();
    const row = await subscriptionRow("XP 主订阅");
    expect(within(row).getByText("https://xp.example.test/••••••")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "查看 XP 主订阅 的完整订阅 URL" }));
    const input = (await screen.findByLabelText("完整订阅 URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe(fullURL));
    fireEvent.click(screen.getByRole("button", { name: "复制 XP 主订阅 的订阅 URL" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(fullURL));
  });

  it("does not reveal the full URL on hover", async () => {
    const fetch = mock();
    mount();
    const row = await subscriptionRow("XP 主订阅");
    const trigger = within(row).getByRole("button", {
      name: "查看 XP 主订阅 的完整订阅 URL",
    });
    fireEvent.pointerOver(trigger);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/url"))).toBe(false);
    expect(screen.queryByLabelText("完整订阅 URL")).toBeNull();
    fireEvent.focus(trigger);
    fireEvent.click(trigger);
    const input = (await screen.findByLabelText("完整订阅 URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe(fullURL));
  });

  it("closes the URL panel with Escape without reopening on focus restore", async () => {
    mock();
    mount();
    const row = await subscriptionRow("XP 主订阅");
    const trigger = within(row).getByRole("button", {
      name: "查看 XP 主订阅 的完整订阅 URL",
    });
    trigger.focus();
    const input = (await screen.findByLabelText("完整订阅 URL")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    await waitFor(() => expect(input.value).toBe(fullURL));
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("完整订阅 URL")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("filters the all-proxy inventory by source and keyword", async () => {
    mock();
    mount();
    expect(await screen.findByText("显示 3 / 3 个代理")).toBeTruthy();
    choose("来源", "XP 主订阅");
    expect(await screen.findByText("显示 2 / 3 个代理")).toBeTruthy();
    const all = await screen.findByRole("table", { name: "全部代理" });
    expect(within(all).getByText("XP 主订阅 / 东京 01")).toBeTruthy();
    expect(within(all).queryByText("Office SOCKS5")).toBeNull();
    fireEvent.change(screen.getByLabelText("搜索代理"), { target: { value: "大阪" } });
    expect(await screen.findByText("显示 1 / 3 个代理")).toBeTruthy();
    expect(
      within(await screen.findByRole("table", { name: "全部代理" })).getByText(
        "XP 主订阅 / 大阪 03",
      ),
    ).toBeTruthy();
  });

  it("creates a subscription and sends an explicitly cleared URL on edit", async () => {
    const bodies: Record<string, unknown>[] = [];
    mock((url, init) => {
      if (url === "/api/proxy-subscriptions" && init.method === "POST") {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return response(subscription({ ...body }), 201);
      }
      if (url === "/api/proxy-subscriptions/subscription-1" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return response(subscription({ ...body }));
      }
      return base()(url, init);
    });
    const { router } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "新增订阅" }));
    await screen.findByRole("heading", { name: "新增代理订阅" });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "XP 新订阅" } });
    fireEvent.change(screen.getByLabelText("订阅 URL"), {
      target: { value: "https://example.test/sub?token=secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存订阅" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/system/proxy"));
    expect(bodies[0]).toMatchObject({
      name: "XP 新订阅",
      url: "https://example.test/sub?token=secret",
      enabled: true,
    });
    expect(bodies[0]).not.toHaveProperty("cron_expression");

    const row = await subscriptionRow("XP 主订阅");
    fireEvent.click(within(row).getByRole("button", { name: "编辑" }));
    await screen.findByRole("heading", { name: "编辑代理订阅" });
    const urlInput = (await screen.findByLabelText("订阅 URL")) as HTMLInputElement;
    expect(urlInput.value).toBe("");
    expect(urlInput.type).toBe("password");
    fireEvent.focus(urlInput);
    expect(urlInput.type).toBe("text");
    expect(urlInput.value).toBe("");
    const nodes = await screen.findByRole("table", { name: "订阅节点" });
    expect(within(nodes).getByText("东京 01")).toBeTruthy();
    expect(within(nodes).getByText("大阪 03")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存订阅" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/system/proxy"));
    expect(bodies[1]).toMatchObject({
      name: "XP 主订阅",
      url: "",
    });
    expect(bodies[1]).not.toHaveProperty("cron_expression");
  });

  it("does not preload the full URL when editing", async () => {
    const fetch = mock();
    const { router } = mount();
    const row = await subscriptionRow("XP 主订阅");
    fireEvent.click(within(row).getByRole("button", { name: "编辑" }));
    await screen.findByRole("heading", { name: "编辑代理订阅" });
    const urlInput = (await screen.findByLabelText("订阅 URL")) as HTMLInputElement;
    expect(urlInput.value).toBe("");
    expect(urlInput.placeholder).toBe("留空保留原 URL");
    expect(
      fetch.mock.calls.some(
        ([url]) => String(url) === "/api/proxy-subscriptions/subscription-1/url",
      ),
    ).toBe(false);
    expect(router.state.location.pathname).toBe("/system/proxy/subscriptions/subscription-1/edit");
  });

  it("guards unsaved subscription edits on unload", async () => {
    mock();
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "新增订阅" }));
    await screen.findByRole("heading", { name: "新增代理订阅" });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "未保存的订阅" } });
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("validates a subscription URL and previews safe node summaries", async () => {
    let validated: unknown;
    mock((url, init) => {
      if (url === "/api/proxy-subscriptions/validate" && init.method === "POST") {
        validated = JSON.parse(String(init.body));
        return response(previewView());
      }
      return base()(url, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "新增订阅" }));
    await screen.findByRole("heading", { name: "新增代理订阅" });
    fireEvent.change(screen.getByLabelText("订阅 URL"), {
      target: { value: "https://example.test/sub?token=secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "验证并预览" }));
    expect(await screen.findByText(/格式 raw · 可解析节点 1 条/)).toBeTruthy();
    expect(validated).toEqual({ url: "https://example.test/sub?token=secret" });
    expect(screen.queryByText(/token=secret/)).toBeNull();
  });

  it("ignores a validation response after the URL changes", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    mock((url, init) => {
      if (url === "/api/proxy-subscriptions/validate" && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { url: string };
        return body.url.includes("first") ? first.promise : second.promise;
      }
      return base()(url, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "新增订阅" }));
    await screen.findByRole("heading", { name: "新增代理订阅" });
    const urlInput = screen.getByLabelText("订阅 URL");
    fireEvent.change(urlInput, { target: { value: "https://first.example.test/sub" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并预览" }));
    expect(await screen.findByRole("button", { name: "验证中…" })).toBeTruthy();
    fireEvent.change(urlInput, { target: { value: "https://second.example.test/sub" } });
    fireEvent.click(await screen.findByRole("button", { name: "验证并预览" }));
    first.resolve(
      response({
        format: "raw",
        entries: [{ line: 1, name: "stale-first-node", status: "valid" }],
      }),
    );
    await waitFor(() => expect(screen.queryByText(/stale-first-node/)).toBeNull());
    second.resolve(response(previewView()));
    expect(await screen.findByText(/demo-node/)).toBeTruthy();
    expect(screen.queryByText(/stale-first-node/)).toBeNull();
  });

  it("reports a validation result with no valid nodes", async () => {
    mock((url, init) => {
      if (url === "/api/proxy-subscriptions/validate" && init.method === "POST") {
        return response({
          format: "clash",
          entries: [
            { line: 1, status: "invalid", code: "proxy_import_invalid_node", message: "无法解析" },
          ],
        });
      }
      return base()(url, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "新增订阅" }));
    await screen.findByRole("heading", { name: "新增代理订阅" });
    fireEvent.change(screen.getByLabelText("订阅 URL"), {
      target: { value: "https://example.test/empty" },
    });
    fireEvent.click(screen.getByRole("button", { name: "验证并预览" }));
    expect(await screen.findByText("未解析到有效节点")).toBeTruthy();
  });

  it("refreshes a subscription now and reports the applied counts", async () => {
    let refreshed = false;
    mock((url, init) => {
      if (url === "/api/proxy-subscriptions/subscription-1/refresh" && init.method === "POST") {
        refreshed = true;
        return response({
          run: refreshRun,
          subscription: subscription(),
        });
      }
      return base()(url, init);
    });
    mount();
    const row = await subscriptionRow("XP 主订阅");
    fireEvent.click(within(row).getByRole("button", { name: "立即刷新" }));
    expect(await screen.findByText("刷新完成：新增 1 · 更新 2 · 缺失 0")).toBeTruthy();
    expect(refreshed).toBe(true);
  });

  it("edits only the local alias of a read-only subscription node", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/egress-proxies/egress-sub" && init.method === "PUT") {
        body = JSON.parse(String(init.body));
        return response({ ...subscriptionProxy, name: "东京 别名" });
      }
      return base()(url, init);
    });
    mount();
    const row = await profileRow("XP 主订阅 / 东京 01");
    expect(within(row).queryByRole("button", { name: "退役" })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "别名" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑本地别名" });
    // 连接字段只读：没有协议、服务器或端口的可编辑控件。
    expect(within(dialog).queryByRole("combobox", { name: "协议" })).toBeNull();
    expect((within(dialog).getByLabelText("服务器 / 端口") as HTMLInputElement).readOnly).toBe(
      true,
    );
    fireEvent.change(within(dialog).getByLabelText("本地显示名"), {
      target: { value: "东京 别名" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存别名" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(body).toMatchObject({
      name: "东京 别名",
      protocol: "vless",
      server: "xp.example.test",
      port: 443,
      enabled: false,
    });
    expect(body).not.toHaveProperty("transport");
    expect(body).not.toHaveProperty("tls");
    expect(body).not.toHaveProperty("credentials");
  });

  it("shows a missing badge without an enable action but enables a reappeared node", async () => {
    mock();
    mount();
    const missing = await profileRow("XP 主订阅 / 大阪 03");
    expect(within(missing).getByText("missing")).toBeTruthy();
    expect(within(missing).getByText("已从订阅移除，等待重新出现")).toBeTruthy();
    expect(within(missing).queryByRole("button", { name: "启用" })).toBeNull();
    expect(within(missing).getByText("等待重新出现")).toBeTruthy();

    const active = await profileRow("XP 主订阅 / 东京 01");
    expect(within(active).getByRole("button", { name: "启用" })).toBeTruthy();
  });

  it("previews then commits a batch import without showing credentials", async () => {
    const fetch = mock((url, init) => {
      if (url === "/api/proxy-imports/preview" && init.method === "POST")
        return response(previewView());
      if (url === "/api/proxy-imports" && init.method === "POST") {
        const committed = previewView();
        committed.entries[0] = {
          ...committed.entries[0],
          status: "invalid",
          code: "conflict",
          message: "name: an egress proxy with this name already exists",
        };
        return response({ ...committed, imported: 0, skipped: 0, rejected: 2 });
      }
      return base()(url, init);
    });
    const { router } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "粘贴导入节点" }));
    await screen.findByRole("heading", { name: "粘贴导入节点" });
    const secret = "demo-scene-secret-uuid";
    const content = `vless://${secret}@demo.invalid:443#demo-node\nsocks5://demo.invalid:1080#second-node\nnot a node`;
    fireEvent.change(screen.getByLabelText("粘贴代理节点内容"), {
      target: { value: content },
    });
    fireEvent.click(screen.getByRole("button", { name: "预览解析" }));
    const preview = await screen.findByRole("table", { name: "导入预览" });
    expect(within(preview).getByText("demo-node")).toBeTruthy();
    expect(within(preview).getByText("有效")).toBeTruthy();
    expect(within(preview).getByText("拒绝")).toBeTruthy();
    // 预览与结果永不回显 UUID 或完整链接。
    expect(within(preview).queryByText(new RegExp(secret))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "提交导入" }));
    expect(await screen.findByText(/新增 0 · 跳过 0 · 拒绝 2/)).toBeTruthy();
    expect(
      within(screen.getByRole("table", { name: "导入预览" })).getByText(
        /name: an egress proxy with this name already exists/,
      ),
    ).toBeTruthy();
    const committed = fetch.mock.calls.find(
      ([url, init]) => url === "/api/proxy-imports" && (init as RequestInit)?.method === "POST",
    );
    if (!committed) throw new Error("import commit was not sent");
    expect(JSON.parse(String((committed[1] as RequestInit).body))).toEqual({ content });
    expect(router.state.location.pathname).toBe("/system/proxy/import");
  });

  it("ignores a preview response after the pasted content changes", async () => {
    const first = deferred<Response>();
    let previewCalls = 0;
    const fetch = mock((url, init) => {
      if (url === "/api/proxy-imports/preview" && init.method === "POST") {
        previewCalls += 1;
        if (previewCalls === 1) return first.promise;
        return response(previewView());
      }
      if (url === "/api/proxy-imports" && init.method === "POST")
        return response({ ...previewView(), imported: 1, skipped: 0, rejected: 1 });
      return base()(url, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "粘贴导入节点" }));
    await screen.findByRole("heading", { name: "粘贴导入节点" });
    const textarea = screen.getByLabelText("粘贴代理节点内容");
    fireEvent.change(textarea, { target: { value: "first content" } });
    fireEvent.click(screen.getByRole("button", { name: "预览解析" }));
    fireEvent.change(textarea, { target: { value: "second content" } });
    first.resolve(
      response({
        format: "raw",
        entries: [{ line: 1, name: "stale-node", status: "valid" }],
      }),
    );
    await waitFor(() => expect(screen.queryByRole("table", { name: "导入预览" })).toBeNull());
    expect(screen.queryByText("stale-node")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "预览解析" }));
    const preview = await screen.findByRole("table", { name: "导入预览" });
    expect(within(preview).getByText("demo-node")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "提交导入" }));
    const committed = fetch.mock.calls.find(
      ([url, init]) => url === "/api/proxy-imports" && (init as RequestInit)?.method === "POST",
    );
    if (!committed) throw new Error("import commit was not sent");
    expect(JSON.parse(String((committed[1] as RequestInit).body))).toEqual({
      content: "second content",
    });
  });

  it("sends XHTTP mode and extra when creating a manual profile", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/egress-proxies" && init.method === "POST") {
        body = JSON.parse(String(init.body));
        return response({ ...manualProxy, id: "egress-new", name: "XHTTP Node" }, 201);
      }
      return base()(url, init);
    });
    const { router } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建手工出站代理" }));
    await screen.findByRole("heading", { name: "创建出站代理" });
    expect(screen.queryByRole("heading", { name: "运行与绑定" })).toBeNull();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "XHTTP Node" } });
    choose("协议", "VLESS");
    choose("传输网络", "XHTTP");
    expect(await screen.findByLabelText("XHTTP 模式")).toBeTruthy();
    choose("XHTTP 模式", "stream-one");
    fireEvent.change(screen.getByLabelText("XHTTP Extra（JSON）"), {
      target: { value: '{"xmux":{"max-connections":0}}' },
    });
    choose("TLS 模式", "REALITY");
    // XHTTP+REALITY 不能同时渲染 ALPN 组与 REALITY 组的 fingerprint 输入。
    expect(screen.getAllByLabelText("uTLS Fingerprint")).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("服务器"), {
      target: { value: "xhttp.example.test" },
    });
    fireEvent.change(screen.getByLabelText("端口"), { target: { value: "443" } });
    fireEvent.change(screen.getByLabelText("UUID"), {
      target: { value: "demo-scene-uuid" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存出站代理" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/system/proxy"));
    expect(body).toMatchObject({
      name: "XHTTP Node",
      protocol: "vless",
      transport: {
        network: "xhttp",
        mode: "stream-one",
        extra: { xmux: { "max-connections": 0 } },
      },
    });
  });
});
