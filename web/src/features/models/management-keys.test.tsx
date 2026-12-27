// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import KeysPage from "../keys/page";
import { key, mock, model, mount, response } from "./management-helpers";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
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
  it("marks a redirected model and submits the allowed request name unchanged", async () => {
    const shadowed = { ...model, model_id: "deepseek-v4.1-flash" };
    const target = { ...model, model_id: "deepseek-v4.1-flash-1214" };
    const fetch = mock((url, init) =>
      url === "/api/models"
        ? response({ data: [shadowed, target] })
        : url === "/api/model-routes"
          ? response({
              data: [
                {
                  id: "route-1",
                  pattern: "deepseek-v4.1-flash",
                  match_type: "exact",
                  target_model_id: "deepseek-v4.1-flash-1214",
                  upstream_id: null,
                  position: 0,
                  enabled: true,
                  description: null,
                  created_at: model.created_at,
                  updated_at: model.updated_at,
                },
              ],
            })
          : url === "/api/downstream-keys" && init?.method === "POST"
            ? response(
                {
                  ...key,
                  id: "new-key",
                  name: "AxonHub",
                  allowed_models: ["deepseek-v4.1-flash"],
                  plaintext_key: "tn_once",
                },
                201,
              )
            : undefined,
    );
    mount(KeysPage);
    fireEvent.click(await screen.findByRole("button", { name: "创建 Key" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "AxonHub" } });
    fireEvent.click(
      await screen.findByLabelText(
        "deepseek-v4.1-flash（模型路由解析为 deepseek-v4.1-flash-1214）",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "生成 Key" }));
    await screen.findByRole("dialog", { name: "保存一次性 Key" });
    const call = fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      name: "AxonHub",
      allowed_models: ["deepseek-v4.1-flash"],
    });
  });

  it("marks a redirected model whose route target is unavailable", async () => {
    const shadowed = { ...model, model_id: "deepseek-v4.1-flash" };
    const target = { ...model, model_id: "deepseek-v4.1-flash-1214", enabled: false };
    mock((url) =>
      url === "/api/models"
        ? response({ data: [shadowed, target] })
        : url === "/api/model-routes"
          ? response({
              data: [
                {
                  id: "route-1",
                  pattern: "deepseek-v4.1-flash",
                  match_type: "exact",
                  target_model_id: "deepseek-v4.1-flash-1214",
                  upstream_id: null,
                  position: 0,
                  enabled: true,
                  description: null,
                  created_at: model.created_at,
                  updated_at: model.updated_at,
                },
              ],
            })
          : undefined,
    );
    mount(KeysPage);
    fireEvent.click(await screen.findByRole("button", { name: "创建 Key" }));
    expect(
      await screen.findByLabelText("deepseek-v4.1-flash（模型路由指向不可用的模型）"),
    ).toBeTruthy();
  });

  it("surfaces a model route load failure without blocking key editing", async () => {
    mock((url) =>
      url === "/api/model-routes"
        ? response({ error: { code: "internal_error", message: "模型路由服务不可用" } }, 500)
        : undefined,
    );
    mount(KeysPage);
    fireEvent.click(await screen.findByRole("button", { name: "创建 Key" }));
    expect(await screen.findByText("模型路由加载失败")).toBeTruthy();
    expect(screen.getByText("模型路由服务不可用")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.getByLabelText("所有模型（*，含未来新增模型）")).toBeTruthy();
  });
});
