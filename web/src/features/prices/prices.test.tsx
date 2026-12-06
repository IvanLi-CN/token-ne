// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PriceSyncRun } from "../../lib/api";
import { createQueryClient } from "../../lib/query-client";
import PricesPage from "./page";

const timestamp = "2026-11-22T00:00:00Z";
const model = {
  model_id: "example",
  enabled: true,
  shutdown_date: null,
  billing: {
    input_usd_per_mtok: 1,
    cached_input_usd_per_mtok: 0,
    output_usd_per_mtok: 2,
    image_input_usd_per_mtok: 3,
    cached_image_input_usd_per_mtok: 1.5,
    image_output_usd_per_mtok: 8,
  },
  billing_state: {
    source: "manual",
    source_id: null,
    locked: true,
    price_revision_id: "rev-global-0001",
    revision_created_at: timestamp,
    updated_at: timestamp,
  },
  created_at: timestamp,
  updated_at: timestamp,
};
const upstream = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://primary.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1111",
  enabled: true,
  capabilities_revision: 4,
  models: [],
  created_at: timestamp,
  updated_at: timestamp,
};
const profile = {
  model_id: "example",
  upstream_id: "upstream-1",
  input_usd_per_mtok: 3,
  cached_input_usd_per_mtok: 0,
  output_usd_per_mtok: 6,
  image_input_usd_per_mtok: 4,
  cached_image_input_usd_per_mtok: 2,
  image_output_usd_per_mtok: 10,
  source: "manual" as const,
  source_id: null,
  locked: true,
  price_revision_id: "rev-upstream-01",
  revision_created_at: timestamp,
  updated_at: timestamp,
};
const source = {
  id: "builtin",
  name: "内置价目表",
  enabled: true,
  last_synced_at: null,
};
const snapshotState = {
  snapshot: {
    id: "snapshot-1",
    source_id: "models.dev",
    content_hash: "hash-1",
    fetched_at: timestamp,
    checked_at: timestamp,
    run_id: "snapshot-run-1",
    dismissed_at: null,
  },
  candidate_count: 1,
  retained: 1,
  reminder: true,
};
const snapshotQuote = {
  id: "snapshot-quote-1",
  model_id: "example",
  upstream_id: null,
  source_model_id: "openai/gpt-4o",
  match_method: "model_exact" as const,
  status: "safe" as const,
  locked: false,
  base_price_revision_id: "rev-global-0001",
  base_timeline_version: 1,
  base_updated_at: timestamp,
  current: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
  proposed: { input_usd_per_mtok: 2, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 3 },
};
const snapshotRun: PriceSyncRun = {
  id: "snapshot-run-1",
  source_id: "models.dev",
  state: "ready",
  fetched_at: timestamp,
  applied_at: null,
  price_revision_ids: [],
  applied_quote_ids: [],
  error: null,
  items: [snapshotQuote],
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
function features(enabled = true, autoEnabled = enabled) {
  return {
    data: [
      {
        key: "prices.sync",
        name: "价格同步",
        description: "从受控价格源获取报价，审核差异并应用到全局或上游价格档案。",
        lifecycle: "standard",
        control: { type: "toggle" },
        value: enabled,
        default_value: false,
        enabled,
        source: "database",
        revision: 1,
        default_enabled: false,
        local_surface: "/prices",
      },
      {
        key: "prices.auto_refresh",
        name: "自动更新价格源",
        description: "定时抓取远程价格快照并提醒；不会自动修改模型价格。",
        lifecycle: "standard",
        control: { type: "toggle" },
        value: autoEnabled,
        default_value: false,
        enabled: autoEnabled,
        source: "database",
        revision: 1,
        default_enabled: false,
        local_surface: "/prices",
      },
    ],
  };
}
type Handler = (url: string, init: RequestInit) => Response | Promise<Response> | undefined;
function mock(handler: Handler) {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      handler(url, init) ??
        response(
          {
            error: {
              code: "not_found",
              message: "no fixture",
              request_id: "test",
              details: [],
            },
          },
          404,
        ),
    ),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
function base(): Handler {
  return (url, init) => {
    if (url === "/api/version") return response(version());
    if (url === "/api/features") return response(features());
    if (url === "/api/models") return response({ data: [model] });
    if (url === "/api/upstreams") return response({ data: [upstream] });
    if (url === "/api/prices") return response({ data: [profile] });
    if (url === "/api/price-sources") return response({ data: [source] });
    if (url.startsWith("/api/price-sources/builtin/models"))
      return response({
        source_id: "builtin",
        fetched_at: timestamp,
        vendors: [],
        data: [],
      });
    if (url === "/api/price-snapshots") return response(snapshotState);
    if (url === "/api/price-snapshots/refresh" && init.method === "POST")
      return response({ ...snapshotState, changed: true });
    if (url === "/api/price-snapshots/snapshot-1/updates") return response(snapshotRun);
    if (url === "/api/price-snapshots/snapshot-1/apply" && init.method === "POST")
      return response({ ...snapshotRun, state: "applied", applied_quote_ids: [snapshotQuote.id] });
    if (url === "/api/price-snapshots/snapshot-1/dismiss" && init.method === "POST")
      return response(null, 204);
    if (url === "/api/pricing/recalc/batches") return response({ data: [] });
    return undefined;
  };
}
function mount(client = createQueryClient()) {
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: PricesPage }], {
    initialEntries: ["/"],
  });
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

