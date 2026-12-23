// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mainSections, pageTitleFor } from "../../app/system-nav";
import type { DownstreamKey } from "../keys/api";
import type { Upstream } from "../upstreams/api";
import {
  basePayloads,
  demoUpstream,
  mockTransport,
  record,
  renderLivePage,
} from "./live-page-harness";
import { resetLiveTransport } from "./transport";

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.unstubAllGlobals();
});

describe("live navigation", () => {
  it("promotes the live views to top-level pages and keeps 7 stable entries", () => {
    expect(mainSections.map((section) => section.label)).toEqual([
      "总览",
      "会话",
      "上游",
      "记录",
      "分析",
      "运行态",
      "系统",
    ]);
    expect(mainSections.find((section) => section.label === "会话")?.to).toBe("/live/sessions");
    expect(pageTitleFor("/live/sessions")).toBe("会话");
    expect(pageTitleFor("/live/records")).toBe("记录");
  });
});

describe("live page", () => {
  it("keeps the primary view short and exposes secondary views", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    expect(await screen.findByText("1,840")).toBeTruthy();
    for (const title of ["24h KPI", "活动图与在途时间线", "工作集", "实时记录"])
      expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "模型性能" })).toBeNull();
    await act(async () => {
      await router.navigate(`/live/analytics${router.state.location.search}`);
    });
    await act(async () => {
      await router.navigate("/live/analytics");
    });
    for (const title of ["模型性能", "错误原因", "热图"])
      expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    await act(async () => {
      await router.navigate("/live/operations");
    });
    for (const title of ["数据新鲜度", "路由与尝试", "出站代理运行态", "核心状态"])
      expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    expect(screen.queryByText("加载中")).toBeNull();
    expect(screen.getAllByText("实时").length).toBeGreaterThan(0);
  });

  it("keeps one live connection while switching top-level live pages", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    expect(transport.calls.length).toBe(1);
    for (const path of [
      "/live/sessions",
      "/live/records",
      "/live/analytics",
      "/live/operations",
      "/upstreams",
    ]) {
      await act(async () => {
        await router.navigate(path);
      });
      await waitFor(() => expect(router.state.location.pathname).toBe(path));
    }
    expect(transport.calls.length).toBe(1);
  });

  it("shows one delegated tooltip for heatmap cells without native titles", async () => {
    const transport = mockTransport(basePayloads());
    const { container, router } = renderLivePage(transport);
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate("/live/analytics");
    });
    await screen.findByRole("heading", { name: "热图" });
    const cell = container.querySelector<HTMLElement>(".heatmap-grid td[data-tip]");
    expect(cell).not.toBeNull();
    expect(container.querySelectorAll(".heatmap-grid td[title]").length).toBe(0);
    if (!cell) throw new Error("heatmap cell is missing its tooltip label");

    fireEvent.pointerOver(cell, { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe(cell.dataset.tip);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  });

  it("freezes the list on pause, counts new records and keeps them after resume", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate("/live/records");
    });
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    act(() => {
      transport.push({
        type: "live",
        topic: "live.records",
        cursor: "records:2",
        payload: { records: [record(2), record(3)] },
      });
    });
    expect(await screen.findByText("已暂停 · 新增 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看实时记录 demo-event-3" })).toBeTruthy();
  });

  it("shows in-flight rows by default and hides them behind a status filter", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate(`/live/records${router.state.location.search}`);
    });

    expect(await screen.findByLabelText("查看在途请求 demo-active-1")).toBeTruthy();
    expect(screen.queryByText(/新增 \d+ 条实时请求/)).toBeNull();
    // The old standalone switch is gone; a status filter is the only way to a
    // terminal-only view, and it alone hides in-flight rows (REQ-LIVE-031).
    expect(screen.queryByRole("button", { name: "仅终态" })).toBeNull();

    fireEvent.click(await screen.findByRole("combobox", { name: "结果分类" }));
    fireEvent.click(await screen.findByRole("option", { name: "成功" }));
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("status")).toBe("success"),
    );
    expect(screen.queryByLabelText("查看在途请求 demo-active-1")).toBeNull();
    expect(await screen.findByLabelText("查看实时记录 demo-event-0")).toBeTruthy();
    expect(
      screen.getByText("结果分类或 HTTP 状态筛选只匹配终态记录，在途行暂时隐藏。"),
    ).toBeTruthy();
  });

  it("restores the in-flight rows when the status filter is cleared", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport, "/live/records?status=success");

    expect(await screen.findByLabelText("查看实时记录 demo-event-0")).toBeTruthy();
    expect(screen.queryByLabelText("查看在途请求 demo-active-1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    expect(await screen.findByLabelText("查看在途请求 demo-active-1")).toBeTruthy();
  });

  it("resubscribes with record filters", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport, undefined, {
      models: [{ model_id: "atlas-1" }],
    });
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate(`/live/records${router.state.location.search}`);
    });
    // 模型筛选也是带面板内搜索的下拉。
    fireEvent.click(await screen.findByRole("combobox", { name: "模型" }));
    fireEvent.click(await screen.findByRole("option", { name: "atlas-1" }));
    await waitFor(() => expect(transport.calls.length).toBeGreaterThan(1));
    const latest = transport.calls[transport.calls.length - 1];
    const records = latest.topics.find((topic) => topic.name === "live.records");
    expect(records?.params).toEqual(
      expect.objectContaining({
        limit: 50,
        filters: expect.objectContaining({ model: ["atlas-1"] }),
      }),
    );
  });

  it("记录筛选的上游与下游 Key 是可搜索下拉，提交的是记录 ID", async () => {
    const transport = mockTransport(basePayloads());
    const upstream: Upstream = {
      id: "demo-scene-upstream-2",
      name: "Orion 备用上游",
      kind: "api_key",
      base_url: "https://upstream.invalid/v1",
      auth_style: "bearer",
      enabled: true,
      egress_proxy_ids: [],
      egress_selection: "sticky",
      models: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const key: DownstreamKey = {
      id: "demo-scene-key-2",
      name: "demo-scene-review",
      key_prefix: "tne_demo_scene_rev_b81c",
      enabled: true,
      allowed_models: ["*"],
      max_inflight: 8,
      created_at: new Date().toISOString(),
    };
    const otherKey: DownstreamKey = {
      id: "demo-scene-key-9",
      name: "demo-scene-other",
      key_prefix: "tne_demo_other_zzzz",
      enabled: true,
      allowed_models: ["*"],
      max_inflight: 8,
      created_at: new Date().toISOString(),
    };
    const { router } = renderLivePage(transport, undefined, {
      upstreams: [upstream],
      keys: [key, otherKey],
    });
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate(`/live/records${router.state.location.search}`);
    });
    // 用 key 值（key_prefix）搜索，命中的是 demo-scene-review。
    const keyField = await screen.findByRole("combobox", { name: "下游 Key" });
    fireEvent.click(keyField);
    // 选项来自 /api/downstream-keys：等两份 key 都加载出来再搜，
    // 空值项（全部 Key）从一开始就在，不能拿它当加载完成的信号。
    await screen.findByRole("option", { name: /demo-scene-other/ });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("搜索名称、ID 或 key 值"), {
      target: { value: "tne_demo_scene_rev" },
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(await screen.findByRole("option", { name: /demo-scene-review/ }));
    expect(keyField.textContent).toBe("demo-scene-review");
    fireEvent.click(keyField);
    const upstreamField = screen.getByRole("combobox", { name: "上游" });
    fireEvent.click(upstreamField);
    fireEvent.click(await screen.findByRole("option", { name: /Orion 备用上游/ }));
    expect(upstreamField.textContent).toBe("Orion 备用上游");
    fireEvent.click(upstreamField);
    await waitFor(() => expect(transport.calls.length).toBeGreaterThan(1));
    const latest = transport.calls[transport.calls.length - 1];
    const records = latest.topics.find((topic) => topic.name === "live.records");
    expect(records?.params).toEqual(
      expect.objectContaining({
        filters: expect.objectContaining({
          downstream_key: ["demo-scene-key-2"],
          upstream: ["demo-scene-upstream-2"],
        }),
      }),
    );
  });

  it("shows empty states instead of fabricated charts", async () => {
    const payloads = basePayloads();
    payloads["live.summary"] = {
      totals: {
        requests: 0,
        success_requests: 0,
        failure_requests: 0,
        cost_usd: 0,
        total_tokens: 0,
      },
      rates: { tpm: 0, spend_per_min: 0 },
      active: { inflight: 0, queued: 0, parallel_conversations: 0 },
    };
    payloads["live.records"] = { records: [], next_cursor: null };
    payloads["live.conversations"] = { conversations: [], has_more: false };
    payloads["live.models"] = { models: [] };
    payloads["live.errors"] = {
      scope: "service",
      total_failures: 0,
      actionable_failure_rate: null,
      top: [],
    };
    payloads["live.routing"] = { decisions: [] };
    payloads["live.egress"] = { profiles: [] };
    payloads["live.active"] = { records: [] };
    payloads["live.timeseries"] = { points: [] };
    payloads["live.heatmap"] = { points: [] };
    const transport = mockTransport(payloads);
    const { router } = renderLivePage(transport);
    expect(
      await screen.findByText("当前范围没有请求；新的终态事件到达后会绘制活动图。"),
    ).toBeTruthy();
    expect(screen.getByText("当前筛选没有实时记录")).toBeTruthy();
    expect(screen.getByText("当前没有实时会话")).toBeTruthy();
    await act(async () => {
      await router.navigate(`/live/operations${router.state.location.search}`);
    });
    expect(await screen.findByText("尚无出站代理档案")).toBeTruthy();
  });

  it("marks a detached usage spool instead of showing an empty one", async () => {
    const base = basePayloads();
    const system = base["live.system"] as {
      spool: Record<string, unknown>;
      instances: Array<Record<string, unknown>>;
    };
    const transport = mockTransport({
      ...base,
      "live.system": {
        ...system,
        spool: { ...system.spool, attached: false },
        instances: system.instances.map((instance) => ({ ...instance, spool_attached: false })),
      },
    });
    renderLivePage(transport);
    expect((await screen.findAllByText("未挂载")).length).toBeGreaterThan(0);
  });

  it("keeps other regions updating when one topic is unavailable", async () => {
    const transport = mockTransport(basePayloads(), ["live.errors"]);
    const { router } = renderLivePage(transport);
    expect(await screen.findByText("1,840")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "24h KPI" })).toBeTruthy();
    await act(async () => {
      await router.navigate(`/live/analytics${router.state.location.search}`);
    });
    expect(await screen.findByText("该数据区域暂不可用")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "重试该区域" }).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "模型性能" })).toBeTruthy();
  });

  it("renders routing candidates, lanes and upstream usage aggregates", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate(`/live/operations${router.state.location.search}`);
    });
    expect(await screen.findByText(/演示上游 · 可用/)).toBeTruthy();
    expect(screen.getByText(/代理不可用/)).toBeTruthy();
    expect(screen.getByText(/决策 1 · 成功 1 · 失败 0/)).toBeTruthy();
    await act(async () => {
      await router.navigate("/upstreams");
    });
    expect(await screen.findByText("演示上游")).toBeTruthy();
    expect(screen.getByText("620ms")).toBeTruthy();
    expect(screen.getByText("$12.40")).toBeTruthy();
    expect(screen.getByText("demo-call-request-1")).toBeTruthy();
    // The card opens the upstream detail page instead of filtering records in
    // place, so its label names the destination (REQ-LIVE-025).
    fireEvent.click(screen.getByRole("button", { name: "打开上游 演示上游 详情" }));
    expect(await screen.findByText("上游详情页")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/upstreams/demo-upstream-1/conversations");
    expect(router.state.location.state).toEqual({ upstreamDetailFrom: "live" });
  });

  // The routing decision opens its own drawer, and its only way out is the
  // record history. This pins the deep link and the context the drawer keeps.
  it("opens the routing decision drawer with its request deep link", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate(`/live/operations${router.state.location.search}`);
    });
    fireEvent.click(await screen.findByRole("button", { name: "查看路由决策 demo-record-0" }));
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getByRole("heading", { name: "路由决策" })).toBeTruthy();
    // The decision's own context survives in the drawer.
    expect(within(drawer).getByText("候选上游")).toBeTruthy();
    expect(
      within(drawer).getByRole("link", { name: "在记录历史中查看" }).getAttribute("href"),
    ).toBe("/live/records?mode=history&request=demo-record-0");
  });

  it("shows unknown usage and calls instead of zeros when the payload carries none", async () => {
    const payloads = basePayloads();
    const upstreams = payloads["live.upstreams"] as { upstreams: Array<Record<string, unknown>> };
    upstreams.upstreams[0] = {
      ...upstreams.upstreams[0],
      usage: null,
      inflight: null,
      recent: null,
    };
    const { router } = renderLivePage(mockTransport(payloads));
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate("/upstreams");
    });
    expect(await screen.findByText("演示上游")).toBeTruthy();
    expect(screen.getByText("所选窗口用量未知")).toBeTruthy();
    expect(screen.getByText("调用记录不可用")).toBeTruthy();
    expect(screen.queryByText(/成功 0/)).toBeNull();
  });

  it("shows unknown inflight for cores the hub cannot poll", async () => {
    const payloads = basePayloads();
    const system = payloads["live.system"] as Record<string, unknown> & {
      instances: Array<Record<string, unknown>>;
    };
    system.instances = [
      {
        instance_id: "core-running",
        state: "running",
        weight: 100,
        inflight: 3,
        live_supported: true,
        config_revision: 12,
        heartbeat_age_ms: 1_000,
        spool_attached: true,
      },
      {
        instance_id: "core-old",
        state: "running",
        weight: 100,
        inflight: 0,
        live_supported: false,
        config_revision: 11,
        heartbeat_age_ms: 1_000,
        spool_attached: true,
      },
      {
        instance_id: "core-draining",
        state: "draining",
        weight: 0,
        inflight: 0,
        live_supported: true,
        config_revision: 13,
        heartbeat_age_ms: 1_000,
        spool_attached: true,
      },
      {
        instance_id: "core-unknown",
        state: "unknown",
        weight: 100,
        inflight: 0,
        live_supported: true,
        config_revision: 14,
        heartbeat_age_ms: 9_000,
        spool_attached: true,
      },
    ];
    const { router } = renderLivePage(mockTransport(payloads));
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate(`/live/operations${router.state.location.search}`);
    });

    const freshness = (await screen.findByRole("heading", { name: "数据新鲜度" })).closest(
      "section",
    );
    expect(freshness).not.toBeNull();
    const freshnessView = within(freshness as HTMLElement);
    for (const id of ["core-old", "core-draining", "core-unknown"]) {
      const row = freshnessView.getByText(id).nextElementSibling;
      expect(row?.textContent).toContain("在途 未知");
    }
    expect(freshnessView.getByText("core-running").nextElementSibling?.textContent).toContain(
      "在途 3",
    );

    const cores = (await screen.findByRole("heading", { name: "核心状态" })).closest("section");
    expect(cores).not.toBeNull();
    const coresView = within(cores as HTMLElement);
    for (const id of ["core-old", "core-draining", "core-unknown"]) {
      const card = coresView.getByText(id).closest("article");
      expect(card).not.toBeNull();
      expect(within(card as HTMLElement).getByText("在途").parentElement?.textContent).toContain(
        "未知",
      );
    }
    const runningCard = coresView.getByText("core-running").closest("article");
    expect(runningCard).not.toBeNull();
    expect(
      within(runningCard as HTMLElement).getByText("在途").parentElement?.textContent,
    ).toContain("3");
  });

  it("opens a metadata-only record drawer", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("button", { name: "查看实时记录 demo-event-0" }));
    expect(await screen.findByRole("heading", { name: "实时记录详情" })).toBeTruthy();
    expect(screen.getByText("端点")).toBeTruthy();
    expect(screen.getByText("/v1/chat/completions")).toBeTruthy();
    expect(document.querySelector("pre")).toBeNull();
    expect(document.querySelector("textarea")).toBeNull();
    expect(screen.getByRole("link", { name: "在记录历史中查看" }).getAttribute("href")).toBe(
      "/live/records?mode=history&request=demo-record-0",
    );
  });

  it("keeps the card's affinity chips and deep-links the affinity action", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    const conversations = transport.calls[0]?.topics.find(
      (topic) => topic.name === "live.conversations",
    );
    expect(conversations?.params?.sort).toBe("last_invocation");
    await act(async () => {
      await router.navigate("/live/sessions");
    });
    // The card carries the affinity chip only: neither the downstream key nor
    // the model list belongs on its main information line.
    const chips = await screen.findByRole("button", { name: "各模型的有效亲和目标" });
    expect(chips.querySelector(".upstream-chip-label")?.textContent).toBe("演示上游");
    expect(chips.querySelector(".affinity-chip")?.getAttribute("title")).toBeNull();
    expect(chips.querySelector(".affinity-chip .sr-only")?.textContent).toBe("atlas-1 · 演示上游");
    expect(screen.queryByText(/下游 Key demo-key-1/)).toBeNull();
    // 亲和 is a page, not a dialog: the panel lives on the addressable detail
    // page, so a refresh or a shared link restores the same view (REQ-LIVE-029).
    fireEvent.click(screen.getByRole("button", { name: "更多会话操作" }));
    fireEvent.click(await screen.findByRole("button", { name: "亲和" }));
    expect(await screen.findByText("会话详情页")).toBeTruthy();
  });

  it("restores a shared URL's records filters, sort and windows", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(
      transport,
      "/live/records?status=upstream_error&upstream=demo-upstream-1&sort=cost&window=48h&upstream_window=1w&error_scope=client",
      { upstreams: [demoUpstream("demo-upstream-1", "演示上游")] },
    );
    // A copied link must open the same filtered list, not just the same tab.
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-0" })).toBeTruthy();
    const topics = transport.calls[0]?.topics ?? [];
    expect(topics.find((topic) => topic.name === "live.records")?.params).toEqual(
      expect.objectContaining({
        limit: 50,
        filters: expect.objectContaining({
          status: ["upstream_error"],
          upstream: ["demo-upstream-1"],
        }),
      }),
    );
    expect(topics.find((topic) => topic.name === "live.conversations")?.params).toEqual(
      expect.objectContaining({ sort: "cost" }),
    );
    expect(topics.find((topic) => topic.name === "live.summary")?.params).toEqual(
      expect.objectContaining({ window: "48h" }),
    );
    expect(topics.find((topic) => topic.name === "live.errors")?.params).toEqual(
      expect.objectContaining({ scope: "client" }),
    );
    expect(topics.find((topic) => topic.name === "live.routing")?.params).toEqual(
      expect.objectContaining({ window: "48h" }),
    );
    expect(topics.find((topic) => topic.name === "live.upstreams")?.params).toEqual(
      expect.objectContaining({ window: "1w" }),
    );
    // The controls read the same state back out of the address bar.
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "上游" }).textContent).toContain("演示上游"),
    );
    expect(screen.getByRole("combobox", { name: "结果分类" }).textContent).toContain("上游错误");

    // A default value is written as absent, so the URL stays clean.
    await act(async () => {
      await router.navigate(`/live${router.state.location.search}`);
    });
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("view")).toBeNull(),
    );
    const shared = new URLSearchParams(router.state.location.search);
    for (const key of ["upstream", "status", "sort", "window", "upstream_window", "error_scope"])
      expect(shared.get(key), key).not.toBeNull();
    // The conversation sort is the URL's, too.
    await act(async () => {
      await router.navigate(`/live/sessions${router.state.location.search}`);
    });
    expect((await screen.findByLabelText("会话排序")).textContent).toBe("费用");
    await act(async () => {
      await router.navigate(`/live/records${router.state.location.search}`);
    });

    // Applying a filter writes it back, keeping the rest of the shared state.
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "gateway" } });
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("source")).toBe("gateway"),
    );
    const applied = new URLSearchParams(router.state.location.search);
    expect(applied.get("status")).toBe("upstream_error");
    expect(applied.get("upstream")).toBe("demo-upstream-1");
    expect(applied.get("sort")).toBe("cost");
    await waitFor(() => {
      const records = transport.calls.at(-1)?.topics.find((topic) => topic.name === "live.records");
      expect(records?.params).toEqual(
        expect.objectContaining({ filters: expect.objectContaining({ source: "gateway" }) }),
      );
    });

    // Clearing the form drops every filter key from the URL.
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("status")).toBeNull(),
    );
    const cleared = new URLSearchParams(router.state.location.search);
    for (const key of [
      "model",
      "resolved_model",
      "upstream",
      "status",
      "http_status",
      "downstream_key",
      "source",
    ])
      expect(cleared.get(key), key).toBeNull();
  });

  it("resubscribes windowed topics when the workspace selector changes", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    expect(new URLSearchParams(router.state.location.search).get("window")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "5m" }));
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("window")).toBe("5m"),
    );
    const latest = transport.calls.at(-1);
    if (!latest) throw new Error("live transport was not opened");
    for (const name of ["live.summary", "live.conversations", "live.routing", "live.timeseries"]) {
      expect(latest.topics.find((topic) => topic.name === name)?.params).toEqual(
        expect.objectContaining({ window: "5m" }),
      );
    }
    expect(latest.topics.find((topic) => topic.name === "live.upstreams")?.params).toEqual(
      expect.objectContaining({ window: "24h" }),
    );
  });

  it("restores the filtered records list on Back and Forward", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(
      transport,
      ["/live/records?status=upstream_error&upstream=demo-upstream-1", "/live"],
      { upstreams: [demoUpstream("demo-upstream-1", "演示上游")] },
    );
    expect(await screen.findByText("1,840")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/live");
    // Back lands on the shared, filtered URL: the page reads it again instead
    // of keeping the mount-time view in component state.
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => expect(router.state.location.pathname).toBe("/live/records"));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "上游" }).textContent).toContain("演示上游"),
    );
    await waitFor(() => {
      const records = transport.calls.at(-1)?.topics.find((topic) => topic.name === "live.records");
      expect(records?.params).toEqual(
        expect.objectContaining({
          filters: expect.objectContaining({
            status: ["upstream_error"],
            upstream: ["demo-upstream-1"],
          }),
        }),
      );
    });
    // Forward returns to the clean default URL.
    await act(async () => {
      await router.navigate(1);
    });
    await waitFor(() => expect(router.state.location.pathname).toBe("/live"));
    expect(new URLSearchParams(router.state.location.search).get("view")).toBeNull();
    await waitFor(() => {
      const records = transport.calls.at(-1)?.topics.find((topic) => topic.name === "live.records");
      expect(records?.params).toEqual(
        expect.objectContaining({ filters: expect.objectContaining({ status: [], upstream: [] }) }),
      );
    });
  });

  it("leaves the missing conversation unnamed when the working set is capped", async () => {
    const base = basePayloads();
    const conversations = base["live.conversations"] as { captured_at: string };
    const transport = mockTransport({
      ...base,
      // `has_more` says the payload is incomplete while the conversation the
      // viewer came for is absent: today the page shows the empty state and
      // claims nothing about the missing row.
      "live.conversations": {
        conversations: [],
        has_more: true,
        captured_at: conversations.captured_at,
      },
    });
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    await act(async () => {
      await router.navigate("/live/sessions");
    });
    expect(await screen.findByText("当前没有实时会话")).toBeTruthy();
    // No partial list is implied over an empty one.
    expect(screen.queryByText(/继续加载/)).toBeNull();
  });
});
