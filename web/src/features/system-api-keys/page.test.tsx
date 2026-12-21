// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { SystemAPIKey } from "./api";
import SystemAPIKeysPage from "./page";

function response(body: unknown, status = 200) {
  return status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
}

const activeKey: SystemAPIKey = {
  id: "key-1",
  name: "demo-key",
  scopes: ["upstreams:read"],
  created_at: "2026-01-01T00:00:00Z",
  last_used_at: null,
  revoked_at: null,
};
let listKeys: SystemAPIKey[] = [];

function renderPage() {
  const router = createMemoryRouter(
    [{ path: "/system/api-keys", element: <SystemAPIKeysPage /> }],
    { initialEntries: ["/system/api-keys"] },
  );
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  listKeys = [];
  globalThis.fetch = vi.fn(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/system-api-keys" && method === "GET") return response({ data: listKeys });
    if (url === "/api/system-api-keys" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        name: string;
        scopes: SystemAPIKey["scopes"];
      };
      const { key, ...row } = {
        ...activeKey,
        id: "key-new",
        name: body.name,
        scopes: body.scopes,
        key: "tn_demo_secret",
      };
      listKeys = [row, ...listKeys];
      return response({ ...row, key }, 201);
    }
    if (url.startsWith("/api/system-api-keys/") && method === "DELETE") {
      const id = url.split("/").pop();
      if (!listKeys.some((item) => item.id === id)) return response(undefined, 404);
      listKeys = listKeys.map((item) =>
        item.id === id ? { ...item, revoked_at: "2026-01-02T00:00:00Z" } : item,
      );
      return response(undefined, 204);
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as unknown as typeof globalThis.fetch;
});

afterEach(cleanup);

describe("SystemAPIKeysPage create editor", () => {
  it("links to the instance-generated userscript", async () => {
    renderPage();
    const link = await screen.findByRole("link", { name: "安装 HUB Companion" });
    expect(link.getAttribute("href")).toBe("/hub-companion.user.js");
  });

  it("closes an untouched create form without asking to discard", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "创建 Key" }));

    const editor = await screen.findByRole("dialog", { name: "创建系统 API Key" });
    fireEvent.click(within(editor).getByRole("button", { name: "关闭" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "创建系统 API Key" })).toBeNull(),
    );
    expect(screen.queryByRole("dialog", { name: "放弃未保存修改？" })).toBeNull();
  });

  it("creates a key and shows the one-time secret", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "创建 Key" }));
    const editor = await screen.findByRole("dialog", { name: "创建系统 API Key" });
    fireEvent.change(within(editor).getByLabelText("名称"), { target: { value: "demo" } });
    fireEvent.click(within(editor).getByRole("button", { name: "创建 Key" }));

    const secret = await screen.findByRole("dialog", { name: "保存一次性 Key" });
    expect((within(secret).getByLabelText("一次性明文 Key") as HTMLTextAreaElement).value).toBe(
      "tn_demo_secret",
    );
    const post = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url, init]) => String(url) === "/api/system-api-keys" && init?.method === "POST",
    );
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      name: "demo",
      scopes: ["upstreams:write", "upstreams:read", "models:fetch", "conversations:write"],
    });
    expect(listKeys[0]?.name).toBe("demo");

    fireEvent.click(within(secret).getByLabelText("我已复制并安全保存此 Key"));
    fireEvent.click(within(secret).getByRole("button", { name: "完成并清除明文" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "保存一次性 Key" })).toBeNull(),
    );
    expect(await screen.findByText("demo")).toBeTruthy();
  });

  it("revokes only the selected key and refreshes the list", async () => {
    listKeys = [activeKey, { ...activeKey, id: "key-2", name: "second-key" }];
    renderPage();
    const revoke = await screen.findAllByRole("button", { name: "撤销" });
    const secondRevoke = revoke[1];
    if (!secondRevoke) throw new Error("second revoke button missing");
    fireEvent.click(secondRevoke);
    const confirm = await screen.findByRole("dialog", { name: "撤销系统 API Key" });
    fireEvent.click(within(confirm).getByRole("button", { name: "确认" }));

    await waitFor(() => expect(screen.getByText("已撤销")).toBeTruthy());
    expect(screen.getAllByText("有效")).toHaveLength(1);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "/api/system-api-keys/key-2",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("asks before discarding a changed create form", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "创建 Key" }));

    const editor = await screen.findByRole("dialog", { name: "创建系统 API Key" });
    fireEvent.change(within(editor).getByLabelText("名称"), { target: { value: "demo" } });
    fireEvent.click(within(editor).getByRole("button", { name: "关闭" }));

    const confirm = await screen.findByRole("dialog", { name: "放弃未保存修改？" });
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "放弃未保存修改？" })).toBeNull(),
    );
    expect(screen.getByRole("dialog", { name: "创建系统 API Key" })).toBeTruthy();
  });
});
