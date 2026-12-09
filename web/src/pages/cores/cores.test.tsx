// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, type Mock, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import CoresPage from "./index";

const recent = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

const version = {
  id: "ver-1",
  version: "1.2.0",
  image_ref: "ghcr.io/ivanli-cn/token-ne-core:1.2.0",
  image_digest: "sha256:old",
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
  created_at: recent(30),
  updated_at: recent(30),
};
const instance = (state: string, weight = 100) => ({
  id: "core-1",
  version: "1.2.0",
  container_name: "core-1",
  weight,
  state,
  inflight: 0,
});
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
type Handler = (url: URL, options: RequestInit) => Response | Promise<Response> | undefined;
type FetchMock = Mock<(input: string, options?: RequestInit) => Promise<Response>>;
function mock(handler?: Handler): FetchMock {
  const fetcher = vi.fn(async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "http://test.local");
    const reply = await handler?.(url, options);
    if (reply) return reply;
    if (url.pathname === "/api/cores")
      return json({ versions: [], instances: [], deployments: [] });
    if (url.pathname === "/api/cores/spool") return json({ data: [] });
    if (url.pathname === "/api/data-plane-settings")
      return json({
        stream_usage_injection: true,
        default_request_compression_algorithm: "identity",
        default_request_compression_level: "balanced",
      });
    return json({});
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
function mount() {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: CoresPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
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

it("pulls a version image through the version pull endpoint and reports failures", async () => {
  let released: ((response: Response) => void) | undefined;
  let pulls = 0;
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/cores")
      return json({ versions: [version], instances: [], deployments: [] });
    if (url.pathname === "/api/cores/spool") return json({ data: [] });
    if (url.pathname === "/api/cores/versions/ver-1/pull" && options.method === "POST") {
      pulls += 1;
      if (pulls === 1)
        return json(
          {
            error: {
              code: "registry_unavailable",
              message: "镜像仓库不可用",
              details: [{ path: "image", reason: "pull_failed" }],
            },
          },
          502,
        );
      return new Promise<Response>((resolve) => {
        released = resolve;
      });
    }
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "拉取镜像" }));
  const dialog = await screen.findByRole("dialog", { name: "拉取镜像" });
  fireEvent.click(within(dialog).getByRole("button", { name: "确认拉取镜像" }));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    expect.stringContaining("pull_failed"),
  );
  expect(screen.queryByText(/已拉取版本/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "确认拉取镜像" }));
  const pending = await screen.findByRole("button", { name: "等待服务端回执…" });
  expect((pending as HTMLButtonElement).disabled).toBe(true);
  const [request] = posts(fetcher, "/api/cores/versions/ver-1/pull");
  expect(request?.[1]?.body).toBeUndefined();
  released?.(json({ ...version, image_digest: "sha256:new" }));
  expect(await screen.findByText("已拉取版本 1.2.0 的镜像 · sha256:new")).toBeTruthy();
  expect(posts(fetcher, "/api/cores/versions/ver-1/pull")).toHaveLength(2);
});

it("sends auto_advance with the deploy body and defaults the checkbox to true", async () => {
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/cores")
      return json({ versions: [version], instances: [], deployments: [] });
    if (url.pathname === "/api/cores/spool") return json({ data: [] });
    if (url.pathname === "/api/cores/deploy" && options.method === "POST")
      return json(
        { ...deployment, state: "completed", target_weights: {}, next_weights: null },
        202,
      );
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "开始部署" }));
  let dialog = await screen.findByRole("dialog", { name: "开始部署" });
  const auto = within(dialog).getByRole("switch", { name: "自动推进权重" });
  expect(auto.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(within(dialog).getByRole("button", { name: "确认开始部署" }));
  await waitFor(() => expect(posts(fetcher, "/api/cores/deploy")).toHaveLength(1));
  expect(JSON.parse(String(posts(fetcher, "/api/cores/deploy")[0][1]?.body))).toEqual({
    to_version: "1.2.0",
    replicas: 1,
    initial_weight: 0,
    auto_advance: true,
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "开始部署" }));
  dialog = await screen.findByRole("dialog", { name: "开始部署" });
  fireEvent.click(within(dialog).getByRole("switch", { name: "自动推进权重" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "确认开始部署" }));
  await waitFor(() => expect(posts(fetcher, "/api/cores/deploy")).toHaveLength(2));
  expect(JSON.parse(String(posts(fetcher, "/api/cores/deploy")[1][1]?.body))).toEqual({
    to_version: "1.2.0",
    replicas: 1,
    initial_weight: 0,
    auto_advance: false,
  });
});

