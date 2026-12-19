// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { DataPlaneSettings } from "../cores/api";
import type { Upstream } from "./api";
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
const upstream: Upstream = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://primary.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1111",
  enabled: true,
  egress_proxy_ids: [],
  egress_selection: "sticky",
  request_compression_algorithm: "gzip",
  capabilities_revision: 4,
  models: [
    {
      upstream_model_id: "provider-example",
      model_id: "example",
      tier: "standard",
    },
  ],
  created_at: timestamp,
  updated_at: timestamp,
};
const defaults: DataPlaneSettings = {
  stream_usage_injection: true,
  default_request_compression_algorithm: "deflate",
  default_request_compression_level: "best",
  affinity_last_resort_max_context_tokens: 100_000,
  affinity_standard_max_context_tokens: 50_000,
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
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

function base(overrides: { upstreams?: Upstream[]; settings?: DataPlaneSettings } = {}): Handler {
  return (url) => {
    if (url === "/api/version")
      return response({ version: "9.9.9", commit: "abcdef1234567", built_at: timestamp });
    if (url === "/api/models") return response({ data: [model] });
    if (url === "/api/upstreams") return response({ data: overrides.upstreams ?? [upstream] });
    if (url === "/api/egress-proxies") return response({ data: [] });
    if (url === "/api/data-plane-settings") return response(overrides.settings ?? defaults);
    return undefined;
  };
}

function mount(entry: string) {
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
    { initialEntries: [entry] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

async function editorPage() {
  const algorithm = await screen.findByRole("group", { name: "请求压缩算法" });
  const page = algorithm.closest(".upstream-editor-page-frame");
  if (!(page instanceof HTMLElement)) throw new Error("compression editor page missing");
  return page;
}

async function expectPolicy(page: HTMLElement, expected: string) {
  const status = (await within(page).findAllByRole("status")).find((node) =>
    node.textContent?.includes("当前有效策略"),
  );
  if (!status) throw new Error("effective policy row missing");
  await waitFor(() =>
    expect(status.textContent?.replace(/\s+/g, "")).toContain(expected.replace(/\s+/g, "")),
  );
  return status;
}

function choose(label: string, option: string) {
  const group = screen.getByRole("group", { name: label });
  fireEvent.click(within(group).getByRole("button", { name: option }));
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("upstream request compression", () => {
  it("shows the inherited effective policy and submits null overrides", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams" && init.method === "POST") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body, id: "upstream-created" }, 201);
      }
      return base()(url, init);
    });
    mount("/upstreams/new");
    const page = await editorPage();
    expect(screen.queryByRole("dialog")).toBeNull();
    await expectPolicy(page, "当前有效策略：deflate + best · 最优（算法继承全局，级别全局）。");
    expect(screen.getByText(/继承全局默认：deflate/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Created" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://created.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-test" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.request_compression_algorithm).toBeNull();
  });

  it("edits stored overrides and previews the new effective policy", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body });
      }
      return base()(url, init);
    });
    mount("/upstreams/upstream-1/settings");
    const page = await editorPage();
    await expectPolicy(page, "当前有效策略：gzip + best · 最优（算法上游覆盖，级别全局）。");
    choose("请求压缩算法", "deflate");
    await expectPolicy(page, "当前有效策略：deflate + best · 最优（算法上游覆盖，级别全局）。");
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.request_compression_algorithm).toBe("deflate");
  });

  it("clears an override back to inheritance", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body });
      }
      return base()(url, init);
    });
    mount("/upstreams/upstream-1/settings");
    const page = await editorPage();
    await expectPolicy(page, "当前有效策略：gzip + best · 最优（算法上游覆盖，级别全局）。");
    choose("请求压缩算法", "继承");
    await expectPolicy(page, "当前有效策略：deflate + best · 最优（算法继承全局，级别全局）。");
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.request_compression_algorithm).toBeNull();
  });

  it("lists the resolved policy and marks inherited overrides", async () => {
    mock(
      base({
        upstreams: [
          upstream,
          { ...upstream, id: "upstream-2", name: "Secondary", request_compression_algorithm: null },
        ],
      }),
    );
    mount("/upstreams");
    const list = await screen.findByRole("table", { name: "上游列表" });
    expect(within(list).getByText("gzip")).toBeTruthy();
    expect(within(list).getByText("best · 最优 · 算法覆盖 · 级别全局")).toBeTruthy();
    expect(within(list).getByText("deflate")).toBeTruthy();
    expect(within(list).getByText("best · 最优 · 算法继承 · 级别全局")).toBeTruthy();
  });
});
