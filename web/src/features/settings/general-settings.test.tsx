// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "../../app/providers";
import { createQueryClient } from "../../lib/query-client";
import { GeneralSettingsCard } from "./general-settings";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("general settings", () => {
  it("opens the panel, searches regions and saves the chosen business timezone", async () => {
    let saved: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url !== "/api/settings/general") return Promise.resolve(response({}, 404));
        if (init?.method === "PUT") {
          saved = JSON.parse(String(init.body));
          return Promise.resolve(
            response({ timezone: "Asia/Shanghai", effective_source: { timezone: "database" } }),
          );
        }
        return Promise.resolve(
          response({ timezone: "Europe/Berlin", effective_source: { timezone: "environment" } }),
        );
      }),
    );
    render(
      <AppProviders client={createQueryClient()}>
        <GeneralSettingsCard />
      </AppProviders>,
    );
    const picker = await screen.findByRole("combobox", { name: "业务时区" });
    expect(picker.textContent).toBe("Europe/Berlin");
    expect(screen.getByText("环境变量")).toBeTruthy();
    expect(screen.getByLabelText("业务时区")).toBeTruthy();

    // 触发器只显示当前值；搜索框在弹层里，打开时列出完整集合。
    fireEvent.click(picker);
    expect(picker.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("option", { name: /Europe\/Berlin/, selected: true })).toBeTruthy();
    expect(screen.getByLabelText("搜索时区")).toBeTruthy();

    // 面板内搜索过滤列表，选中后回写触发器。
    const search = screen.getByLabelText("搜索时区");
    fireEvent.change(search, { target: { value: "Asia/Shang" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(screen.getByRole("option", { name: /Asia\/Shanghai/ }));
    expect(picker.textContent).toBe("Asia/Shanghai");
    expect(picker.getAttribute("aria-expanded")).toBe("false");

    // 重新打开：上次的搜索被丢掉，列表回到完整集合，当前值仍选中。
    fireEvent.click(picker);
    expect(picker.textContent).toBe("Asia/Shanghai");
    expect(screen.getByRole("option", { name: /Asia\/Shanghai/, selected: true })).toBeTruthy();
    expect((screen.getByLabelText("搜索时区") as HTMLInputElement).value).toBe("");
    // 关闭也要丢掉搜索：先把当前值过滤掉，Escape 关闭后再重开。
    fireEvent.change(screen.getByLabelText("搜索时区"), { target: { value: "Europe" } });
    expect(screen.queryByRole("option", { name: /Asia\/Shanghai/ })).toBeNull();
    fireEvent.keyDown(screen.getByLabelText("搜索时区"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(picker.textContent).toBe("Asia/Shanghai");
    fireEvent.click(picker);
    expect((screen.getByLabelText("搜索时区") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("option", { name: /Europe\/Berlin/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /Asia\/Shanghai/, selected: true })).toBeTruthy();
    // 打开时光标落在当前值上，方向键移动的是同一条 activedescendant。
    const reopened = screen.getByLabelText("搜索时区");
    const seeded = reopened.getAttribute("aria-activedescendant");
    expect(seeded && document.getElementById(seeded)?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(reopened, { key: "ArrowDown" });
    expect(reopened.getAttribute("aria-activedescendant")).not.toBe(seeded);
    fireEvent.keyDown(screen.getByLabelText("搜索时区"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "保存业务时区" }));

    await waitFor(() => expect(saved).toEqual({ timezone: "Asia/Shanghai" }));
    expect(await screen.findByText(/已保存业务时区/)).toBeTruthy();
    expect(screen.getByText("数据库")).toBeTruthy();
  });

  it("keeps an effective zone the browser's canonical list omits", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation((url: string) =>
          url === "/api/settings/general"
            ? Promise.resolve(
                response({ timezone: "US/Pacific", effective_source: { timezone: "environment" } }),
              )
            : Promise.resolve(response({}, 404)),
        ),
    );
    render(
      <AppProviders client={createQueryClient()}>
        <GeneralSettingsCard />
      </AppProviders>,
    );
    // 触发器只显示当前值；搜索框在弹层里，选项来自面板而非触发器本体。
    const picker = await screen.findByRole("combobox", { name: "业务时区" });
    expect(picker.textContent).toBe("US/Pacific");
    expect(picker.tagName).toBe("BUTTON");
  });
});