it("blocks a force drain once the instance is no longer draining", async () => {
  let draining = true;
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/cores")
      return json({
        versions: [version],
        instances: [instance(draining ? "draining" : "running")],
        deployments: [],
      });
    if (url.pathname === "/api/cores/spool") return json({ data: [] });
    if (url.pathname === "/api/cores/instances/core-1/drain" && options.method === "POST")
      return json({ ...instance("draining"), state: "draining" });
  });
  const client = mount();
  fireEvent.click(await screen.findByRole("button", { name: "强制排水" }));
  const dialog = await screen.findByRole("dialog", { name: "强制排水" });
  expect(
    (within(dialog).getByRole("button", { name: "核对强制排水" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  draining = false;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cores"] });
  });
  expect(
    await within(dialog).findByText("实例已不在排水状态，无法强制排水。请关闭并重新检查。"),
  ).toBeTruthy();
  const confirm = within(dialog).getByRole("button", { name: "核对强制排水" });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(confirm);
  expect(posts(fetcher, "/api/cores/instances/core-1/drain")).toHaveLength(0);
});

it("renders the summary, merged inventory and settings as three cards", async () => {
  mock();
  mount();
  await screen.findByRole("heading", { name: "部署进度" });
  expect(screen.getByRole("heading", { name: "核心实例与版本" })).toBeTruthy();
  await screen.findByRole("heading", { name: "数据面设置" });
  expect(screen.queryByRole("heading", { name: "核心实例" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "核心版本" })).toBeNull();
  expect(document.querySelectorAll(".surface-card")).toHaveLength(3);
});

it("summarizes active and inactive versions, sorts semantically and expands active versions", async () => {
  const versions = [
    { ...version, id: "ver-9", version: "0.9.0", created_at: "2026-11-01T00:00:00Z" },
    { ...version, id: "ver-10", version: "0.10.0", created_at: "2026-11-02T00:00:00Z" },
    { ...version, id: "ver-8", version: "0.8.0", created_at: "2026-10-01T00:00:00Z" },
  ];
  mock((url) => {
    if (url.pathname === "/api/cores")
      return json({
        versions,
        instances: [
          {
            ...instance("running", 100),
            id: "core-new",
            container_name: "core-new",
            version: "0.10.0",
          },
          {
            ...instance("running", 0),
            id: "core-old",
            container_name: "core-old",
            version: "0.9.0",
          },
        ],
        deployments: [
          {
            ...deployment,
            id: "dep-done",
            from_version: "ver-9",
            to_version: "0.10.0",
            state: "completed",
            target_weights: { "core-new": 100 },
            next_weights: null,
            updated_at: recent(20),
          },
          {
            ...deployment,
            id: "dep-shifting",
            from_version: "ver-9",
            to_version: "0.10.0",
            state: "shifting",
            target_weights: { "core-new": 100 },
            next_weights: { "core-new": 50, "core-old": 50 },
          },
        ],
      });
  });
  mount();
  const summaryHeading = await screen.findByRole("heading", { name: "部署进度" });
  const summary = summaryHeading.closest("section");
  expect(summary).not.toBeNull();
  const timeline = within(summary as HTMLElement).getByRole("img", {
    name: /版本部署时间轴/,
  });
  expect(timeline.getAttribute("aria-label")).toContain("0.10.0 100%");
  expect(
    within(summary as HTMLElement).getByRole("table", { name: "版本部署时间轴" }),
  ).toBeTruthy();
  expect(within(summary as HTMLElement).getAllByText("切换中")).toHaveLength(2);
  expect(within(summary as HTMLElement).queryByText("上一版本")).toBeNull();
  expect(within(summary as HTMLElement).queryByText("当前接流版本")).toBeNull();
  expect(within(summary as HTMLElement).queryByText("部署进行中")).toBeNull();
  expect(within(summary as HTMLElement).getAllByText("0.10.0").length).toBeGreaterThan(0);
  expect(within(summary as HTMLElement).getAllByText("0.9.0").length).toBeGreaterThan(0);
  expect(
    within(summary as HTMLElement)
      .getByRole("link", { name: "查看全部部署记录" })
      .getAttribute("href"),
  ).toBe("/system/cores/deployments");
  const inventory = await screen.findByRole("region", { name: "核心实例与版本" });
  const toggles = within(inventory).getAllByRole("button", { name: /版本 0\./ });
  expect(toggles[0]?.getAttribute("aria-label")).toContain("0.10.0");
  expect(toggles[1]?.getAttribute("aria-label")).toContain("0.9.0");
  expect(toggles[2]?.getAttribute("aria-label")).toContain("0.8.0");
  expect(await within(inventory).findByText("core-new")).toBeTruthy();
  expect(within(inventory).queryByText("core-old")).toBeNull();
  expect(screen.queryByRole("button", { name: "切换权重" })).toBeNull();
});

