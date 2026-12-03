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
  lifecycle: "standard",
  control: { type: "toggle" },
  value: true,
  default_value: false,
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
    expect(await screen.findByRole("heading", { name: "普通功能" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "价格同步" })).toBeTruthy();
    expect(screen.getByText("prices.sync")).toBeTruthy();
    expect(screen.getByText(/来源：数据库 · revision 1/)).toBeTruthy();
    expect(screen.getByText(/默认\s*关闭/)).toBeTruthy();
  });

  it("confirms a switch change and sends the current revision", async () => {
    let current = feature;
    const fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
      if (url === "/api/features") return Promise.resolve(response({ data: [current] }));
      if (url === "/api/features/prices.sync" && init.method === "PUT") {
        current = { ...feature, enabled: false, value: false, revision: 2 };
        return Promise.resolve(response(current));
      }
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
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("switch", { name: "开启 价格同步" })).toBeTruthy();
  });

  it("names the image endpoint effects in the image gate confirmation", async () => {
    const imageFeature = {
      ...feature,
      key: "images.generate",
      name: "生图",
      lifecycle: "experimental" as const,
      value: false,
      enabled: false,
      owner: "platform",
      exit_criteria: "稳定运行 30 天",
      remove_after: "2027-06-30",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url === "/api/features" ? response({ data: [imageFeature] }) : response({ data: [] }),
        ),
      ),
    );
    mount();
    fireEvent.click(await screen.findByRole("switch", { name: "开启 生图" }));
    const dialog = await screen.findByRole("dialog", { name: "开启 生图？" });
    expect(dialog.textContent).toContain("/v1/images/generations");
    expect(dialog.textContent).toContain("/v1/models");
  });
});

describe("experimental typed controls", () => {
  it("renders the experimental section and saves a number value", async () => {
    const experimental = {
      key: "demo.number",
      name: "演示数值",
      description: "实验性数值控件",
      lifecycle: "experimental" as const,
      control: { type: "number" as const, min: 0, max: 10 },
      value: 5,
      default_value: 5,
      source: "database" as const,
      revision: 1,
      owner: "platform",
      exit_criteria: "验证完成",
      remove_after: "2027-06-30",
    };
    let current = experimental;
    const fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
      if (url === "/api/features") return Promise.resolve(response({ data: [feature, current] }));
      if (url === "/api/features/demo.number" && init.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { value: number };
        current = { ...experimental, value: body.value, revision: 2 };
        return Promise.resolve(response(current));
      }
      return Promise.resolve(response({ data: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    mount();
    const heading = await screen.findByRole("heading", { name: "实验性功能" });
    const section = heading.closest("section");
    expect(section).not.toBeNull();
    const standardSection = screen.getByRole("heading", { name: "普通功能" }).closest("section");
    expect(within(standardSection as HTMLElement).queryByRole("spinbutton")).toBeNull();
    const input = within(section as HTMLElement).getByRole("spinbutton", {
      name: "演示数值",
    });
    expect(screen.getByText(/owner platform/)).toBeTruthy();
    fireEvent.change(input, { target: { value: "" } });
    expect(screen.getByText("请输入有效数字")).toBeTruthy();
    const save = within(section as HTMLElement).getByRole("button", { name: "保存" });
    expect(save).toHaveProperty("disabled", true);
    fireEvent.change(input, { target: { value: "11" } });
    expect(screen.getByText("请输入有效数字")).toBeTruthy();
    expect(save).toHaveProperty("disabled", true);
    fireEvent.change(input, { target: { value: "5.0" } });
    expect(save).toHaveProperty("disabled", true);
    fireEvent.change(input, { target: { value: "6" } });
    fireEvent.click(save);
    const dialog = await screen.findByRole("dialog", { name: "保存 演示数值？" });
    expect(dialog.textContent).toContain("从 5 改为 6");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
      expect(call).toBeTruthy();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        value: 6,
        expected_revision: 1,
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect((screen.getByRole("spinbutton", { name: "演示数值" }) as HTMLInputElement).value).toBe(
        "6",
      ),
    );
  });
});
