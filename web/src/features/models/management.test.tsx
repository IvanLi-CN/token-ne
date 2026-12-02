// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import KeysPage from "../keys/page";
import UpstreamsPage from "../upstreams/page";
import ModelsPage from "./page";

/** `fetch` as the component sees it, written against plain strings. */
// `fetch` is declared three times in tsconfig's libs, so assignment needs a direct cast.
type Handler = (url: string, init?: RequestInit) => Promise<Response | undefined>;
const setFetch = (fetch: Handler) => {
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
};

const model = {
  model_id: "example",
  enabled: true,
  shutdown_date: null,
  billing: { input_usd_per_mtok: null, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
  created_at: "2026-11-22T00:00:00Z",
  updated_at: "2026-11-22T00:00:00Z",
};
const upstream = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://example.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1234",
  enabled: true,
  capabilities_revision: 1,
  models: [{ upstream_model_id: model.model_id, model_id: model.model_id, enabled: true }],
  created_at: model.created_at,
  updated_at: model.updated_at,
};
const key = {
  id: "key-1",
  name: "Application",
  key_prefix: "tn_123",
  enabled: true,
  allowed_models: [],
  max_inflight: 64,
  created_at: model.created_at,
  last_used_at: null,
};
function response(body: unknown, status = 200) {
  return status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
}
function mock(
  handler?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
) {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      handler?.(url, init) ??
        (url.endsWith("/model-policy")
          ? response({
              upstream_id: url.split("/")[3],
              default_action: "allow",
              allow_patterns: [],
              deny_patterns: [],
            })
          : init.method === "POST" || init.method === "PUT" || init.method === "DELETE"
            ? response(upstream, init.method === "POST" ? 201 : 200)
            : url === "/api/egress-proxies"
              ? response({ data: [] })
              : response({
                  data:
                    url === "/api/models"
                      ? [model]
                      : url === "/api/upstreams"
                        ? [upstream]
                        : url === "/api/model-routes"
                          ? []
                          : [key],
                })),
    ),
  );
  setFetch(fetch);
  return fetch;
}
/** Minimal stub for the editor's model-options query, assigned before mount. */
function modelFetch() {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      (init.method ?? "GET") === "GET" &&
        !url.endsWith("/model-policy") &&
        !url.endsWith("/models/fetch")
        ? response({
            data:
              url === "/api/models"
                ? [model]
                : url === "/api/upstreams"
                  ? [upstream]
                  : url === "/api/model-routes"
                    ? []
                    : [],
          })
        : (undefined as unknown as Response),
    ),
  );
  setFetch(fetch);
  return fetch;
}
function mount(Page: typeof ModelsPage) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  // One query function per page: a resolving fetch with an unknown URL would
  // otherwise leave the editor without models and freeze its spinner.
  const router = createMemoryRouter(
    [
      { path: "/", Component: Page },
      { path: "/upstreams", Component: Page },
      { path: "/upstreams/new", Component: Page },
      { path: "/upstreams/:upstream_id/edit", Component: Page },
      { path: "/other", element: <h1>Other</h1> },
    ],
    { initialEntries: ["/"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}
async function openUpstreamPicker(region: HTMLElement) {
  const trigger = within(region).getByRole("combobox", { name: "上游模型 ID" });
  fireEvent.click(trigger);
  const search = await screen.findByRole("searchbox", { name: "搜索上游模型 ID" });
  return { trigger, search };
}
function mountUpstreams(path = "/upstreams", state?: unknown) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  // The list and the create/edit drawers are separate routes; the page derives
  // its open editor from the matched path.
  const router = createMemoryRouter(
    [
      { path: "/upstreams", Component: UpstreamsPage },
      { path: "/upstreams/new", Component: UpstreamsPage },
      { path: "/upstreams/:upstream_id/edit", Component: UpstreamsPage },
      { path: "/other", element: <h1>Other</h1> },
    ],
    { initialEntries: [{ pathname: path, state }] },
  );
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
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("models management", () => {
  it.each([
    [ModelsPage, "系统模型", "example", ["接受", "路由", "上游模型数"], "example", "link"],
    [
      UpstreamsPage,
      "上游列表",
      "Primary",
      ["Base URL", "认证 / 密钥", "状态", "上游模型数", "最近测试（本次会话）"],
      "Primary",
      "button",
    ],
    [
      KeysPage,
      "下游 Key 列表",
      "Application",
      ["允许模型", "并发上限", "最后使用"],
      "Application",
      "button",
    ],
  ] as const)(
    "renders every management field and a single usable action set below 720px: %s",
    async (Page, caption, name, labels, group, editRole) => {
      let narrow = true;
      // 页面现在有多张 ManagementTable（上游列表 + 出站代理），各自订阅宽度变化。
      const listeners: (() => void)[] = [];
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: query === "(max-width: 719px)" && narrow,
          addEventListener: (_type: string, callback: () => void) => {
            listeners.push(callback);
          },
          removeEventListener: vi.fn(),
        })),
      );
      mock();
      mount(Page);
      await screen.findAllByText(name);
      const cards = screen.getByRole("region", { name: caption });
      expect(cards.querySelectorAll("dl")).toHaveLength(1);
      for (const label of labels)
        expect(within(cards).getByText(label, { selector: "dt" })).toBeTruthy();
      if (group) expect(screen.getByRole("group", { name: group })).toBeTruthy();
      const edits = within(cards).getAllByRole(editRole, { name: "编辑" });
      expect(edits).toHaveLength(1);
      // Upstreams 现在还有独立的出站代理区域，因此按 caption 限定在本次断言的主表。
      expect(screen.queryByRole("table", { name: caption })).toBeNull();
      if (editRole === "button") {
        fireEvent.click(edits[0]);
        expect(await screen.findByRole("dialog")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "关闭" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      } else {
        expect(edits[0].getAttribute("href")).toBe("/system/models/example/edit");
      }
      act(() => {
        narrow = false;
        for (const listener of listeners) listener();
      });
      await waitFor(() => expect(screen.getByRole("table", { name: caption })).toBeTruthy());
      expect(document.querySelector(".management-record")).toBeNull();
    },
  );
  it("derives routing only from explicit upstream models and keeps prices out of the list", async () => {
    mock();
    mount(ModelsPage);
    await screen.findByText("可路由");
    expect(screen.queryByRole("columnheader", { name: "输入价格" })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "输出价格" })).toBeNull();
    expect((screen.getByRole("button", { name: "删除" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("1 个上游模型在用，禁止删除")).toBeTruthy();
  });
  it("shows no upstream owner for an accepted model without upstream models", async () => {
    mock((url) =>
      url === "/api/upstreams" ? response({ data: [{ ...upstream, models: [] }] }) : undefined,
    );
    mount(ModelsPage);
    await screen.findByText("未配置");
  });
  it("reports a switched-off upstream model as unroutable, not as unconfigured", async () => {
    mock((url) =>
      url === "/api/upstreams"
        ? response({ data: [{ ...upstream, models: [{ ...upstream.models[0], enabled: false }] }] })
        : undefined,
    );
    mount(ModelsPage);
    await screen.findByText("上游模型停用");
  });
  it("names the policy when an upstream denies the model", async () => {
    mock((url) =>
      url === "/api/upstreams/upstream-1/model-policy"
        ? response({
            upstream_id: "upstream-1",
            default_action: "allow",
            allow_patterns: [],
            deny_patterns: ["example"],
          })
        : undefined,
    );
    mount(ModelsPage);
    await screen.findByText("策略拒绝");
  });
  it("creates a real model with null unknown and zero free prices", async () => {
    const fetch = mock((url, init) =>
      init?.method === "POST"
        ? response(model, 201)
        : url === "/api/models"
          ? response({ data: [] })
          : undefined,
    );
    mount(ModelsPage);
    await screen.findByText("暂无模型");
    fireEvent.click(screen.getByRole("button", { name: "创建模型" }));
    fireEvent.change(screen.getByLabelText("模型 ID"), { target: { value: "new-model" } });
    fireEvent.change(screen.getByLabelText("缓存输入价格"), { target: { value: "0" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "创建模型" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const call = fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      model_id: "new-model",
      shutdown_date: null,
      billing: {
        input_usd_per_mtok: null,
        cached_input_usd_per_mtok: 0,
        output_usd_per_mtok: null,
        image_input_usd_per_mtok: null,
        cached_image_input_usd_per_mtok: null,
        image_output_usd_per_mtok: null,
      },
    });
  });
  it("disables every row switch while one toggle is in flight", async () => {
    let finish: (value: Response) => void = () => {};
    const second = { ...model, model_id: "second" };
    mock((url, init) => {
      if (url === "/api/models") return response({ data: [model, second] });
      if (init?.method === "PUT")
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return undefined;
    });
    mount(ModelsPage);
    const switches = await screen.findAllByRole("switch");
    fireEvent.click(switches[0]);
    await waitFor(() => expect((switches[1] as HTMLButtonElement).disabled).toBe(true));
    finish(response({ ...model, enabled: false }));
    await waitFor(() => expect((switches[1] as HTMLButtonElement).disabled).toBe(false));
  });

  it("toggles model acceptance in place without a confirmation dialog", async () => {
    const fetch = mock((url, init) =>
      url === "/api/models"
        ? response({ data: [{ ...model, enabled: false }] })
        : init?.method === "PUT"
          ? response({ ...model, enabled: true })
          : undefined,
    );
    mount(ModelsPage);
    fireEvent.click(await screen.findByRole("switch", { name: /启用 example/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      JSON.parse(String(fetch.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]?.body)),
    ).toEqual({ enabled: true });
  });
  it("returns focus to the form after cancelling the discard prompt", async () => {
    mock();
    mount(ModelsPage);
    await screen.findAllByText("example");
    fireEvent.click(screen.getByRole("button", { name: "创建模型" }));
    const field = await screen.findByLabelText("模型 ID");
    fireEvent.change(field, { target: { value: "example-changed" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    const prompt = await screen.findByRole("dialog", { name: "放弃未保存修改？" });
    fireEvent.click(within(prompt).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "放弃未保存修改？" })).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(field));
  });
  it("keeps a concurrent delete conflict visible in the confirmation", async () => {
    const fetch = mock((url, init) =>
      init?.method === "DELETE"
        ? response(
            {
              error: {
                code: "conflict",
                message: "模型仍有能力引用",
                request_id: "req-conflict",
                details: [],
              },
            },
            409,
          )
        : url === "/api/upstreams"
          ? response({ data: [] })
          : undefined,
    );
    mount(ModelsPage);
    await screen.findByText("未配置");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect((await screen.findByRole("alert")).textContent).toContain("模型仍有能力引用");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
  it("renders retryable errors and preserves field paths", async () => {
    mock(() =>
      response(
        {
          error: {
            code: "validation_failed",
            message: "字段错误",
            details: [{ path: "billing.input_usd_per_mtok", reason: "必须为非负数" }],
            request_id: "req-1",
          },
        },
        422,
      ),
    );
    mount(ModelsPage);
    expect((await screen.findAllByRole("alert"))[0].textContent).toContain(
      "billing.input_usd_per_mtok",
    );
    expect(screen.getAllByRole("button", { name: "重试" }).length).toBeGreaterThan(0);
  });
});

describe("upstreams management", () => {
  beforeEach(() => stub());
  const stub = () => {
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) =>
      (init.method ?? "GET") === "GET" && !url.endsWith("/model-policy")
        ? response({ data: url === "/api/models" ? [model] : [] })
        : undefined,
    );
    setFetch(fetch);
    return { fetch };
  };
  it("creates an upstream from a fetched upstream model and a typed system model, saving only on submit", async () => {
    const created: unknown[] = [];
    let finish: (value: Response) => void = () => {};
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST" && url === "/api/upstreams/models/fetch")
        return response({ data: ["fresh-model"] });
      if (init.method === "POST" && url === "/api/models") {
        created.push(JSON.parse(String(init.body)));
        return response({ ...model, model_id: "typed-model", enabled: false }, 201);
      }
      if (init.method === "POST" && url === "/api/upstreams")
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return (init.method ?? "GET") === "GET" && !url.endsWith("/models/fetch")
        ? response({ data: url === "/api/models" ? [model] : [] })
        : undefined;
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "New upstream" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://new.example.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "write-only-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([url]) => url === "/api/upstreams/models/fetch")).toBe(true),
    );
    const upstreamRegion = screen.getByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(upstreamRegion);
    fireEvent.click(await screen.findByRole("option", { name: /fresh-model/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加 1 个" }));
    // The dropdown option adds the binding immediately; the row is edited below.
    const bindingList = within(upstreamRegion).getByRole("list", {
      name: "已绑定的上游模型",
    });
    const item = within(bindingList).getAllByRole("listitem")[0];
    fireEvent.change(within(item).getByRole("combobox", { name: "系统模型 ID" }), {
      target: { value: "typed-model" },
    });
    // Typing a system model does not create it yet.
    expect(created).toHaveLength(0);
    expect(
      (within(item).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("typed-model");
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    // The typed system model is created first, and only then is the form sent.
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ model_id: "typed-model", enabled: false });
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "保存中…" })).toHaveProperty("disabled", true),
    );
    const body = JSON.parse(
      String(
        fetch.mock.calls.find(
          ([url, init]) => url === "/api/upstreams" && init?.method === "POST",
        )?.[1]?.body,
      ),
    );
    expect(body).toMatchObject({
      name: "New upstream",
      kind: "api_key",
      auth_style: "bearer",
      api_key: "write-only-secret",
      models: [{ upstream_model_id: "fresh-model", model_id: "typed-model", enabled: true }],
    });
    // Creating an upstream has no saved row to borrow a key from.
    expect(body).not.toHaveProperty("upstream_id");
    finish(response(upstream, 201));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("puts fetched models in the multi-select dropdown and counts bound models", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: ["fresh-model", "example"] });
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fetch.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 2")).toBeTruthy();
    expect(await screen.findByText("获取成功，共 2 个模型")).toBeTruthy();
    // The result is not a separately rendered list; it lives in the dropdown.
    expect(within(region).queryByText("fresh-model")).toBeNull();
    const { trigger } = await openUpstreamPicker(region);
    expect(await screen.findAllByRole("option")).toHaveLength(2);
    expect(within(region).getByRole("button", { name: "添加全部" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("option", { name: /fresh-model/ }));
    expect(within(region).getByRole("button", { name: "添加 1 个" })).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(within(region).getByLabelText("已绑定 0，上游缺少 0，上游总数 2")).toBeTruthy();
    fireEvent.click(await screen.findByRole("option", { name: /example/ }));
    const addBoth = within(region).getByRole("button", { name: "添加 2 个" });
    fireEvent.click(addBoth);
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 2，上游缺少 0，上游总数 2")).toBeTruthy(),
    );
    const bindingList = within(region).getByRole("list", { name: "已绑定的上游模型" });
    expect(within(bindingList).getAllByRole("listitem")).toHaveLength(2);
    // The result belongs to the address that produced it.
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://other.test/v1" },
    });
    expect(within(region).queryByLabelText(/^已绑定 /)).toBeNull();
  });
  it("keeps the last fetched list while a refetch fails", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ error: { code: "upstream_unavailable", message: "boom" } }, 502);
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams("/upstreams/new", {
      initialFetchState: { status: "success", models: ["preview-model"], at: Date.now() },
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    fireEvent.click(screen.getByRole("button", { name: "重新获取" }));
    expect(await within(region).findByText("获取模型列表失败")).toBeTruthy();
    expect(within(region).getByLabelText("已绑定 0，上游缺少 0，上游总数 1")).toBeTruthy();
    await openUpstreamPicker(region);
    expect(await screen.findByRole("option", { name: /preview-model/ })).toBeTruthy();
  });
  it("adds every fetched-unbound model when nothing is staged", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: ["fresh-model", "example"] });
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fetch.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 2");
    fireEvent.click(within(region).getByRole("button", { name: "添加全部" }));
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 2，上游缺少 0，上游总数 2")).toBeTruthy(),
    );
    expect(
      within(within(region).getByRole("list", { name: "已绑定的上游模型" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(2);
  });
  it("keeps chip removal on Enter instead of opening the picker", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(region);
    fireEvent.click(await screen.findByRole("option", { name: /example/ }));
    const remove = within(region).getByRole("button", { name: "移除 example" });
    // The trigger's keydown must not swallow the chip button's activation.
    const event = createEvent.keyDown(remove, { key: "Enter" });
    fireEvent(remove, event);
    expect(event.defaultPrevented).toBe(false);
    fireEvent.click(remove);
    expect(within(region).queryByRole("button", { name: "移除 example" })).toBeNull();
    expect(within(region).getByRole("button", { name: "添加全部" })).toBeTruthy();
  });
  it("shows loading feedback and a global success toast", async () => {
    let finish: (value: Response) => void = () => {};
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://slow.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect(await screen.findByText("正在获取模型列表…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "获取中…" })).toHaveProperty("disabled", true);
    finish(response({ data: ["fresh-model"] }));
    expect(await screen.findByText("获取成功，共 1 个模型")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "重新获取" })).toBeTruthy();
  });

  it("keeps the bulk add button width and summarizes more than nine selections", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `model-${index + 1}`);
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: names });
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://many.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 10")).toBeTruthy();
    await openUpstreamPicker(region);
    for (const name of names) {
      const option = (await screen.findAllByRole("option")).find(
        (candidate) => candidate.querySelector("code")?.textContent === name,
      );
      if (!option) throw new Error(`missing option ${name}`);
      fireEvent.click(option);
    }
    const addMany = within(region).getByRole("button", { name: "添加多个" });
    expect(addMany.className).toContain("w-[6.5rem]");
    fireEvent.click(addMany);
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 10，上游缺少 0，上游总数 10")).toBeTruthy(),
    );
  });

  it("renders an explicit empty state when the upstream returns no models", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: [] });
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://empty.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect(await screen.findByText("未获取到模型")).toBeTruthy();
    expect(await screen.findByText(/上游返回了 0 个模型/)).toBeTruthy();
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(region);
    expect(await screen.findByText("没有匹配的选项")).toBeTruthy();
  });

  it("seeds the fetch area from a demo preview state", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", {
      initialFetchState: { status: "success", models: ["preview-model"], at: Date.now() },
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 1")).toBeTruthy();
    expect(within(region).getByRole("button", { name: "重新获取" })).toBeTruthy();
    expect(within(region).getByRole("button", { name: "添加全部" })).toBeTruthy();
    await openUpstreamPicker(region);
    // After a fetch the choices must match the fetched set; unrelated system
    // presets are not part of "上游总数".
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    fireEvent.click(await screen.findByRole("option", { name: /preview-model/ }));
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 1，上游缺少 0，上游总数 1")).toBeTruthy(),
    );
    expect(
      within(within(region).getByRole("list", { name: "已绑定的上游模型" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(1);
  });
  it("counts local bindings missing from the upstream separately", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "atlas-1", model_id: "demo-scene-atlas", enabled: true },
      ],
      // Two fetched names with one local binding separates the real formula
      // (bound-but-absent = 1) from the forbidden total-minus-bound (2).
      initialFetchState: {
        status: "success",
        models: ["fresh-model", "example"],
        at: Date.now(),
      },
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 1，上游总数 2")).toBeTruthy();
    const item = within(region).getAllByRole("listitem")[0];
    expect(within(item).getByText("上游缺少")).toBeTruthy();
  });

  it("uses a large placeholder for an empty bound list", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", { initialFetchState: { status: "idle" } });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByText("还没有绑定上游模型")).toBeTruthy();
    expect(region.querySelector(".empty-state .empty-art")).toBeTruthy();
    expect(within(region).getByText(/还没有获取模型列表/)).toBeTruthy();
  });

  it("reports a missing Base URL and a failed fetch", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response(
          {
            error: {
              code: "upstream_unavailable",
              message: "could not read the upstream model list",
              request_id: "request-1",
              details: [{ path: "base_url", reason: "upstream returned HTTP 401 for /v1/models" }],
            },
          },
          502,
        );
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect((await screen.findByRole("alert")).textContent).toContain("请先填写 Base URL");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fail.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect((await screen.findByRole("alert")).textContent).toContain("HTTP 401");
  });
  it("binds a system model on the list item and marks the item until it is bound", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const list = screen.getByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(list);
    fireEvent.change(search, { target: { value: "only-upstream" } });
    fireEvent.click(within(list).getByRole("button", { name: "添加 1 个" }));
    const item = within(list).getAllByRole("listitem")[0];
    expect(within(item).getByText("only-upstream")).toBeTruthy();
    expect((within(item).getByRole("switch") as HTMLElement).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(within(item).getByText("不可用")).toBeTruthy();
    // The system model defaults to the same ID; because it does not exist yet,
    // it is offered with a plain "将新建" note and created at save time.
    expect(
      (within(item).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("only-upstream");
    const binding = within(item).getByRole("combobox", { name: "系统模型 ID" });
    fireEvent.focus(binding);
    const virtual = within(item)
      .getAllByRole("option")
      .find((option) => option.querySelector("code")?.textContent === "only-upstream");
    expect(virtual?.textContent).toContain("将新建");
    fireEvent.change(binding, { target: { value: "" } });
    fireEvent.focus(binding);
    const options = within(item).getAllByRole("option");
    const preset = options.find((option) => option.textContent?.includes("example"));
    expect(preset).toBeTruthy();
    fireEvent.mouseDown(preset as HTMLElement);
    await waitFor(() => expect(within(item).queryByText("不可用")).toBeNull());

    fireEvent.click(within(item).getByRole("button", { name: "移除 only-upstream" }));
    expect(screen.getByText("还没有绑定上游模型")).toBeTruthy();
  });
  it("autocompletes upstream model IDs before anything is fetched", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    // Nothing was fetched, yet the system presets already autocomplete.
    expect((await screen.findAllByRole("option")).length).toBeGreaterThan(0);
    fireEvent.change(search, { target: { value: "exa" } });
    expect((await screen.findAllByRole("option"))[0].textContent).toContain("example");
    // Typing a bare ID that no source holds still adds it, marked unavailable.
    fireEvent.change(search, { target: { value: "only-upstream" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    const item = within(region).getAllByRole("listitem")[0];
    expect(within(item).getByText("only-upstream")).toBeTruthy();
    expect(within(item).getByText("不可用")).toBeTruthy();
  });
  it("autocompletes the binding by the same-name system model first", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "example" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    const item = within(region).getAllByRole("listitem")[0];
    // The preset with the same ID is chosen, so the row is usable right away.
    expect(
      (within(item).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("example");
    expect(within(item).queryByText("不可用")).toBeNull();
  });
  it("refuses to save while an upstream model has no system model", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Half" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://half.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "unmapped" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    // Same-name default is filled; clear it to exercise the half-filled guard.
    fireEvent.change(within(region).getByRole("combobox", { name: "系统模型 ID" }), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    expect((await screen.findByRole("alert")).textContent).toContain("还没有选系统模型");
  });
  it("returns to the list with a notice when an edit link names a missing upstream", async () => {
    modelFetch();
    mountUpstreams("/upstreams/missing-upstream/edit");
    expect(await screen.findByText(/该上游不存在或已被删除/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("heading", { name: "上游连接" })).toBeTruthy());
  });
  it("adds an unknown upstream model with a same-name system model and creates it on save", async () => {
    const created: unknown[] = [];
    const posted: unknown[] = [];
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST") {
        created.push(JSON.parse(String(init.body)));
        return response({ ...model, model_id: "brand-new", enabled: false }, 201);
      }
      if (url === "/api/upstreams" && init.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return response(upstream, 201);
      }
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "New upstream" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://new.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "brand-new" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    expect(
      (within(region).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("brand-new");
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ model_id: "brand-new", enabled: false });
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({
      models: [{ upstream_model_id: "brand-new", model_id: "brand-new" }],
    });
  });

  it("defaults the system model to the same name and only creates it at save time", async () => {
    const created: unknown[] = [];
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST") {
        created.push(JSON.parse(String(init.body)));
        return response({ ...model, model_id: "example" }, 201);
      }
      if (url === "/api/upstreams" && init.method === "PUT") return response(upstream);
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    await screen.findByText("Primary");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    // Editing an existing upstream never writes on its own.
    expect(created).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(created).toHaveLength(0));
  });
  it("reuses the saved key when fetching the model list while editing", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: ["reported-model"] });
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    // The key field stays blank: it is write-only, so the request must name the row instead.
    expect((screen.getByLabelText("替换 API Key") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() =>
      expect(fetch.mock.calls.find(([url]) => url === "/api/upstreams/models/fetch")).toBeTruthy(),
    );
    const call = fetch.mock.calls.find(([url]) => url === "/api/upstreams/models/fetch");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      base_url: "https://example.test/v1",
      upstream_id: "upstream-1",
      api_key: null,
    });
    // The fetched names join the autocomplete, so the fetched result is usable.
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(region);
    expect(
      (await screen.findAllByRole("option")).some((option) =>
        option.textContent?.includes("reported-model"),
      ),
    ).toBe(true);
  });
  it("fetches the current binding set before disabling and confirms deletion effects", async () => {
    const current = {
      ...upstream,
      models: [{ ...upstream.models[0], upstream_model_id: "current" }],
    };
    const fetch = mock((url, init) =>
      init?.method === "DELETE"
        ? response(null, 204)
        : init?.method === "PUT" || url === "/api/upstreams/upstream-1"
          ? response(current)
          : undefined,
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "禁用" }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      JSON.parse(String(fetch.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]?.body)),
    ).toMatchObject({ enabled: false, models: [{ upstream_model_id: "current" }] });
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.getByText(/将同时删除 1 个上游模型，用量历史保留/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true),
    );
  });
  it("saves the upstream model binding without retaining the secret", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "PUT"
        ? response(upstream)
        : response({
            data:
              url === "/api/models"
                ? [model]
                : url === "/api/upstreams"
                  ? [upstream]
                  : url === "/api/model-routes"
                    ? []
                    : [],
          }),
    );
    const { client } = mountUpstreams();
    await screen.findByText("Primary");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    await screen.findByRole("switch", { name: "example 启用" });
    fireEvent.click(screen.getAllByRole("switch", { name: "example 启用" })[0]);
    fireEvent.change(screen.getByLabelText("替换 API Key"), {
      target: { value: "secret-upstream" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const call = fetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      api_key: "secret-upstream",
      kind: "api_key",
      models: [{ upstream_model_id: "example", model_id: "example", enabled: false }],
    });
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain("secret-upstream");
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });
  it("shows real test status, latency and error summary", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "POST"
        ? response({ ok: false, status: 401, duration_ms: 37, error: "认证失败" })
        : response({ data: url === "/api/upstreams" ? [upstream] : [] }),
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));
    await screen.findByText("测试失败");
    expect(screen.getByText("HTTP 401 · 37 ms")).toBeTruthy();
    expect(screen.getByText("认证失败")).toBeTruthy();
  });
  it("opens create and edit drawers from their routes, even on a fresh mount", async () => {
    stub();
    mountUpstreams("/upstreams/new", {
      upstreamDraft: {
        name: "Preset draft",
        base_url: "https://preset.test/v1",
        api_key: "sk-preset",
      },
    });
    expect(await screen.findByRole("heading", { name: "创建上游" })).toBeTruthy();
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("Preset draft");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://preset.test/v1",
    );
    cleanup();
    modelFetch();
    mountUpstreams("/upstreams/upstream-1/edit");
    expect(await screen.findByRole("heading", { name: "编辑上游" })).toBeTruthy();
    expect(await screen.findByDisplayValue("Primary")).toBeTruthy();
  });
  it("warns before leaving dirty bindings and keeps fields after a server error", async () => {
    stub().fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "PUT"
        ? response(
            {
              error: {
                code: "validation_failed",
                message: "保存失败",
                details: [{ path: "base_url", reason: "invalid" }],
              },
            },
            422,
          )
        : response({ data: url === "/api/upstreams" ? [upstream] : [] }),
    );
    const { router } = mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    await screen.findByRole("switch", { name: "example 启用" });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Changed" } });
    fireEvent.change(screen.getByLabelText("替换 API Key"), { target: { value: "do-not-retain" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await screen.findByRole("alert");
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("Changed");
    expect((screen.getByLabelText("替换 API Key") as HTMLInputElement).value).toBe("");
    void router.navigate("/other");
    await screen.findByRole("heading", { name: "放弃未保存修改？" });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(router.state.location.pathname).toBe("/upstreams/upstream-1/edit");
  });
  it("blocks a duplicate system model before saving and marks both rows", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "GET" || !init.method
        ? response({ data: url === "/api/models" ? [model] : [] })
        : response(upstream, 200),
    );
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "alpha", model_id: "example", enabled: true },
        { upstream_model_id: "beta", model_id: "example", enabled: true },
      ],
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(within(region).getAllByText("绑定冲突")).toHaveLength(2);
    expect(within(region).getAllByText("系统模型重复")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Dup" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://dup.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    expect((await screen.findByRole("alert")).textContent).toContain("绑定冲突：");
    expect(
      fetch.mock.calls.some(([, init]) => init?.method === "PUT" || init?.method === "POST"),
    ).toBe(false);
    expect(
      within(region)
        .getAllByRole("combobox", { name: "系统模型 ID" })
        .every((node) => node.getAttribute("aria-invalid") === "true"),
    ).toBe(true);
    // A clicked conflict lands on the counterpart row and pulses it.
    const rows = within(region).getAllByRole("listitem");
    fireEvent.click(within(rows[0]).getByRole("button", { name: /绑定冲突/ }));
    await waitFor(() => expect(rows[1].getAttribute("data-flash")).toBe("true"));
    fireEvent.click(within(rows[0]).getByRole("button", { name: /点击定位到冲突行/ }));
    await waitFor(() => expect(rows[1].getAttribute("data-flash")).toBe("true"));
  });
  it("renders a server binding error on the row its path names", async () => {
    const second = { ...model, model_id: "beta-model" };
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST")
        return response(
          {
            error: {
              code: "validation_failed",
              message: "invalid upstream",
              details: [{ path: "models[1].model_id", reason: "must be a unique model ID" }],
            },
          },
          422,
        );
      return response({ data: url === "/api/models" ? [model, second] : [] });
    });
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "alpha", model_id: "example", enabled: true },
        { upstream_model_id: "beta", model_id: "beta-model", enabled: true },
      ],
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Rows" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://rows.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("models[1].model_id");
    const rows = within(region).getAllByRole("listitem");
    expect(rows[1].textContent).toContain("系统模型 ID 重复");
    expect(
      within(rows[1]).getByRole("combobox", { name: "系统模型 ID" }).getAttribute("aria-invalid"),
    ).toBe("true");
  });
  it("keeps the server error when a new system model cannot be created", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST")
        return response(
          {
            error: {
              code: "storage_unavailable",
              message: "storage operation unavailable",
              details: [],
            },
          },
          503,
        );
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "new-model", model_id: "new-model", enabled: true },
      ],
    });
    fireEvent.change(await screen.findByLabelText("名称"), { target: { value: "Fresh" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fresh.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("storage operation unavailable");
    expect(alert.textContent).not.toContain("新建系统模型失败");
    expect(await screen.findByText(/系统模型创建失败，上游未保存/)).toBeTruthy();
  });
  it("refreshes models after a rejected upstream so a retry only adds the remainder", async () => {
    const created: string[] = [];
    const list = [model];
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { model_id: string };
        created.push(body.model_id);
        list.push({ ...model, model_id: body.model_id, enabled: false });
        return response({ ...model, model_id: body.model_id, enabled: false }, 201);
      }
      if (init.method === "POST" || init.method === "PUT")
        return response(
          {
            error: {
              code: "validation_failed",
              message: "invalid upstream",
              details: [{ path: "models[0].model_id", reason: "must be a unique model ID" }],
            },
          },
          422,
        );
      return response({ data: url === "/api/models" ? list : [] });
    });
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "new-model", model_id: "new-model", enabled: true },
      ],
    });
    fireEvent.change(await screen.findByLabelText("名称"), { target: { value: "Retry" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://retry.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    expect(await screen.findByText(/「new-model」/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(created).toEqual(["new-model"]));
  });
});

