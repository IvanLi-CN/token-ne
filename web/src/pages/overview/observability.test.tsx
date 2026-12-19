// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { AppProviders } from "../../app/providers";
import { createAppRouter, routes } from "../../app/router";
import { resetLiveTransport, setLiveTransport } from "../../features/live/transport";
import { createQueryClient } from "../../lib/query-client";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
const emptyCores = { instances: [], versions: [], deployments: [] };
const coreVersion = {
  id: "ver-1",
  version: "1.0.0",
  image_ref: "ghcr.io/ivanli-cn/token-ne-core:1.0.0",
  image_digest: "sha256:blocked",
  protocol_version: 1,
  config_schema_min: 1,
  config_schema_max: 1,
};
const blocked = {
  id: "core-1",
  version: "1.0.0",
  container_name: "core-old",
  state: "stopped",
  weight: 0,
  inflight: 0,
};
const request = {
  event_id: "event-1",
  request_id: "req-1",
  occurred_at: "2026-11-20T12:00:00Z",
  endpoint: "/v1/responses",
  requested_model: "model-first",
  outcome: "upstream_error",
  attempt_count: 3,
  http_status: 503,
};

function mock(
  override: (url: URL, options?: RequestInit) => Response | undefined = () => undefined,
) {
  const fetcher = vi.fn((input: string, options?: RequestInit) => {
    const url = new URL(input, "http://test.local");
    const reply = override(url, options);
    if (reply) return Promise.resolve(reply);
    if (url.pathname === "/api/auth/me")
      return Promise.resolve(json({ id: "admin-1", username: "operator" }));
    if (url.pathname === "/api/overview")
      return Promise.resolve(json({ requests: 0, success_rate: 0, p95_latency_ms: 0 }));
    if (url.pathname === "/api/cores") return Promise.resolve(json(emptyCores));
    return Promise.resolve(json({ data: [] }));
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
function mount(path: string, browser = false) {
  setLiveTransport(() => ({ close() {} }));
  if (browser) window.history.replaceState(null, "", path);
  const router = browser
    ? createAppRouter()
    : createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <AppProviders client={createQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}
afterEach(() => {
  cleanup();
  resetLiveTransport();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

it("keeps the empty overview free of zero success or latency claims", async () => {
  mock();
  mount("/?scope=history");
  const activity = await screen.findByRole("region", { name: "活动概览" });
  expect(await within(activity).findByText("当前范围没有请求")).toBeTruthy();
  expect(within(activity).queryByText("0%")).toBeNull();
  expect(within(activity).queryByText("0 ms")).toBeNull();
});

it("shows and retries an overview API error", async () => {
  let broken = true;
  mock((url) =>
    url.pathname === "/api/overview" && broken
      ? json({ error: { message: "数据库暂不可用" } }, 422)
      : undefined,
  );
  mount("/?scope=history");
  const activity = await screen.findByRole("region", { name: "活动概览" });
  expect(await within(activity).findByText("数据库暂不可用")).toBeTruthy();
  broken = false;
  fireEvent.click(within(activity).getByRole("button", { name: "重试" }));
  expect(await within(activity).findByText("当前范围没有请求")).toBeTruthy();
});

it("uses opaque cursors, returns to page one on filter change, and separates gateway and upstream errors", async () => {
  const fetcher = mock((url) => {
    if (url.pathname === "/api/requests/req-1")
      return json({
        ...request,
        total_tokens: 42,
        status_rewritten_from: 429,
        error_class: "upstream_http_error",
        error_message: "upstream returned an error status",
        upstream_error_code: "rate_limit_exceeded",
        upstream_error_type: "rate_limit_error",
        upstream_error_message: "credential=secret-value",
        messages: ["hidden-body"],
      });
    if (url.pathname === "/api/requests") {
      if (url.searchParams.get("model") === "filtered") return json({ data: [] });
      return url.searchParams.has("cursor")
        ? json({ data: [{ ...request, event_id: "event-2", requested_model: "model-second" }] })
        : json({ data: [request], next_cursor: "opaque+/=" });
    }
    if (url.pathname === "/api/models") return json({ data: [{ model_id: "filtered" }] });
  });
  const router = mount("/live/records?mode=history");
  fireEvent.click(await screen.findByRole("button", { name: "查看请求 req-1" }));
  const dialog = await screen.findByRole("dialog", { name: "请求详情" });
  const chain = await within(dialog).findByLabelText("失败因果链");
  expect(within(chain).getByText("429")).toBeTruthy();
  expect(within(chain).getByText("rate_limit_exceeded")).toBeTruthy();
  expect(within(chain).getByText("upstream returned an error status")).toBeTruthy();
  expect(within(chain).getByText("credential=secret-value")).toBeTruthy();
  expect(within(chain).getByText(/可能包含敏感内容/)).toBeTruthy();
  expect(within(dialog).queryByText("hidden-body")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(await screen.findByRole("button", { name: "下一页" }));
  expect(await screen.findByText("model-second")).toBeTruthy();
  expect(
    fetcher.mock.calls.some(
      ([url]) => new URL(url, "http://test.local").searchParams.get("cursor") === "opaque+/=",
    ),
  ).toBe(true);
  fireEvent.click(await screen.findByRole("combobox", { name: "模型" }));
  fireEvent.click(await screen.findByRole("option", { name: "filtered" }));
  fireEvent.click(await screen.findByRole("combobox", { name: "HTTP 状态" }));
  fireEvent.click(await screen.findByRole("option", { name: /503/ }));
  await waitFor(() => {
    const params = new URLSearchParams(router.state.location.search);
    expect(params.getAll("model")).toEqual(["filtered"]);
    expect(params.getAll("http_status")).toEqual(["503"]);
  });
  await screen.findByText("当前筛选没有请求");
  expect(screen.queryByRole("button", { name: "上一页" })).toBeNull();
  await waitFor(() => {
    const requestCalls = fetcher.mock.calls
      .map(([url]) => url as string)
      .filter((url) => url.startsWith("/api/requests?"));
    const latest = requestCalls.at(-1) ?? "";
    expect(latest).toMatch(/model=filtered/);
    expect(latest).toMatch(/status=503/);
    expect(latest).not.toContain("cursor=");
  });
});

it("blocks prune while spool is unconfirmed or still has events", async () => {
  mock((url) =>
    url.pathname === "/api/cores"
      ? json({
          ...emptyCores,
          versions: [coreVersion],
          instances: [blocked, { ...blocked, id: "core-2", container_name: "core-unknown" }],
        })
      : url.pathname === "/api/cores/spool"
        ? json({
            data: [{ instance_id: blocked.id, unacked_events: 9, bytes: 256, dropped_total: 0 }],
          })
        : undefined,
  );
  mount("/system/cores");
  fireEvent.click(await screen.findByRole("button", { name: "展开版本 1.0.0 的实例" }));
  await screen.findByText("Spool 仍有 9 条未确认事件。");
  expect(screen.getByText("尚未确认 spool 已清零。")).toBeTruthy();
  for (const button of screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" }))
    expect(button.disabled).toBe(true);
});

it("blocks prune until the server holds a post-drain zero proof", async () => {
  mock((url) =>
    url.pathname === "/api/cores"
      ? json({
          ...emptyCores,
          versions: [coreVersion],
          instances: [
            {
              ...blocked,
              spool: { instance_id: blocked.id, unacked_events: 0, bytes: 0, dropped_total: 0 },
              draining_started_at: "2026-11-20T12:00:00Z",
            },
            {
              ...blocked,
              id: "core-2",
              container_name: "core-out-of-order",
              spool: {
                instance_id: "core-2",
                unacked_events: 0,
                bytes: 0,
                dropped_total: 0,
              },
              draining_started_at: "2026-11-20T12:00:00Z",
              spool_zero_at: "2026-11-20T11:59:00Z",
            },
          ],
        })
      : undefined,
  );
  mount("/system/cores");
  fireEvent.click(await screen.findByRole("button", { name: "展开版本 1.0.0 的实例" }));
  const triggers = await screen.findAllByRole<HTMLButtonElement>("button", { name: "清理" });
  expect(triggers).toHaveLength(2);
  for (const trigger of triggers) expect(trigger.disabled).toBe(true);
  expect(screen.getAllByText("尚未取得排水后的 spool 清零证明。")).toHaveLength(2);
});

it("prefills the shift dialog with the server's next-stage weights", async () => {
  const deployment = {
    id: "dep-1",
    from_version: "0.1.0",
    to_version: "0.2.0",
    state: "ready",
    target_weights: { old: 100, new: 0 },
    next_weights: { old: 90, new: 10 },
    error: null,
    created_at: "2026-11-20T12:00:00Z",
    updated_at: "2026-11-20T12:00:00Z",
  };
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/cores")
      return json({
        ...emptyCores,
        instances: [
          { ...blocked, id: "old", version: "0.1.0", state: "running", weight: 100 },
          { ...blocked, id: "new", version: "0.2.0", state: "running", weight: 0 },
        ],
        deployments: [deployment],
      });
    if (url.pathname === "/api/cores/spool") return json({ data: [] });
    if (url.pathname === "/api/cores/deployments/dep-1/shift" && options?.method === "POST")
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
  mount("/system/cores/deployments");
  fireEvent.click(await screen.findByRole("button", { name: "切换权重" }));
  const dialog = await screen.findByRole("dialog", { name: "切换权重" });
  expect((within(dialog).getByLabelText("old") as HTMLInputElement).value).toBe("90");
  expect((within(dialog).getByLabelText("new") as HTMLInputElement).value).toBe("10");
  fireEvent.click(within(dialog).getByRole("button", { name: "确认切换权重" }));
  await waitFor(() => {
    expect(
      fetcher.mock.calls.some(
        ([url, options]) =>
          new URL(url, "http://test.local").pathname === "/api/cores/deployments/dep-1/shift" &&
          options?.method === "POST",
      ),
    ).toBe(true);
  });
  const shift = fetcher.mock.calls.find(
    ([url, options]) =>
      new URL(url, "http://test.local").pathname === "/api/cores/deployments/dep-1/shift" &&
      options?.method === "POST",
  );
  expect(JSON.parse(String(shift?.[1]?.body))).toEqual({ weights: { old: 90, new: 10 } });
});

it("confirms core actions, preserves errors, and displays only a server receipt", async () => {
  let reject = true;
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/cores")
      return json({
        ...emptyCores,
        versions: [coreVersion],
        instances: [
          {
            ...blocked,
            spool: { instance_id: blocked.id, unacked_events: 0, bytes: 0, dropped_total: 0 },
            draining_started_at: "2026-11-20T12:00:00Z",
            spool_zero_at: "2026-11-20T12:05:00Z",
          },
        ],
      });
    if (url.pathname === "/api/cores/prune" && options?.method === "POST")
      return reject
        ? json(
            {
              error: {
                code: "spool_not_drained",
                message: "实例有未确认事件",
                details: [{ path: "instance_ids", reason: "spool_not_drained" }],
              },
            },
            409,
          )
        : json({ pruned: [blocked.id] }, 202);
  });
  mount("/system/cores");
  fireEvent.click(await screen.findByRole("button", { name: "展开版本 1.0.0 的实例" }));
  const trigger = await screen.findByRole("button", { name: "清理" });
  fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "清理实例" });
  const posts = () => fetcher.mock.calls.filter(([, options]) => options?.method === "POST");
  expect(posts()).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "确认清理实例" }));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    expect.stringContaining("instance_ids"),
  );
  expect(screen.getByText("缺少排水后的 spool 清零证明")).toBeTruthy();
  expect(screen.queryByText(/已清理实例/)).toBeNull();
  reject = false;
  fireEvent.click(screen.getByRole("button", { name: "确认清理实例" }));
  expect(await screen.findByText("已清理实例 core-1")).toBeTruthy();
  expect(posts()).toHaveLength(2);
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({ instance_ids: [blocked.id] });
});

