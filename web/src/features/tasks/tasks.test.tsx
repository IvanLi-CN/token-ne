// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import { ScheduledTasksSection } from "./tasks";

function TaskPage() {
  return <ScheduledTasksSection />;
}

const timestamp = "2026-11-22T00:00:00Z";
const task = {
  key: "proxy.subscription.refresh",
  kind: "proxy.subscription.refresh",
  subject_id: null,
  interval_seconds: 3600,
  cron_expression: "*/7 * * * *",
  enabled: true,
  next_run_at: "2026-11-22T01:00:00Z",
  last_started_at: timestamp,
  last_finished_at: timestamp,
  last_status: "succeeded",
  last_error: null,
  consecutive_failures: 0,
  created_at: timestamp,
  updated_at: timestamp,
};
const subscription = {
  id: "sub-1",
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
};
const run = {
  id: "run-1",
  task_key: task.key,
  trigger: "manual",
  status: "succeeded",
  started_at: timestamp,
  finished_at: "2026-11-22T00:00:01Z",
  summary: { Discovered: 3, Added: 1, Updated: 2, Missing: 0, Rejected: 0 },
  error: null,
};
const manyRuns = Array.from({ length: 15 }, (_, index) => ({
  ...run,
  id: `run-${index}`,
  started_at: `2026-11-22T00:${String(index).padStart(2, "0")}:00Z`,
  finished_at: `2026-11-22T00:${String(index).padStart(2, "0")}:01Z`,
}));

const recalcBatch = {
  id: "recalc-1",
  origin: "correction" as const,
  requested_models: ["demo-model"],
  all_models: false,
  force: false,
  status: "running" as const,
  created_at: timestamp,
  updated_at: timestamp,
  jobs: [
    {
      id: "job-1",
      batch_id: "recalc-1",
      model_id: "demo-model",
      force: false,
      target_version: 1,
      status: "running" as const,
      scanned: 1,
      updated: 1,
      skipped: 0,
      unknown: 0,
    },
  ],
};

const planTasks = [
  {
    task_type: "proxy.subscription.refresh",
    label: "订阅更新",
    group_key: "proxy",
    group_label: "代理",
    lane: "scheduled",
    triggerable: true,
    trigger_params: [],
  },
  {
    task_type: "pricing.recalc",
    label: "费用重算",
    group_key: "system",
    group_label: "系统",
    lane: "scheduled",
    triggerable: true,
    trigger_params: [],
  },
];

