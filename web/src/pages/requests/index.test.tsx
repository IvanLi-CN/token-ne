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
  fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(([url]) => url.includes(`upstream=${upstream.toLowerCase()}`)),
    ).toBe(true),
  );
  expect(fetch.mock.calls.some(([url]) => url.includes(upstream))).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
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
  fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));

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