it("charts actual traffic rate and switches to configured weights", async () => {
  const versions = [
    { ...version, id: "ver-old", version: "0.1.0" },
    { ...version, id: "ver-new", version: "0.2.0" },
  ];
  mock((url) => {
    if (url.pathname === "/api/cores")
      return json({
        versions,
        instances: [
          {
            ...instance("running", 0),
            id: "old",
            container_name: "core-old",
            version: "0.1.0",
          },
          {
            ...instance("running", 100),
            id: "new",
            container_name: "core-new",
            version: "0.2.0",
          },
        ],
        deployments: [
          {
            ...deployment,
            id: "dep-actual",
            from_version: "ver-old",
            to_version: "0.2.0",
            state: "shifting",
            target_weights: { old: 0, new: 100 },
            next_weights: { old: 0, new: 100 },
            weight_history: [
              { at: recent(3), weights: { old: 100, new: 0 } },
              { at: recent(2), weights: { old: 90, new: 10 } },
              { at: recent(1), weights: { old: 50, new: 50 } },
            ],
          },
        ],
      });
    if (url.pathname === "/api/cores/traffic")
      return json({
        minutes: 15,
        interval_seconds: 5,
        points: [
          { at: recent(3), requests: { "0.1.0": 50 } },
          { at: recent(2), requests: { "0.1.0": 40, "0.2.0": 10 } },
          { at: recent(1), requests: { "0.1.0": 5, "0.2.0": 45 } },
          { at: recent(0), requests: { "0.2.0": 50 } },
        ],
      });
  });
  mount();
  const summary = (await screen.findByRole("heading", { name: "部署进度" })).closest("section");
  expect(summary).not.toBeNull();
  const actual = within(summary as HTMLElement).getByRole("img", {
    name: /实际请求数/,
  });
  expect(actual.getAttribute("aria-label")).toContain("0.1.0 0 请求 / 5s");
  expect(actual.getAttribute("aria-label")).toContain("0.2.0 50 请求 / 5s");
  fireEvent.click(within(summary as HTMLElement).getByRole("button", { name: "配置权重" }));
  const configured = within(summary as HTMLElement).getByRole("img", {
    name: /配置权重/,
  });
  expect(configured.getAttribute("aria-label")).toContain("0.1.0 0%");
  expect(configured.getAttribute("aria-label")).toContain("0.2.0 100%");
});

it("renders a colored track for more than two active versions", async () => {
  const versions = [
    { ...version, id: "ver-10", version: "0.10.0" },
    { ...version, id: "ver-9", version: "0.9.0" },
    { ...version, id: "ver-8", version: "0.8.0" },
  ];
  mock((url) => {
    if (url.pathname === "/api/cores")
      return json({
        versions,
        instances: [
          { ...instance("running", 34), id: "i10", container_name: "core-10", version: "0.10.0" },
          { ...instance("running", 33), id: "i9", container_name: "core-9", version: "0.9.0" },
          { ...instance("running", 33), id: "i8", container_name: "core-8", version: "0.8.0" },
        ],
        deployments: [
          {
            ...deployment,
            id: "dep-multi",
            from_version: "ver-9",
            to_version: "0.10.0",
            state: "shifting",
            target_weights: { i10: 34, i9: 33, i8: 33 },
            next_weights: { i10: 50, i9: 25, i8: 25 },
            weight_history: [
              { at: recent(3), weights: { i10: 0, i9: 50, i8: 50 } },
              { at: recent(1), weights: { i10: 34, i9: 33, i8: 33 } },
            ],
          },
        ],
      });
    if (url.pathname === "/api/cores/traffic")
      return json({ minutes: 15, interval_seconds: 5, points: [] });
  });
  mount();
  const summary = (await screen.findByRole("heading", { name: "部署进度" })).closest("section");
  expect(summary).not.toBeNull();
  expect(summary?.querySelectorAll(".deploy-legend-item")).toHaveLength(3);
  const swatches = [...(summary?.querySelectorAll(".deploy-legend-swatch") ?? [])].map((item) =>
    item.getAttribute("style"),
  );
  expect(new Set(swatches).size).toBe(3);
  expect(within(summary as HTMLElement).getAllByText("切换中")).toHaveLength(2);
  expect(within(summary as HTMLElement).getByText("接流中")).toBeTruthy();
  const chart = within(summary as HTMLElement).getByRole("img", { name: /版本部署时间轴/ });
  expect(chart.getAttribute("aria-label")).toContain("0.8.0 33%");
  expect(
    within(summary as HTMLElement).getByRole("table", { name: "版本部署时间轴" }),
  ).toBeTruthy();
});

