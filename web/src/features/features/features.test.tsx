// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import FeaturesPage from "./page";

const feature = {
  key: "prices.sync",
  name: "价格同步",
  description: "从受控价格源获取报价，审核差异并应用到全局或上游价格档案。",
  enabled: true,
  source: "database" as const,
  revision: 1,
  default_enabled: false,
  local_surface: "/prices",
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mount() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <FeaturesPage />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("feature center", () => {
  it("lists the registered feature with its effective source and revision", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url === "/api/features" ? response({ data: [feature] }) : response({ data: [] }),
        ),
      ),
    );
    mount();
    expect(await screen.findByRole("heading", { name: "产品功能" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "价格同步" })).toBeTruthy();
    expect(screen.getByText("prices.sync")).toBeTruthy();
    expect(screen.getByText(/来源：数据库 · revision 1/)).toBeTruthy();
  });

  it("confirms a switch change and sends the current revision", async () => {
    const fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
      if (url === "/api/features") return Promise.resolve(response({ data: [feature] }));
      if (url === "/api/features/prices.sync" && init.method === "PUT")
        return Promise.resolve(response({ ...feature, enabled: false, revision: 2 }));
      return Promise.resolve(response({ data: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("switch", { name: "关闭 价格同步" }));
    const dialog = await screen.findByRole("dialog", { name: "关闭 价格同步？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
      expect(call).toBeTruthy();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        enabled: false,
        expected_revision: 1,
      });
    });
  });
});