function response(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mount() {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: TaskPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("scheduled tasks page", () => {
  it("shows the task, subject and manual run result", async () => {
    const fetch = vi.fn((url: string, init: RequestInit = {}) => {
      if (url === "/api/plan-tasks") return Promise.resolve(response({ items: planTasks }));
      if (url === "/api/scheduled-tasks") return Promise.resolve(response({ data: [task] }));
      if (url === "/api/pricing/recalc/batches") return Promise.resolve(response({ data: [] }));
      if (url === "/api/proxy-subscriptions")
        return Promise.resolve(response({ data: [subscription] }));
      if (url.startsWith("/api/scheduled-task-runs"))
        return Promise.resolve(response({ data: [run] }));
      if (url.startsWith(`/api/scheduled-tasks/${encodeURIComponent(task.key)}/runs`))
        return Promise.resolve(response({ data: [run] }));
      if (
        url === `/api/scheduled-tasks/${encodeURIComponent(task.key)}/run` &&
        init.method === "POST"
      )
        return Promise.resolve(response({ run, task }));
      if (url === `/api/scheduled-tasks/${encodeURIComponent(task.key)}` && init.method === "PATCH")
        return Promise.resolve(
          response({ ...task, cron_expression: JSON.parse(String(init.body)).cron_expression }),
        );
      return Promise.resolve(
        response(
          { error: { code: "not_found", message: "no fixture", request_id: "t", details: [] } },
          404,
        ),
      );
    });
    vi.stubGlobal("fetch", fetch);
    mount();
    expect((await screen.findAllByText("全部订阅")).length).toBeGreaterThan(0);
    const allRunsCalls = () =>
      fetch.mock.calls.filter(([url]) => String(url).startsWith("/api/scheduled-task-runs")).length;
    const runsBefore = allRunsCalls();
    fireEvent.click(screen.getAllByRole("button", { name: "立即运行 订阅更新" })[0]);
    expect(await screen.findByRole("menuitem", { name: "立即运行" })).toBeTruthy();
    expect(fetch).not.toHaveBeenCalledWith(
      `/api/scheduled-tasks/${encodeURIComponent(task.key)}/run`,
      expect.anything(),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "立即运行" }));
    expect(await screen.findByText(/手动运行完成/)).toBeTruthy();
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        `/api/scheduled-tasks/${encodeURIComponent(task.key)}/run`,
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(await screen.findByText("手动")).toBeTruthy();
    expect(await screen.findByText(/发现 3/)).toBeTruthy();
    // 手动运行后执行记录必须失效重取，不能停留在旧历史。
    await waitFor(() => expect(allRunsCalls()).toBeGreaterThan(runsBefore));
  });

  it("resets the run pager when a task is selected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url === "/api/plan-tasks") return Promise.resolve(response({ items: planTasks }));
        if (url === "/api/scheduled-tasks") return Promise.resolve(response({ data: [task] }));
        if (url === "/api/proxy-subscriptions")
          return Promise.resolve(response({ data: [subscription] }));
        if (url.startsWith("/api/scheduled-task-runs"))
          return Promise.resolve(response({ data: manyRuns }));
        return Promise.resolve(
          response({ error: { code: "not_found", message: "no fixture" } }, 404),
        );
      }),
    );
    mount();
    expect(await screen.findByText("共 15 条 · 第 1/2 页")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByText("共 15 条 · 第 2/2 页")).toBeTruthy();
    const [taskList] = screen.getAllByRole("list", { name: "计划任务列表" });
    fireEvent.click(within(taskList).getByRole("button", { name: /全部订阅/ }));
    expect(await screen.findByText("共 15 条 · 第 1/2 页")).toBeTruthy();
  });

  it("edits a task cron from the task page", async () => {
    const fetch = vi.fn((url: string, init: RequestInit = {}) => {
      if (url === "/api/plan-tasks") return Promise.resolve(response({ items: planTasks }));
      if (url === "/api/scheduled-tasks") return Promise.resolve(response({ data: [task] }));
      if (url === "/api/pricing/recalc/batches") return Promise.resolve(response({ data: [] }));
      if (url === "/api/proxy-subscriptions")
        return Promise.resolve(response({ data: [subscription] }));
      if (url.startsWith("/api/scheduled-task-runs"))
        return Promise.resolve(response({ data: [run] }));
      if (url === `/api/scheduled-tasks/${encodeURIComponent(task.key)}` && init.method === "PATCH")
        return Promise.resolve(
          response({ ...task, cron_expression: JSON.parse(String(init.body)).cron_expression }),
        );
      return Promise.resolve(
        response({ error: { code: "not_found", message: "no fixture" } }, 404),
      );
    });
    vi.stubGlobal("fetch", fetch);
    mount();
    fireEvent.click((await screen.findAllByRole("button", { name: "配置 订阅更新 频率" }))[0]);
    const dialog = await screen.findByRole("dialog", { name: "任务频率设置" });
    fireEvent.change(within(dialog).getByLabelText("自定义 cron 表达式"), {
      target: { value: "*/10 * * * *" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存频率" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fetch).toHaveBeenCalledWith(
      `/api/scheduled-tasks/${encodeURIComponent(task.key)}`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ cron_expression: "*/10 * * * *" }),
      }),
    );
  });
  it("lists correction recalculation tasks with a detail link", async () => {
    const fetch = vi.fn((url: string, init: RequestInit = {}) => {
      if (url === "/api/plan-tasks") return Promise.resolve(response({ items: planTasks }));
      if (url === "/api/scheduled-tasks") return Promise.resolve(response({ data: [task] }));
      if (url === "/api/pricing/recalc/batches")
        return Promise.resolve(response({ data: [recalcBatch] }));
      if (url === "/api/pricing/recalc" && init.method === "POST")
        return Promise.resolve(response(recalcBatch, 202));
      if (url === "/api/proxy-subscriptions")
        return Promise.resolve(response({ data: [subscription] }));
      if (url.startsWith("/api/scheduled-task-runs"))
        return Promise.resolve(response({ data: [run] }));
      return Promise.resolve(
        response({ error: { code: "not_found", message: "no fixture" } }, 404),
      );
    });
    vi.stubGlobal("fetch", fetch);
    mount();
    expect((await screen.findAllByText("费用重算")).length).toBeGreaterThan(0);
    const link = await screen.findByRole("link", { name: "查看进度" });
    expect(link.getAttribute("href")).toBe("/system/tasks/recalc/recalc-1");
    expect(screen.getAllByText(/归属更正/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole("button", { name: "立即运行 费用重算" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "费用重算参数" });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建重算批次" }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            url === "/api/pricing/recalc" && (init as RequestInit | undefined)?.method === "POST",
        ),
      ).toBe(true),
    );
    expect(await screen.findByText("已创建费用重算批次。")).toBeTruthy();
  });
});