it("shows one alert when a rejected prune refreshes to an unproven instance", async () => {
  let refreshed = false;
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/cores")
      return json({
        ...emptyCores,
        versions: [coreVersion],
        instances: [
          {
            ...blocked,
            spool: { instance_id: blocked.id, unacked_events: 0, bytes: 0, dropped_total: 0 },
            draining_started_at: "2026-11-20T12:00:00Z",
            ...(refreshed ? {} : { spool_zero_at: "2026-11-20T12:05:00Z" }),
          },
        ],
      });
    if (url.pathname === "/api/cores/prune" && options?.method === "POST") {
      refreshed = true;
      return json(
        {
          error: {
            code: "spool_not_drained",
            message: "spool zero not confirmed after drain",
            details: [{ path: "instance_ids", reason: "spool_not_drained" }],
          },
        },
        409,
      );
    }
  });
  mount("/system/cores");
  fireEvent.click(await screen.findByRole("button", { name: "展开版本 1.0.0 的实例" }));
  fireEvent.click(await screen.findByRole("button", { name: "清理" }));
  const dialog = await screen.findByRole("dialog", { name: "清理实例" });
  fireEvent.click(await within(dialog).findByRole("button", { name: "确认清理实例" }));
  expect(await screen.findByText("缺少排水后的 spool 清零证明")).toBeTruthy();
  await waitFor(() =>
    expect(
      fetcher.mock.calls.filter(
        ([url]) => new URL(String(url), "http://test.local").pathname === "/api/cores",
      ).length,
    ).toBeGreaterThanOrEqual(2),
  );
  await screen.findByText("尚未取得排水后的 spool 清零证明。");
  expect(within(dialog).getAllByRole("alert")).toHaveLength(1);
  expect(within(dialog).queryByText("尚未取得排水后的 spool 清零证明。")).toBeNull();
});

