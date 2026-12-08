// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import SystemModelEditPage from "../../pages/system-models/edit";

const timestamp = "2026-11-22T00:00:00Z";
const boundAt = "2026-11-23T00:00:00Z";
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
const ledgerA = {
  ledger_id: "ledger-a",
  name: "共享 A",
  locked: false,
  pricing_version: 4,
  created_at: timestamp,
  updated_at: timestamp,
  archived_at: null,
  bound_model_count: 2,
  scope_count: 2,
  mapping_count: 1,
  global_scope: {
    upstream_id: null,
    scope: "global",
    current: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
    price_revision_id: "rev-a",
    locked: false,
    source_id: "builtin",
    source_model_id: "openai/gpt-4o",
    updated_at: timestamp,
  },
};
const ledgerB = {
  ledger_id: "ledger-b",
  name: "共享 B",
  locked: true,
  pricing_version: 9,
  created_at: timestamp,
  updated_at: timestamp,
  archived_at: null,
  bound_model_count: 1,
  scope_count: 1,
  mapping_count: 0,
  global_scope: {
    upstream_id: null,
    scope: "global",
    current: { input_usd_per_mtok: 9, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 18 },
    price_revision_id: "rev-b",
    locked: true,
    source_id: null,
    source_model_id: null,
    updated_at: timestamp,
  },
};
const ledgerC = {
  ledger_id: "ledger-c",
  name: "共享 C",
  locked: false,
  pricing_version: 1,
  created_at: timestamp,
  updated_at: timestamp,
  archived_at: null,
  bound_model_count: 1,
  scope_count: 1,
  mapping_count: 0,
  global_scope: {
    upstream_id: null,
    scope: "global",
    current: null,
    price_revision_id: null,
    locked: false,
    source_id: null,
    source_model_id: null,
    updated_at: null,
  },
};
const source = { id: "builtin", name: "内置价目表", enabled: true, last_synced_at: null };
const catalog = {
  source_id: "builtin",
  fetched_at: timestamp,
  vendors: ["OpenAI"],
  data: [
    {
      source_model_id: "openai/gpt-4o",
      model_id: "gpt-4o",
      vendor: "OpenAI",
      released_at: timestamp,
      deprecated_at: null,
      installed: false,
      synced: false,
      billing: { input_usd_per_mtok: 5, cached_input_usd_per_mtok: 0, output_usd_per_mtok: null },
    },
  ],
};
function timelineFor(ledger: string) {
  if (ledger === "ledger-c") {
    return {
      id: "timeline-c",
      model_id: "example",
      upstream_id: null,
      scope: "global",
      version: 1,
      pricing_version: 1,
      segments: [],
      current: null,
      next_change: null,
      pricing_gap: true,
    };
  }
  const input = ledger === "ledger-b" ? 9 : 1;
  const segment = {
    id: `segment-${ledger}`,
    valid_from: timestamp,
    valid_to: null,
    price_revision_id: `rev-${ledger}`,
    source: "manual",
    locked: ledger === "ledger-b",
    input_usd_per_mtok: input,
    cached_input_usd_per_mtok: 0,
    output_usd_per_mtok: input * 2,
  };
  return {
    id: `timeline-${ledger}`,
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
}
function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
function mount() {
  const state = {
    ledger: "ledger-a",
    boundAt: timestamp as string | null,
    created: undefined as string | undefined,
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const current = () => ({
    ...model,
    price_ledger_id: state.ledger,
    price_ledger_bound_at: state.boundAt,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const method = (init.method ?? "GET").toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (url === "/api/models/example" && method === "PUT") {
        if (body.price_ledger_id) state.ledger = body.price_ledger_id;
        state.boundAt = boundAt;
        return Promise.resolve(response(current()));
      }
      if (url === "/api/models/example") return Promise.resolve(response(current()));
      if (url === "/api/models") return Promise.resolve(response({ data: [current()] }));
      if (url === "/api/models/example/price-timeline" && method === "PUT") {
        return Promise.resolve(response({ ...timelineFor(state.ledger), version: 2 }));
      }
      if (url === "/api/models/example/price-timeline")
        return Promise.resolve(response(timelineFor(state.ledger)));
      if (url === "/api/price-ledgers" && method === "POST") {
        state.ledger = "ledger-c";
        state.boundAt = boundAt;
        state.created = body.name;
        return Promise.resolve(response({ ...ledgerC, name: body.name }));
      }
      if (url === "/api/price-ledgers") {
        const created = state.created ? [{ ...ledgerC, name: state.created }] : [];
        return Promise.resolve(response({ data: [ledgerA, ledgerB, ...created] }));
      }
      if (url.startsWith("/api/price-ledgers/") && url.includes("/source-mapping")) {
        return Promise.resolve(response({ data: [] }));
      }
      if (url === "/api/price-sources") return Promise.resolve(response({ data: [source] }));
      if (url.startsWith("/api/price-sources/builtin/models"))
        return Promise.resolve(response(catalog));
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
  return { calls, state, router };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openPicker() {
  fireEvent.click(await screen.findByRole("combobox", { name: "价格台账" }));
  return screen.findByRole("listbox");
}

describe("model edit page", () => {
  it("lists unarchived ledgers with their scope facts and the inline create entry", async () => {
    mount();
    expect(await screen.findByRole("heading", { name: "编辑模型" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "模型元数据" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "价格时间轴" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "从现在插入新价格" })).toBeTruthy();
    expect(await screen.findByText(/受影响模型：example/)).toBeTruthy();
    expect(screen.getByText("example", { selector: "code" })).toBeTruthy();
    const list = await openPicker();
    const first = within(list).getByRole("option", { name: /共享 A/ });
    expect(first.textContent).toContain("builtin / openai/gpt-4o");
    expect(first.textContent).toContain("输入 $1.00 · 输出 $2.00");
    expect(first.textContent).toContain("上游覆盖 1");
    expect(first.textContent).toContain("价格源映射 1");
    expect(first.textContent).toContain("绑定模型 2");
    expect(first.textContent).toContain("未锁定");
    expect(first.textContent).toContain("当前绑定");
    const second = within(list).getByRole("option", { name: /共享 B/ });
    expect(second.textContent).toContain("已锁定");
    expect(within(list).getByRole("option", { name: /新建价格台账…/ })).toBeTruthy();
  });

  it("saves only the enabled metadata field", async () => {
    const { calls } = mount();
    await screen.findByRole("heading", { name: "模型元数据" });
    fireEvent.click(screen.getByRole("switch", { name: "启用模型" }));
    fireEvent.click(screen.getByRole("button", { name: "保存模型元数据" }));
    await waitFor(() => {
      const put = calls.find((call) => call.init?.method === "PUT");
      expect(put?.init?.body).toBe(JSON.stringify({ enabled: false }));
    });
  });

  it("drafts a ledger change, previews the bound timeline read-only, then saves the binding", async () => {
    const { calls, state } = mount();
    await screen.findByRole("heading", { name: "模型元数据" });
    const list = await openPicker();
    fireEvent.click(within(list).getByRole("option", { name: /共享 B/ }));
    expect(await screen.findByText(/已选择「共享 B」/)).toBeTruthy();
    expect(screen.getAllByText(/只读预览/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "发布时间轴" })).toBeNull();
    expect(
      (screen.getByRole("button", { name: "从现在插入新价格" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    // The preview is the still-bound ledger's timeline, not the draft ledger's.
    expect(screen.getByLabelText("输入价格")).toHaveProperty("value", "1");
    fireEvent.click(screen.getByRole("button", { name: "保存模型元数据" }));
    await waitFor(() => {
      const put = calls.find(
        (call) => call.url === "/api/models/example" && call.init?.method === "PUT",
      );
      expect(JSON.parse(String(put?.init?.body))).toEqual({
        enabled: true,
        price_ledger_id: "ledger-b",
      });
    });
    expect(state.ledger).toBe("ledger-b");
    expect(await screen.findByText(/已保存绑定，生效于/)).toBeTruthy();
    const bindingB = await screen.findByRole("complementary", { name: "绑定状态" });
    expect(within(bindingB).getByText("共享 B")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "发布时间轴" })).toBeTruthy();
    await waitFor(() => expect(screen.getByLabelText("输入价格")).toHaveProperty("value", "9"));
  });

  it("creates and binds a ledger inline without leaving the page", async () => {
    const { calls, router } = mount();
    await screen.findByRole("heading", { name: "模型元数据" });
    const list = await openPicker();
    fireEvent.click(within(list).getByRole("option", { name: /新建价格台账…/ }));
    fireEvent.change(await screen.findByLabelText("新价格台账名称"), {
      target: { value: "共享 C" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建并绑定" }));
    await waitFor(() => {
      const post = calls.find(
        (call) => call.url === "/api/price-ledgers" && call.init?.method === "POST",
      );
      expect(JSON.parse(String(post?.init?.body))).toEqual({
        name: "共享 C",
        bind_model_id: "example",
      });
    });
    expect(await screen.findByText(/已创建并绑定价格台账「共享 C」/)).toBeTruthy();
    const bindingC = await screen.findByRole("complementary", { name: "绑定状态" });
    expect(within(bindingC).getByText("共享 C")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "价格时间轴" })).toBeTruthy();
    expect(screen.getAllByText("当前无生效价格").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "发布时间轴" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/system/models/example/edit");
  });

  it("keeps the current segment read-only until history edits are allowed", async () => {
    mount();
    const fill = await screen.findByRole("button", { name: "从价格源填入" });
    const inputPrice = screen.getByLabelText("输入价格");
    expect(fill).toHaveProperty("disabled", true);
    expect(inputPrice).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("switch", { name: "允许改写历史" }));
    await waitFor(() => {
      expect(fill).toHaveProperty("disabled", false);
      expect(inputPrice).toHaveProperty("disabled", false);
    });
  });

  it("fills the draft from a source row and publishes the mapping with the timeline", async () => {
    const { calls } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "从现在插入新价格" }));
    fireEvent.click(await screen.findByRole("button", { name: "从价格源填入" }));
    fireEvent.click(await screen.findByRole("button", { name: /openai\/gpt-4o/ }));
    expect(await screen.findByText(/已填入 2 项 \/ 源未提供 8 项/)).toBeTruthy();
    expect(screen.getByText("未保存")).toBeTruthy();
    // Non-null source dimensions land in the draft; a null one keeps the draft value.
    expect(screen.getByLabelText("输入价格")).toHaveProperty("value", "5");
    expect(screen.getByLabelText("缓存输入价格")).toHaveProperty("value", "0");
    expect(screen.getByLabelText("输出价格")).toHaveProperty("value", "2");
    // Filling is a draft action: the mapping is not written on its own.
    expect(calls.some((call) => call.url.includes("/source-mapping"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/recalc"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "发布时间轴" }));
    await waitFor(() => {
      const put = calls.find(
        (call) => call.url === "/api/models/example/price-timeline" && call.init?.method === "PUT",
      );
      const body = JSON.parse(String(put?.init?.body));
      expect(body.source_mapping).toEqual({
        source_id: "builtin",
        source_model_id: "openai/gpt-4o",
      });
    });
  });

  it("publishes the bound ledger's timeline as a separate request", async () => {
    const { calls } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "从现在插入新价格" }));
    await waitFor(() => expect(screen.getAllByText("当前").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "发布时间轴" }));
    await waitFor(() => {
      const put = calls.find(
        (call) => call.url === "/api/models/example/price-timeline" && call.init?.method === "PUT",
      );
      expect(put).toBeTruthy();
      const body = JSON.parse(String(put?.init?.body));
      expect(body.expected_version).toBe(1);
      expect(body.segments).toHaveLength(2);
      expect(body.segments[0].valid_to).toBeNull();
      expect(body.segments[1].valid_to).toBeNull();
    });
    // Publishing the timeline never submits the model binding.
    expect(
      calls.some((call) => call.url === "/api/models/example" && call.init?.method === "PUT"),
    ).toBe(false);
  });
});
