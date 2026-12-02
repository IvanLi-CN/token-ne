// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import SystemAPIKeysPage from "./page";

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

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
  globalThis.fetch = vi.fn(async (input) => {
    const url = String(input);
    if (url === "/api/system-api-keys") return response({ data: [] });
    return response({});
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
