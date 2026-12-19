// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import RequestsPage from "./index";

const upstream = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("submits a valid upstream UUID in canonical lowercase", async () => {
  const fetch = vi.fn((url: string) => {
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams")
      return Promise.resolve(
        response({
          data: [
            {
              id: upstream,
              name: "Primary",
              kind: "api_key",
              base_url: "https://primary.test/v1",
              auth_style: "bearer",
              enabled: true,
              models: [],
              created_at: "2026-11-22T00:00:00Z",
              updated_at: "2026-11-22T00:00:00Z",
            },
          ],
        }),
      );
    if (url === "/api/models") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const upstreamSelect = await screen.findByRole("combobox", { name: "上游" });
  fireEvent.click(upstreamSelect);
  fireEvent.click(await screen.findByRole("option", { name: "Primary" }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(([url]) => url.includes(`upstream=${upstream.toLowerCase()}`)),
    ).toBe(true),
  );
  expect(fetch.mock.calls.some(([url]) => url.includes(upstream))).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("rejects invalid source text and applies a valid source on blur", async () => {
  const fetch = vi.fn((url: string) => {
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams" || url === "/api/models" || url === "/api/downstream-keys")
      return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const source = (await screen.findByLabelText("来源")) as HTMLInputElement;
  fireEvent.change(source, { target: { value: "Gateway" } });
  expect(source.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByText("仅支持小写字母、数字、点、下划线和连字符（最多 64 字符）")).toBeTruthy();
  fireEvent.blur(source);
  expect(router.state.location.search).not.toContain("source=");
  expect(fetch.mock.calls.some(([url]) => String(url).includes("source=Gateway"))).toBe(false);
  fireEvent.change(source, { target: { value: "imported-history" } });
  fireEvent.blur(source);
  await waitFor(() =>
    expect(new URLSearchParams(router.state.location.search).get("source")).toBe(
      "imported-history",
    ),
  );
  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => String(url).includes("source=imported-history"))).toBe(
      true,
    ),
  );
});

it("does not reuse the previous page cursor after a filter change", async () => {
  const row = {
    event_id: "event-1",
    request_id: "req-1",
    occurred_at: "2026-12-04T05:42:04Z",
    endpoint: "/v1/chat/completions",
    requested_model: "deepseek-v4.1-flash",
    outcome: "success",
    attempt_count: 1,
    http_status: 200,
  };
  const fetch = vi.fn((url: string) => {
    if (url.startsWith("/api/requests")) {
      if (url.includes("cursor="))
        return Promise.resolve(response({ data: [row], next_cursor: null }));
      return Promise.resolve(response({ data: [row], next_cursor: "next-page" }));
    }
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams" || url === "/api/models" || url === "/api/downstream-keys")
      return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "下一页" }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => String(url).includes("cursor=next-page"))).toBe(true),
  );
  const source = (await screen.findByLabelText("来源")) as HTMLInputElement;
  fireEvent.change(source, { target: { value: "imported-history" } });
  fireEvent.blur(source);
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(([url]) => {
        const value = String(url);
        return value.includes("source=imported-history") && !value.includes("cursor=");
      }),
    ).toBe(true),
  );
  const stale = fetch.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes("source=imported-history") && url.includes("cursor="));
  expect(stale).toEqual([]);
});

it("requests up to 1000 rows per page", async () => {
  const fetch = vi.fn((url: string) => {
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    if (url === "/api/models") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("combobox", { name: "每页数量" }));
  fireEvent.click(await screen.findByRole("option", { name: "1000 条" }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => url.includes("limit=1000"))).toBe(true),
  );
});

