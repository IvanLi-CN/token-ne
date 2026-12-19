// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import KeysPage from "../keys/page";
import UpstreamsPage from "../upstreams/page";
import { mock, model, mount, response, upstream } from "./management-helpers";
import ModelsPage from "./page";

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
      const actionName = Page === UpstreamsPage ? "详情" : "编辑";
      const edits = within(cards).getAllByRole(editRole, { name: actionName });
      expect(edits).toHaveLength(1);
      // Upstreams 现在还有独立的出站代理区域，因此按 caption 限定在本次断言的主表。
      expect(screen.queryByRole("table", { name: caption })).toBeNull();
      if (Page === UpstreamsPage) {
        fireEvent.click(edits[0]);
        await screen.findByRole("heading", { name: "Primary" });
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(screen.getByRole("link", { name: "返回上游列表" }));
        await screen.findByRole("region", { name: caption });
      } else if (editRole === "button") {
        fireEvent.click(edits[0]);
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(within(dialog).getAllByRole("button", { name: "关闭" })[0]);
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
        ? response({
            data: [{ ...upstream, models: [{ ...upstream.models[0], tier: "disabled" }] }],
          })
        : undefined,
    );
    mount(ModelsPage);
    await screen.findByText("上游模型停用");
  });
  it("reports an upstream-level stop when bindings inherit a non-routable upstream", async () => {
    mock((url) =>
      url === "/api/upstreams"
        ? response({
            data: [
              {
                ...upstream,
                tier: "disabled",
                models: [{ ...upstream.models[0], tier: null }],
              },
            ],
          })
        : undefined,
    );
    mount(ModelsPage);
    await screen.findByText("上游停用");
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
