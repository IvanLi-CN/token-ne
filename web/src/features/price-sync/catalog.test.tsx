// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceModel } from "../../lib/api";
import { createQueryClient } from "../../lib/query-client";
import { PriceSourceCatalogSection } from "./catalog";

const timestamp = "2026-11-22T00:00:00Z";
const billing = {
  input_usd_per_mtok: 1,
  cached_input_usd_per_mtok: 0,
  output_usd_per_mtok: 2,
};

function sourceModel(overrides: Partial<SourceModel>): SourceModel {
  return {
    source_model_id: "acme/model-a",
    vendor: "Acme",
    released_at: timestamp,
    deprecated_at: null,
    billing,
    model_id: "acme/model-a",
    installed: false,
    synced: false,
    ...overrides,
  };
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response> | undefined;

function mock(handler?: Handler) {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(handler?.(url, init) ?? response({ data: [] })),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function mount() {
  const client = createQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <PriceSourceCatalogSection />
    </QueryClientProvider>,
  );
}

function catalogHandler(
  rows: SourceModel[],
  calls: { install: string[][]; unsync: string[][] },
  options: { reminder?: boolean; autoRefresh?: boolean } = {},
): Handler {
  return (url, init) => {
    if (url === "/api/features") {
      return response({
        data: [
          {
            key: "prices.sync",
            name: "价格同步",
            description: "从受控价格源获取报价，审核差异并应用到全局或上游价格档案。",
            lifecycle: "standard",
            control: { type: "toggle" },
            value: true,
            default_value: false,
            enabled: true,
            source: "database",
            revision: 1,
            default_enabled: false,
            local_surface: "/system/models#prices",
          },
          {
            key: "prices.auto_refresh",
            name: "自动更新价格源",
            description: "定时抓取远程价格快照并提醒；不会自动修改模型价格。",
            lifecycle: "standard",
            control: { type: "toggle" },
            value: options.autoRefresh ?? true,
            default_value: false,
            enabled: options.autoRefresh ?? true,
            source: "database",
            revision: 1,
            default_enabled: false,
            local_surface: "/system/models#prices",
          },
        ],
      });
    }
    if (url === "/api/price-sources") {
      return response({
        data: [{ id: "builtin", name: "内置价目表", enabled: true, last_synced_at: null }],
      });
    }
    if (url === "/api/price-snapshots")
      return response({
        snapshot: options.reminder
          ? {
              id: "snapshot-1",
              source_id: "models.dev",
              content_hash: "hash-1",
              fetched_at: timestamp,
              checked_at: timestamp,
              run_id: "run-1",
              dismissed_at: null,
            }
          : null,
        candidate_count: options.reminder ? 2 : 0,
        retained: options.reminder ? 1 : 0,
        reminder: options.reminder ?? false,
      });
    if (url.startsWith("/api/price-sources/builtin/models/install") && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { source_model_ids: string[] };
      calls.install.push(body.source_model_ids);
      return response(
        {
          source_id: "builtin",
          data: body.source_model_ids.map((id) => ({
            source_model_id: id,
            model_id: id,
            outcome: "created",
          })),
        },
        201,
      );
    }
    if (url.startsWith("/api/price-sources/builtin/models/unsync") && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { source_model_ids: string[] };
      calls.unsync.push(body.source_model_ids);
      return response({ source_id: "builtin", cleared: body.source_model_ids.length });
    }
    if (url.startsWith("/api/price-sources/builtin/models")) {
      return response({
        source_id: "builtin",
        fetched_at: timestamp,
        vendors: ["Acme"],
        data: rows,
      });
    }
    return undefined;
  };
}

function toggle(switchElement: HTMLElement) {
  fireEvent.pointerDown(switchElement);
  fireEvent.pointerUp(window);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("price source catalog switches", () => {
  it("renders the source-provided price note", async () => {
    const calls = { install: [] as string[][], unsync: [] as string[][] };
    mock(
      catalogHandler([sourceModel({ price_note: "官方峰谷计价：谷时价为标准价的一半。" })], calls),
    );
    mount();

    expect(await screen.findByText("官方峰谷计价：谷时价为标准价的一半。")).toBeTruthy();
  });

  it("renders a synced row off once its global model is deleted and installs on demand", async () => {
    const calls = { install: [] as string[][], unsync: [] as string[][] };
    const fetch = mock(
      catalogHandler(
        [
          sourceModel({ source_model_id: "acme/deleted", model_id: "acme/deleted", synced: true }),
          sourceModel({
            source_model_id: "acme/live",
            model_id: "acme/live",
            synced: true,
            installed: true,
          }),
        ],
        calls,
      ),
    );
    mount();

    const deleted = await screen.findByRole("switch", { name: /开始同步 acme\/deleted/ });
    expect(deleted.getAttribute("aria-checked")).toBe("false");
    expect(
      screen.getByRole("switch", { name: /取消同步标记 acme\/live/ }).getAttribute("aria-checked"),
    ).toBe("true");

    toggle(deleted);
    await waitFor(() => expect(calls.install).toEqual([["acme/deleted"]]));
    // The install summary stays visible even when the filter body is collapsed.
    const summary = await waitFor(() => {
      const node = Array.from(document.querySelectorAll('[role="status"]')).find((element) =>
        element.textContent?.includes("已创建"),
      );
      expect(node).toBeTruthy();
      return node;
    });
    expect(document.getElementById("price-filters")?.contains(summary as Node)).toBe(false);
    // Turning a stale mark back on recreates the model through install; the
    // catalog never deletes a global model on its own.
    expect(fetch.mock.calls.some(([, init]) => (init as RequestInit)?.method === "DELETE")).toBe(
      false,
    );
  });

  it("clears the mark without deleting the global model or asking for confirmation", async () => {
    const calls = { install: [] as string[][], unsync: [] as string[][] };
    const fetch = mock(
      catalogHandler(
        [
          sourceModel({
            source_model_id: "acme/live",
            model_id: "acme/live",
            synced: true,
            installed: true,
          }),
        ],
        calls,
      ),
    );
    mount();

    const live = await screen.findByRole("switch", { name: /取消同步标记 acme\/live/ });
    toggle(live);

    await waitFor(() => expect(calls.unsync).toEqual([["acme/live"]]));
    expect(screen.queryByRole("dialog")).toBeNull();
    const deletes = fetch.mock.calls.filter(
      ([, init]) => (init as RequestInit)?.method === "DELETE",
    );
    expect(deletes).toEqual([]);
  });

  it("renders the price sync switch inside the merged card heading", async () => {
    const calls = { install: [] as string[][], unsync: [] as string[][] };
    mock(catalogHandler([sourceModel({})], calls));
    mount();

    const toggle = await screen.findByRole("switch", { name: "关闭 价格同步" });
    const card = toggle.closest("section");
    expect(card).toBeTruthy();
    expect(within(card as HTMLElement).getByRole("heading", { name: "价格源" })).toBeTruthy();
    expect(
      within(card as HTMLElement).getByRole("button", { name: "筛选与批量操作" }),
    ).toBeTruthy();
    expect(within(card as HTMLElement).getByLabelText("搜索模型")).toBeTruthy();
    expect(
      await within(card as HTMLElement).findByRole("list", { name: "价格源模型" }),
    ).toBeTruthy();
  });

  it("explains when the price sync feature is not registered", async () => {
    mock((url) => (url === "/api/features" ? response({ data: [] }) : undefined));
    mount();

    expect(await screen.findByText("价格同步不可用")).toBeTruthy();
  });

  it("surfaces a feature load error with retry", async () => {
    mock((url) =>
      url === "/api/features"
        ? response(
            {
              error: {
                code: "internal_error",
                message: "功能加载失败",
                request_id: "test",
                details: [],
              },
            },
            500,
          )
        : undefined,
    );
    mount();

    expect(await screen.findByText(/功能加载失败/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("shows the feature loading state", async () => {
    mock((url) => (url === "/api/features" ? new Promise<Response>(() => {}) : undefined));
    mount();

    expect(await screen.findByText("正在加载价格同步设置。")).toBeTruthy();
  });

  it("shows the reminder only when auto refresh is enabled", async () => {
    mock(catalogHandler([], { install: [], unsync: [] }, { reminder: true }));
    mount();
    expect(await screen.findByText(/检测到 2 个模型有价格更新/)).toBeTruthy();
  });

  it("hides the reminder when auto refresh is off", async () => {
    mock(catalogHandler([], { install: [], unsync: [] }, { reminder: true, autoRefresh: false }));
    mount();
    await screen.findAllByText("内置价目表");
    expect(screen.queryByText(/检测到 2 个模型有价格更新/)).toBeNull();
  });

  it("keeps the controls and explanation when price sync is disabled", async () => {
    mock((url) => {
      if (url === "/api/features")
        return response({
          data: [
            {
              key: "prices.sync",
              name: "价格同步",
              description: "价格同步",
              lifecycle: "standard",
              control: { type: "toggle" },
              value: false,
              default_value: false,
              enabled: false,
              source: "database",
              revision: 1,
              default_enabled: false,
              local_surface: "/system/models#prices",
            },
          ],
        });
      return undefined;
    });
    mount();
    expect(await screen.findByText(/价格同步已关闭/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "更新数据源" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("switch", { name: "开启 价格同步" })).toBeTruthy();
  });
});