it("does not treat a version with an ongoing deployment as inactive", async () => {
  const versions = [
    { ...version, id: "ver-10", version: "0.10.0" },
    { ...version, id: "ver-9", version: "0.9.0" },
    { ...version, id: "ver-8", version: "0.8.0" },
  ];
  mock((url) => {
    if (url.pathname === "/api/cores")
      return json({
        versions,
        instances: [
          {
            ...instance("running", 100),
            id: "core-new",
            container_name: "core-new",
            version: "0.10.0",
          },
        ],
        deployments: [
          {
            ...deployment,
            id: "dep-done",
            from_version: "ver-9",
            to_version: "0.10.0",
            state: "completed",
            target_weights: { "core-new": 100 },
            next_weights: null,
          },
          {
            ...deployment,
            id: "dep-ongoing",
            from_version: "ver-10",
            to_version: "0.9.0",
            state: "shifting",
            target_weights: { "core-new": 100 },
            next_weights: { "core-old": 100 },
          },
          {
            ...deployment,
            id: "dep-old",
            from_version: null,
            to_version: "0.8.0",
            state: "completed",
            target_weights: { "core-legacy": 100 },
            next_weights: null,
          },
        ],
      });
    if (url.pathname === "/api/cores/traffic")
      return json({ minutes: 15, interval_seconds: 5, points: [] });
  });
  mount();
  const summary = (await screen.findByRole("heading", { name: "部署进度" })).closest("section");
  expect(summary).not.toBeNull();
  const unused = within(summary as HTMLElement)
    .getByText("未部署")
    .closest(".deploy-legend-item");
  expect(unused).not.toBeNull();
  expect(within(unused as HTMLElement).getByText("0.8.0")).toBeTruthy();
  expect(within(unused as HTMLElement).queryByText("0.9.0")).toBeNull();
  const shifting = within(summary as HTMLElement)
    .getAllByText("切换中")
    .map((node) => node.closest(".deploy-legend-item"));
  expect(shifting).toHaveLength(2);
  expect(shifting.some((item) => item?.textContent?.includes("0.9.0"))).toBe(true);
});

it("paginates the merged version inventory ten versions at a time", async () => {
  const versions = Array.from({ length: 12 }, (_, index) => ({
    ...version,
    id: `ver-${index + 1}`,
    version: `0.0.${index + 1}`,
  }));
  mock((url) => {
    if (url.pathname === "/api/cores") return json({ versions, instances: [], deployments: [] });
  });
  mount();
  await screen.findByRole("heading", { name: "核心实例与版本" });
  expect(screen.getAllByRole("button", { name: /展开版本/ })).toHaveLength(10);
  expect(screen.getByText("共 12 个版本 · 第 1/2 页")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "第 2 页" }));
  expect(screen.getAllByRole("button", { name: /展开版本/ })).toHaveLength(2);
  expect(screen.getByText("0.0.2")).toBeTruthy();
  expect(screen.getByText("0.0.1")).toBeTruthy();
  expect(screen.queryByText("0.0.12")).toBeNull();
  expect(screen.getByText("共 12 个版本 · 第 2/2 页")).toBeTruthy();
});