describe("prices surface", () => {
  it("renders global and upstream scope with lock, source and revision", async () => {
    mock(base());
    mount();
    expect(await screen.findByText("全局默认")).toBeTruthy();
    expect(screen.getByText("上游覆盖")).toBeTruthy();
    expect(screen.getByText("Primary")).toBeTruthy();
    expect(screen.getAllByText("已锁定")).toHaveLength(2);
    expect(screen.getAllByText("手工")).toHaveLength(2);
    expect(screen.getByText("rev-glob")).toBeTruthy();
    expect(screen.getByText("rev-upst")).toBeTruthy();
    expect(screen.getByText("图像 入/缓存/出")).toBeTruthy();
    expect(screen.getAllByText(/\$8\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\$10\.00/).length).toBeGreaterThan(0);
    const editLink = screen.getByRole("link", { name: "编辑模型与时间轴" });
    expect(editLink.getAttribute("href")).toBe("/system/models/example/edit");
  });

  it("creates a scoped recalculation batch from the panel", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const handler: Handler = (url, init) => {
      if (init.method === "POST" && url === "/api/pricing/recalc") {
        calls.push({ url, body: init.body });
        return response(
          {
            id: "batch-1",
            origin: "manual",
            requested_models: ["example"],
            all_models: false,
            force: true,
            status: "queued",
            created_at: timestamp,
            updated_at: timestamp,
            jobs: [],
          },
          202,
        );
      }
      return base()(url, init);
    };
    mock(handler);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "新建重算批次" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: "全部模型" }));
    fireEvent.change(within(dialog).getByLabelText("模型 ID"), { target: { value: "example" } });
    fireEvent.click(within(dialog).getByRole("switch", { name: "强制重算" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "创建批次" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.parse(String(calls[0].body))).toMatchObject({
      all_models: false,
      models: ["example"],
      force: true,
    });
  });

  it("retries a failed recalculation batch", async () => {
    const calls: string[] = [];
    const failed = {
      id: "batch-failed",
      origin: "manual",
      requested_models: ["example"],
      all_models: false,
      force: false,
      status: "failed",
      created_at: timestamp,
      updated_at: timestamp,
      jobs: [],
    };
    const handler: Handler = (url, init) => {
      if (url === "/api/pricing/recalc/batches") return response({ data: [failed] });
      if (url === "/api/pricing/recalc/batches/batch-failed/retry" && init.method === "POST") {
        calls.push(url);
        return response({ ...failed, status: "queued" });
      }
      return base()(url, init);
    };
    mock(handler);
    mount();
    expect(await screen.findByText("失败")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(calls).toEqual(["/api/pricing/recalc/batches/batch-failed/retry"]));
  });

  it("opens the timeline drawer, splits the current segment, and publishes a new version", async () => {
    const preciseStart = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const currentSegment = {
      id: "segment-1",
      valid_from: preciseStart,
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
      segments: [currentSegment],
      current: currentSegment,
      next_change: null,
      pricing_gap: false,
    };
    const fetch = mock((url, init) => {
      if (url === "/api/models/example/price-timeline" && init.method === "PUT") {
        return response({ ...timeline, version: 2, segments: timeline.segments });
      }
      if (url === "/api/models/example/price-timeline") return response(timeline);
      return base()(url, init);
    });
    mount();
    await screen.findByText("全局默认");
    fireEvent.click(screen.getAllByRole("button", { name: "时间轴" })[0]);
    expect(await screen.findByText("从现在插入新价格")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "拖动价格开始时间" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "允许改写历史" }));
    expect(screen.getByRole("button", { name: "拖动价格开始时间" })).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "允许改写历史" }));
    expect(screen.queryByRole("button", { name: "拖动价格开始时间" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "从现在插入新价格" }));
    await waitFor(() => expect(screen.getAllByText("当前").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "发布时间轴" }));
    await waitFor(() => {
      const call = fetch.mock.calls.find(
        ([url, init]) => url === "/api/models/example/price-timeline" && init?.method === "PUT",
      );
      expect(call).toBeTruthy();
    });
    const put = fetch.mock.calls.find(
      ([url, init]) => url === "/api/models/example/price-timeline" && init?.method === "PUT",
    );
    const body = JSON.parse(String(put?.[1]?.body));
    expect(body.expected_version).toBe(1);
    expect(body.segments).toHaveLength(2);
    expect(body.segments[0].valid_from).toBe(preciseStart);
    expect(body.segments[1].valid_from).toBeTruthy();
    expect(body.segments[0].valid_to).toBeNull();
    expect(body.segments[1].valid_to).toBeNull();
  });

  it("refreshes the snapshot and applies selected prices from the drawer", async () => {
    const fetchMock = mock(base());
    mount();
    await screen.findAllByText("内置价目表");
    fireEvent.click(await screen.findByRole("button", { name: "更新数据源" }));
    expect(await screen.findByText("确认价格更新")).toBeTruthy();
    const checkbox = (await screen.findByLabelText("选择 example")) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "应用选中价格（1）" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url) === "/api/price-snapshots/snapshot-1/apply" && init?.method === "POST",
      );
      expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ quote_ids: [snapshotQuote.id] });
    });
    await waitFor(() => expect(screen.queryByText("确认价格更新")).toBeNull());
  });

  it("requires confirmation before modifying a locked upstream profile", async () => {
    const fetchMock = mock((url, init) =>
      url === `/api/upstreams/${upstream.id}/models/${profile.model_id}/price` &&
      init.method === "PUT"
        ? response({ ...profile, input_usd_per_mtok: 9 })
        : base()(url, init),
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.change(await screen.findByLabelText("输入价格"), { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "保存价格" }));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    const dialog = await screen.findByRole("dialog", { name: "修改已锁定的上游价格？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认修改锁定价格" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true),
    );
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      input_usd_per_mtok: 9,
      cached_input_usd_per_mtok: 0,
      output_usd_per_mtok: 6,
      image_input_usd_per_mtok: 4,
      cached_image_input_usd_per_mtok: 2,
      image_output_usd_per_mtok: 10,
      locked: true,
      confirm_locked: true,
    });
  });

  it("returns focus to the first price input after cancelling the lock confirmation", async () => {
    mock(base());
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const price = await screen.findByLabelText("输入价格");
    fireEvent.change(price, { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "保存价格" }));
    const dialog = await screen.findByRole("dialog", { name: "修改已锁定的上游价格？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "修改已锁定的上游价格？" })).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(price));
  });

  it("removes a locked override only after confirmation and sends confirm_locked", async () => {
    const fetchMock = mock((url, init) =>
      url.startsWith(`/api/upstreams/${upstream.id}/models/${profile.model_id}/price`) &&
      init.method === "DELETE"
        ? response(null, 204)
        : base()(url, init),
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "移除覆盖" }));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    const dialog = await screen.findByRole("dialog", {
      name: "移除 example 的上游价格覆盖？",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "移除覆盖" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true),
    );
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === "DELETE");
    expect(String(call?.[0])).toContain("confirm_locked=true");
  });

  it("dismisses the snapshot reminder without changing prices", async () => {
    const fetchMock = mock(base());
    mount();
    expect(await screen.findByText(/检测到 1 个模型有价格更新/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url) === "/api/price-snapshots/snapshot-1/dismiss" && init?.method === "POST",
      );
      expect(call).toBeTruthy();
    });
  });

  it("reports when a refresh finds no new snapshot", async () => {
    mock((url, init) => {
      if (url === "/api/price-snapshots/refresh" && init.method === "POST")
        return response({
          ...snapshotState,
          candidate_count: 0,
          reminder: false,
          snapshot: null,
          changed: false,
        });
      return base()(url, init);
    });
    mount();
    await screen.findAllByText("内置价目表");
    fireEvent.click(await screen.findByRole("button", { name: "更新数据源" }));
    expect(await screen.findByText("已是最新")).toBeTruthy();
  });

  it("shows a loading button and status popover while refreshing", async () => {
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    mock((url, init) =>
      url === "/api/price-snapshots/refresh" && init.method === "POST"
        ? pending
        : base()(url, init),
    );
    mount();
    await screen.findAllByText("内置价目表");
    fireEvent.click(await screen.findByRole("button", { name: "更新数据源" }));
    expect(await screen.findByText("正在更新数据源")).toBeTruthy();
    expect(screen.getByRole("button", { name: "更新中…" }).getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("正在更新数据源")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "更新中…" }));
    expect(await screen.findByText("正在更新数据源")).toBeTruthy();
    release(
      response({
        ...snapshotState,
        candidate_count: 0,
        reminder: false,
        snapshot: null,
        changed: false,
      }),
    );
    expect(await screen.findByText("已是最新")).toBeTruthy();
  });

  it("keeps the drawer and selection when the snapshot apply is rejected", async () => {
    mock((url, init) =>
      url === "/api/price-snapshots/snapshot-1/apply" && init.method === "POST"
        ? response(
            {
              error: {
                code: "stale_price_quote",
                message: "报价基线已过期",
                request_id: "req-stale",
                details: [],
              },
            },
            409,
          )
        : base()(url, init),
    );
    mount();
    await screen.findAllByText("内置价目表");
    fireEvent.click(await screen.findByRole("button", { name: "更新数据源" }));
    await screen.findByText("确认价格更新");
    const applyButton = await screen.findByRole("button", { name: /应用选中价格/ });
    fireEvent.click(applyButton);
    expect(await screen.findByText(/报价基线已过期/)).toBeTruthy();
    expect(screen.getByText("确认价格更新")).toBeTruthy();
    expect((screen.getByLabelText("选择 example") as HTMLInputElement).checked).toBe(true);
  });

  it("reopens existing candidates when the remote snapshot is unchanged", async () => {
    mock((url, init) => {
      if (url === "/api/price-snapshots/refresh" && init.method === "POST")
        return response({ ...snapshotState, reminder: false, changed: false });
      return base()(url, init);
    });
    mount();
    await screen.findAllByText("内置价目表");
    fireEvent.click(await screen.findByRole("button", { name: "更新数据源" }));
    expect(await screen.findByText("确认价格更新")).toBeTruthy();
  });

  it("hides the reminder when auto refresh is off but still opens the manual drawer", async () => {
    mock((url, init) =>
      url === "/api/features" ? response(features(true, false)) : base()(url, init),
    );
    mount();
    await screen.findAllByText("内置价目表");
    expect(screen.queryByText(/检测到 1 个模型有价格更新/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "更新数据源" }));
    expect(await screen.findByText("确认价格更新")).toBeTruthy();
  });

  it("stays an embedded section and surfaces upstream failures with a retry", async () => {
    mock((url, init) =>
      url === "/api/upstreams"
        ? response(
            {
              error: {
                code: "internal_error",
                message: "上游加载失败",
                request_id: "req-upstream",
                details: [],
              },
            },
            500,
          )
        : base()(url, init),
    );
    mount();
    await screen.findAllByText("内置价目表");
    expect(screen.queryAllByRole("heading", { level: 1 })).toHaveLength(0);
    expect(await screen.findByText(/上游加载失败/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "重试" }).length).toBeGreaterThan(0);
  });

  it("keeps the stable entry and manual profiles when price sync is off", async () => {
    const fetchMock = mock((url, init) =>
      url === "/api/features" ? response(features(false)) : base()(url, init),
    );
    mount();
    expect(await screen.findByRole("heading", { name: "价格源" })).toBeTruthy();
    expect(await screen.findByRole("switch", { name: "开启 价格同步" })).toBeTruthy();
    expect(await screen.findByText(/价格同步已关闭/)).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "价格档案" })).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/price-sources")).toBe(false);
  });
});