describe("downstream keys", () => {
  it("describes enabling a key instead of always warning about disabling", async () => {
    mock((url) =>
      url === "/api/downstream-keys" ? response({ data: [{ ...key, enabled: false }] }) : undefined,
    );
    mount(KeysPage);
    fireEvent.click(await screen.findByRole("button", { name: "启用" }));
    const dialog = await screen.findByRole("dialog", { name: "启用 Application？" });
    expect(within(dialog).getByText(/启用后该 Key 恢复认证/)).toBeTruthy();
  });
  it("requires confirmation before disabling and deleting a key", async () => {
    const fetch = mock((_url, init) =>
      init?.method === "DELETE"
        ? response(null, 204)
        : init?.method === "PUT"
          ? response({ ...key, enabled: false })
          : undefined,
    );
    mount(KeysPage);
    fireEvent.click(await screen.findByRole("button", { name: "禁用" }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      JSON.parse(String(fetch.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]?.body)),
    ).toEqual({ enabled: false });
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true),
    );
  });
  it("creates deny-all permissions and blocks dismissing the one-time secret before acknowledgment", async () => {
    const plaintext = "tn_one_time_only";
    const fetch = mock((_url, init) =>
      init?.method === "POST" ? response({ ...key, plaintext_key: plaintext }, 201) : undefined,
    );
    const { client, router } = mount(KeysPage);
    await screen.findByText("不允许任何模型");
    fireEvent.click(screen.getByRole("button", { name: "创建 Key" }));
    await screen.findByText("不允许任何模型（空选择 = 拒绝全部）");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Deny all" } });
    fireEvent.click(screen.getByRole("button", { name: "生成 Key" }));
    const dialog = await screen.findByRole("dialog", { name: "保存一次性 Key" });
    expect((screen.getByLabelText("一次性明文 Key") as HTMLTextAreaElement).value).toBe(plaintext);
    expect(
      (screen.getByRole("button", { name: "完成并清除明文" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    void router.navigate("/other");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain(plaintext);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(JSON.stringify(localStorage)).not.toContain(plaintext);
    expect(JSON.stringify(sessionStorage)).not.toContain(plaintext);
    fireEvent.click(screen.getByLabelText("我已复制并安全保存此 Key"));
    fireEvent.click(screen.getByRole("button", { name: "完成并清除明文" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByDisplayValue(plaintext)).toBeNull();
    const call = fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      name: "Deny all",
      allowed_models: [],
      max_inflight: 64,
    });
  });
  it("submits wildcard alone and lets it return to deny-all", async () => {
    const fetch = mock((_url, init) => (init?.method === "PUT" ? response(key) : undefined));
    mount(KeysPage);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    await screen.findByText("不允许任何模型（空选择 = 拒绝全部）");
    const all = screen.getByLabelText("所有模型（*，含未来新增模型）");
    fireEvent.click(all);
    expect((screen.getByLabelText("example") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(all);
    expect(screen.getByText("不允许任何模型（空选择 = 拒绝全部）")).toBeTruthy();
    fireEvent.click(all);
    fireEvent.click(screen.getByRole("button", { name: "保存 Key" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      JSON.parse(String(fetch.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]?.body))
        .allowed_models,
    ).toEqual(["*"]);
  });
  it("rotates only after confirmation and never caches plaintext", async () => {
    const fetch = mock((_url, init) =>
      init?.method === "POST"
        ? response({ ...key, id: "new-key", plaintext_key: "rotated-secret" })
        : undefined,
    );
    const { client } = mount(KeysPage);
    fireEvent.click(await screen.findByRole("button", { name: "轮换" }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(within(screen.getByRole("dialog")).getByText(/旧 Key 仍可使用/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await screen.findByLabelText("一次性明文 Key");
    expect(fetch.mock.calls.find(([, init]) => init?.method === "POST")?.[0]).toBe(
      "/api/downstream-keys/key-1/rotate",
    );
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });
});