it("confirms before disabling stream usage injection", async () => {
  let stored = true;
  const fetcher = mock((url, options) => {
    if (url.pathname === "/api/data-plane-settings") {
      if (options.method === "PUT") {
        const payload = JSON.parse(String(options.body)) as unknown;
        if (
          payload === null ||
          typeof payload !== "object" ||
          !("stream_usage_injection" in payload) ||
          typeof payload.stream_usage_injection !== "boolean"
        ) {
          throw new Error("invalid stream usage injection payload");
        }
        stored = payload.stream_usage_injection;
        return json(payload);
      }
      return json({
        stream_usage_injection: stored,
        default_request_compression_algorithm: "identity",
        default_request_compression_level: "balanced",
      });
    }
  });
  mount();
  const toggle = await screen.findByRole("switch", { name: /流式 usage 注入/ });
  fireEvent.click(toggle);
  const dialog = await screen.findByRole("dialog", { name: "关闭流式 usage 注入？" });
  // Nothing is written until the operator confirms the popover.
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole("button", { name: "确认关闭" }));
  await waitFor(() =>
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(1),
  );
  const firstPut = fetcher.mock.calls.find(([, options]) => options?.method === "PUT");
  expect(JSON.parse(String(firstPut?.[1]?.body))).toEqual({
    stream_usage_injection: false,
  });
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(screen.getByText("注入已关闭")).toBeTruthy();
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(2),
  );
  const putCalls = fetcher.mock.calls.filter(([, options]) => options?.method === "PUT");
  expect(JSON.parse(String(putCalls[1]?.[1]?.body))).toEqual({
    stream_usage_injection: true,
  });
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("saves the request compression defaults with the current usage switch", async () => {
  let saved: Record<string, unknown> | undefined;
  mock((url, options) => {
    if (url.pathname !== "/api/data-plane-settings") return undefined;
    if (options.method === "PUT") {
      saved = JSON.parse(String(options.body)) as Record<string, unknown>;
      return json(saved);
    }
    return json({
      stream_usage_injection: true,
      default_request_compression_algorithm: "identity",
      default_request_compression_level: "balanced",
    });
  });
  mount();
  await screen.findByRole("heading", { name: "请求压缩默认值" });
  const algorithmGroup = screen.getByRole("group", { name: "默认请求压缩算法" });
  fireEvent.click(within(algorithmGroup).getByRole("button", { name: "zstd" }));
  const levelGroup = screen.getByRole("group", { name: "默认压缩级别" });
  fireEvent.click(within(levelGroup).getByRole("button", { name: "最优" }));
  fireEvent.click(screen.getByRole("button", { name: "保存压缩默认值" }));
  await waitFor(() => expect(saved).toBeDefined());
  expect(saved).toEqual({
    stream_usage_injection: true,
    default_request_compression_algorithm: "zstd",
    default_request_compression_level: "best",
  });
  expect(await screen.findByText(/已保存请求压缩默认值：zstd \+ best · 最优/)).toBeTruthy();
});

it("saves affinity tier handover thresholds", async () => {
  let saved: Record<string, unknown> | undefined;
  const baseSettings = {
    stream_usage_injection: true,
    default_request_compression_algorithm: "identity",
    default_request_compression_level: "balanced",
    affinity_last_resort_max_context_tokens: 100_000,
    affinity_standard_max_context_tokens: 50_000,
  };
  mock((url, options) => {
    if (url.pathname !== "/api/data-plane-settings") return undefined;
    if (options.method === "PUT") {
      saved = JSON.parse(String(options.body)) as Record<string, unknown>;
      return json({ ...baseSettings, ...saved });
    }
    return json(baseSettings);
  });
  mount();
  await screen.findByRole("heading", { name: "亲和档位偏好" });
  fireEvent.change(screen.getByLabelText("兜底 → 普通/主力（k tokens）"), {
    target: { value: "150" },
  });
  fireEvent.change(screen.getByLabelText("普通 → 主力（k tokens）"), {
    target: { value: "75" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存亲和偏好" }));
  await waitFor(() => expect(saved).toBeDefined());
  expect(saved).toEqual({
    stream_usage_injection: true,
    affinity_last_resort_max_context_tokens: 150_000,
    affinity_standard_max_context_tokens: 75_000,
  });
  expect(await screen.findByText("已保存亲和档位偏好")).toBeTruthy();
});
