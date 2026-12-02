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
      return response(
        {
          ...activeKey,
          id: "key-new",
          name: "demo",
          scopes: ["upstreams:write", "upstreams:read", "models:fetch"],
          key: "tn_demo_secret",
        },
        201,
      );
    }
    if (url.startsWith("/api/system-api-keys/") && method === "DELETE") {
      listKeys = listKeys.map((item) => ({ ...item, revoked_at: "2026-01-02T00:00:00Z" }));
      return response(undefined, 204);
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as unknown as typeof globalThis.fetch;
});

afterEach(cleanup);

describe("SystemAPIKeysPage create editor", () => {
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
  });

  it("revokes an active key and refreshes the list", async () => {
    listKeys = [activeKey];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "撤销" }));
    const confirm = await screen.findByRole("dialog", { name: "撤销系统 API Key" });
    fireEvent.click(within(confirm).getByRole("button", { name: "确认" }));

    await waitFor(() => expect(screen.getByText("已撤销")).toBeTruthy());
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "/api/system-api-keys/key-1",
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