it("clears a previous server error when the next attempt fails validation", async () => {
  mock((url, options) =>
    url.pathname === "/api/cores/versions" && options?.method === "POST"
      ? json({ error: { code: "conflict", message: "版本已存在", details: [] } }, 409)
      : undefined,
  );
  mount("/system/cores");
  fireEvent.click((await screen.findAllByRole("button", { name: "登记版本" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: "登记版本" });
  fireEvent.change(within(dialog).getByLabelText("版本"), { target: { value: "1.0.0" } });
  fireEvent.change(within(dialog).getByLabelText("Schema 上限"), { target: { value: "2" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "确认登记版本" }));
  expect(await within(dialog).findByText("服务端拒绝了这次操作")).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText("Schema 下限"), { target: { value: "3" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "确认登记版本" }));
  expect(within(dialog).getByText("配置 schema 下限不能高于上限。")).toBeTruthy();
  expect(within(dialog).queryByText("服务端拒绝了这次操作")).toBeNull();
});

it("redirects a page query 401 after session validation and preserves the page path", async () => {
  mock((url) =>
    url.pathname === "/api/requests"
      ? json({ error: { code: "unauthorized", message: "会话失效" } }, 401)
      : undefined,
  );
  mock((url) =>
    url.pathname === "/api/auth/me"
      ? json({ error: { code: "unauthorized", message: "会话失效" } }, 401)
      : undefined,
  );
  const router = mount("/live/records?model=example", true);
  await screen.findByRole("heading", { name: "管理员登录" });
  await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
  expect(new URLSearchParams(router.state.location.search).get("returnTo")).toBe(
    "/live/records?model=example",
  );
  router.dispose();
});

// The rollup switch is decided by the interval: 1h/1d read the aggregates, 5m
// has no rollup representation. A page that asked for rollups on a 5m window
// would be rejected with 400, and one that never asked would silently keep
// reading only the retention window.
it("asks for rollups on the 1h view and omits the flag on the 5m view", async () => {
  const usage = () =>
    fetcher.mock.calls
      .map(([input]) => new URL(String(input), "http://test.local"))
      .filter((url) =>
        ["/api/overview", "/api/usage/timeseries", "/api/usage/breakdown"].includes(url.pathname),
      );
  let fetcher = mock();
  mount("/?scope=history&range=custom&from=2026-11-20T00:00:00Z&to=2026-11-21T00:00:00Z");
  await screen.findByRole("region", { name: "活动概览" });
  await waitFor(() => expect(usage().length).toBeGreaterThanOrEqual(3));
  expect(usage().every((url) => url.searchParams.get("include_rollup") === "1")).toBe(true);

  cleanup();
  fetcher = mock();
  mount("/?scope=history&range=custom&from=2026-11-20T00:00:00Z&to=2026-11-20T01:00:00Z");
  await screen.findByRole("region", { name: "活动概览" });
  await waitFor(() => expect(usage().length).toBeGreaterThanOrEqual(3));
  const series = usage().filter((url) => url.pathname === "/api/usage/timeseries");
  expect(series.every((url) => url.searchParams.get("interval") === "5m")).toBe(true);
  expect(usage().some((url) => url.searchParams.has("include_rollup"))).toBe(false);
});
