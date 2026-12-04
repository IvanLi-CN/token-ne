// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, type Mock, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import CoreDeploymentsPage from "./deployments";

const version = {
  id: "ver-1",
  version: "1.2.0",
  image_ref: "ghcr.io/ivanli-cn/token-ne-core:1.2.0",
  image_digest: "sha256:new",
  protocol_version: 1,
  config_schema_min: 1,
  config_schema_max: 3,
};
const deployment = {
  id: "dep-1",
  from_version: "1.1.0",
  to_version: "1.2.0",
  state: "ready",
  target_weights: { old: 100, new: 0 },
  next_weights: { old: 90, new: 10 },
  auto_advance: true,
  error: null,
  created_at: "2026-11-22T00:00:00Z",
  updated_at: "2026-11-22T00:00:00Z",
};
const instance = (id: string, weight: number) => ({
  id,
  version: "1.2.0",
  container_name: `core-${id}`,
  weight,
  state: "running",
  inflight: 0,
});
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
type FetchMock = Mock<(input: string, options?: RequestInit) => Promise<Response>>;
function mock(
  handler: (url: URL, options: RequestInit) => Response | Promise<Response> | undefined,
): FetchMock {
  const fetcher = vi.fn(async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "http://test.local");
    return (await handler(url, options)) ?? json({});
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
function mount() {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: CoreDeploymentsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}
const posts = (fetcher: FetchMock, pathname: string) =>
  fetcher.mock.calls.filter(
    ([input, options]) =>
      new URL(input, "http://test.local").pathname === pathname && options?.method === "POST",
  );
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows target to next weights, prefills the shift dialog and submits next_weights", async () => {
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/cores")
      return json({
        versions: [version],
        instances: [instance("old", 100), instance("new", 0)],
        deployments: [deployment],
      });
    if (url.pathname === "/api/cores/deployments/dep-1/shift" && options.method === "POST")
      return json(
        {
          ...deployment,
          state: "shifting",
          target_weights: deployment.next_weights,
          next_weights: { old: 50, new: 50 },
        },
        202,
      );
  });
  mount();
  expect(await screen.findByRole("heading", { name: "部署记录" })).toBeTruthy();
  expect(await screen.findByText("权重：目标 → 下一阶段")).toBeTruthy();
  expect(screen.getByText("100 → 90")).toBeTruthy();
  expect(screen.getByText("0 → 10")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "切换权重" }));
  const dialog = await screen.findByRole("dialog", { name: "切换权重" });
  expect((within(dialog).getByLabelText("old") as HTMLInputElement).value).toBe("90");
  expect((within(dialog).getByLabelText("new") as HTMLInputElement).value).toBe("10");
  fireEvent.click(within(dialog).getByRole("button", { name: "确认切换权重" }));
  await waitFor(() => expect(posts(fetcher, "/api/cores/deployments/dep-1/shift")).toHaveLength(1));
  expect(
    JSON.parse(String(posts(fetcher, "/api/cores/deployments/dep-1/shift")[0][1]?.body)),
  ).toEqual({ weights: { old: 90, new: 10 } });
});

it("paginates deployment records and discloses the 100-record limit", async () => {
  const deployments = Array.from({ length: 12 }, (_, index) => ({
    ...deployment,
    id: `dep-${12 - index}`,
    created_at: `2026-11-${String(12 - index).padStart(2, "0")}T00:00:00Z`,
  }));
  mock((url) => {
    if (url.pathname === "/api/cores")
      return json({ versions: [version], instances: [], deployments });
  });
  mount();
  await screen.findByRole("heading", { name: "部署记录" });
  expect(screen.getByText(/仅保留最近 100 条部署记录/)).toBeTruthy();
  expect(await screen.findByText("共 12 条部署 · 第 1/2 页")).toBeTruthy();
  expect(screen.getByText("dep-12")).toBeTruthy();
  expect(screen.queryByText("dep-1")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "第 2 页" }));
  expect(screen.getByText("dep-2")).toBeTruthy();
  expect(screen.getByText("dep-1")).toBeTruthy();
  expect(screen.queryByText("dep-12")).toBeNull();
  expect(screen.getByText("共 12 条部署 · 第 2/2 页")).toBeTruthy();
});