it("opens a request deep link and removes the parameter on close", async () => {
  const detail = {
    event_id: "event-1",
    request_id: "req-1",
    occurred_at: "2026-12-04T05:42:04Z",
    outcome: "upstream_error",
    attempt_count: 1,
    http_status: 503,
    status_rewritten_from: 200,
    error_class: "upstream_stream_error",
    error_code: "upstream_stream_error",
    error_message: "upstream stream failed",
    upstream_error_code: "gateway_concurrency_limit",
    upstream_error_type: "rate_limit_error",
    upstream_error_message: "Concurrency limit exceeded for user, please retry later",
  };
  const fetch = vi.fn((url: string) => {
    if (url === "/api/requests/req-1") return Promise.resolve(response(detail));
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    if (url === "/api/models") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/?request=req-1"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const dialog = await screen.findByRole("dialog", { name: "请求详情" });
  expect(await within(dialog).findByText("gateway_concurrency_limit")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(router.state.location.search).not.toContain("request"));
});

it("supports multi-select and search for request filters", async () => {
  const fetch = vi.fn((url: string) => {
    if (url === "/api/models")
      return Promise.resolve(response({ data: [{ model_id: "alpha" }, { model_id: "beta" }] }));
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  const modelSelect = await screen.findByRole("combobox", { name: "模型" });
  fireEvent.click(modelSelect);
  const search = await screen.findByRole("searchbox", { name: "搜索模型" });
  fireEvent.change(search, { target: { value: "be" } });
  fireEvent.click(await screen.findByRole("option", { name: "beta" }));
  fireEvent.change(search, { target: { value: "" } });
  fireEvent.click(await screen.findByRole("option", { name: "alpha" }));
  fireEvent.click(modelSelect);

  fireEvent.click(await screen.findByRole("combobox", { name: "HTTP 状态" }));
  fireEvent.click(await screen.findByRole("option", { name: /200/ }));
  fireEvent.click(await screen.findByRole("option", { name: /503/ }));

  await waitFor(() => {
    const calls = fetch.mock.calls
      .map(([url]) => url)
      .filter((url) => url.startsWith("/api/requests?"));
    const url = calls[calls.length - 1];
    expect(url).toContain("model=alpha");
    expect(url).toContain("model=beta");
    expect(url).toContain("status=200");
    expect(url).toContain("status=503");
  });
});

it("opens from a row, closes with history, and restores focus", async () => {
  const row = {
    event_id: "event-1",
    request_id: "req-1",
    occurred_at: "2026-12-04T05:42:04Z",
    endpoint: "/v1/chat/completions",
    requested_model: "deepseek-v4.1-flash",
    outcome: "success",
    attempt_count: 1,
    http_status: 200,
  };
  const fetch = vi.fn((url: string) => {
    if (url === "/api/requests/req-1") return Promise.resolve(response(row));
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [row], next_cursor: null }));
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    if (url === "/api/models") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  const trigger = await screen.findByRole("button", { name: "查看请求 req-1" });
  fireEvent.click(trigger);
  await screen.findByRole("dialog", { name: "请求详情" });
  expect(router.state.location.search).toContain("request=req-1");

  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.search).not.toContain("request");
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it("keeps a missing request open and preserves other query params on close", async () => {
  const fetch = vi.fn((url: string) => {
    if (url === "/api/requests/missing")
      return Promise.resolve(response({ error: { message: "请求不存在" } }, 404));
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    if (url === "/api/models") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/?keep=abc&request=missing"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  const dialog = await screen.findByRole("dialog", { name: "请求详情" });
  expect(await within(dialog).findByText("请求不存在")).toBeTruthy();
  expect(router.state.location.search).toContain("request=missing");
  expect(router.state.location.search).toContain("keep=abc");

  fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const params = new URLSearchParams(router.state.location.search);
  expect(params.get("request")).toBeNull();
  expect(params.get("keep")).toBe("abc");
});

it("selects gateway rows and applies a model attribution correction", async () => {
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    if (url === "/api/usage/model-attribution-corrections/preview")
      return Promise.resolve(
        response({
          selected: 1,
          updated: 1,
          no_op: 0,
          unknown_cost: 0,
          target_model: { model_id: "gpt-4o-mini", enabled: true },
        }),
      );
    if (url === "/api/usage/model-attribution-corrections" && init?.method === "POST")
      return Promise.resolve(
        response({
          batch_id: "batch-1",
          status: "applied",
          selected: 1,
          updated: 1,
          no_op: 0,
          unknown_cost: 0,
          target_model: "gpt-4o-mini",
          recalc_batch_id: "recalc-1",
        }),
      );
    if (url === "/api/pricing/recalc/batches/recalc-1")
      return Promise.resolve(
        response({
          id: "recalc-1",
          origin: "correction",
          requested_models: ["gpt-4o-mini"],
          all_models: false,
          force: false,
          status: "running",
          created_at: "2026-12-04T06:02:00Z",
          updated_at: "2026-12-04T06:02:00Z",
          jobs: [
            {
              id: "job-1",
              batch_id: "recalc-1",
              model_id: "gpt-4o-mini",
              force: false,
              target_version: 1,
              status: "running",
              scanned: 1,
              updated: 1,
              skipped: 0,
              unknown: 0,
            },
          ],
        }),
      );
    if (url.startsWith("/api/usage/model-attribution-corrections"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url.startsWith("/api/requests"))
      return Promise.resolve(
        response({
          data: [
            {
              event_id: "evt-1",
              request_id: "req-1",
              occurred_at: "2026-12-04T06:00:00Z",
              requested_model: "alias",
              resolved_model: "gpt-4o",
              source: "gateway",
              outcome: "success",
              attempt_count: 1,
            },
            {
              event_id: "evt-2",
              request_id: "req-2",
              occurred_at: "2026-12-04T06:01:00Z",
              requested_model: "legacy",
              resolved_model: null,
              source: "imported-x",
              outcome: "success",
              attempt_count: 1,
            },
          ],
          next_cursor: null,
        }),
      );
    if (url === "/api/models")
      return Promise.resolve(
        response({
          data: [
            {
              model_id: "gpt-4o",
              enabled: true,
              shutdown_date: null,
              billing: {},
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
            {
              model_id: "gpt-4o-mini",
              enabled: true,
              shutdown_date: null,
              billing: {},
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          ],
        }),
      );
    if (url === "/api/upstreams") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const gateway = await screen.findByRole("checkbox", { name: "选择 请求 req-1" });
  const imported = screen.getByRole("checkbox", { name: "选择 请求 req-2" });
  expect((imported as HTMLInputElement).disabled).toBe(true);
  expect(screen.queryByRole("region", { name: "批量操作" })).toBeNull();
  fireEvent.click(gateway);
  const batchBar = await screen.findByRole("region", { name: "批量操作" });
  expect(within(batchBar).getByText(/已选 1 条/)).toBeTruthy();
  fireEvent.click(within(batchBar).getByRole("button", { name: "更正模型归属" }));
  const target = await screen.findByRole("combobox", { name: "目标系统模型" });
  fireEvent.click(target);
  fireEvent.change(target, { target: { value: "mini" } });
  fireEvent.click(await screen.findByRole("option", { name: "gpt-4o-mini" }));
  fireEvent.change(screen.getByLabelText("更正原因"), { target: { value: "wrong binding" } });
  await screen.findByText(/将更新 1 条/);
  fireEvent.click(screen.getByRole("button", { name: "确认更正" }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(
        ([url, init]) =>
          url === "/api/usage/model-attribution-corrections" &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toBe(true),
  );
  await waitFor(() => expect(screen.queryByRole("region", { name: "批量操作" })).toBeNull());
  const progressDialog = await screen.findByRole("dialog", { name: "费用重算" });
  expect(within(progressDialog).getByRole("progressbar", { name: "费用重算进度" })).toBeTruthy();
  fireEvent.click(within(progressDialog).getByRole("button", { name: "后台运行" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "费用重算" })).toBeNull());
});
