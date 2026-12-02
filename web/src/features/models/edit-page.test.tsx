// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import SystemModelEditPage from "../../pages/system-models/edit";

const timestamp = "2026-11-22T00:00:00Z";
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
    pricing_version: 1,
  },
  created_at: timestamp,
  updated_at: timestamp,
};
const segment = {
  id: "segment-1",
  valid_from: timestamp,
  valid_to: null,
  price_revision_id: "rev-global-0001",
  source: "manual",
  locked: false,
  input_usd_per_mtok: 1,
  cached_input_usd_per_mtok: 0,
  output_usd_per_mtok: 2,
};
const timeline = {
  id: "timeline-1",
  model_id: "example",
  upstream_id: null,
  scope: "global",
  version: 1,
  pricing_version: 1,
  segments: [segment],
  current: segment,
  next_change: null,
  pricing_gap: false,
};
function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
function mount() {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url === "/api/models/example") return Promise.resolve(response(model));
      if (url === "/api/models/example/price-timeline") return Promise.resolve(response(timeline));
      return Promise.resolve(response({ data: [] }));
    }),
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [{ path: "/system/models/:model_id/edit", Component: SystemModelEditPage }],
    { initialEntries: ["/system/models/example/edit"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("model edit page", () => {
  it("renders metadata and the inline price timeline instead of an edit dialog", async () => {
    mount();
    expect(await screen.findByRole("heading", { name: "编辑模型" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "模型元数据" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "价格时间轴" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "从现在插入新价格" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByLabelText("模型 ID")).toHaveProperty("value", "example");
  });
});
