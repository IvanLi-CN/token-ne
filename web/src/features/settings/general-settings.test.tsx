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
});

describe("general settings", () => {
  it("searches regions and saves the chosen business timezone", async () => {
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
    await screen.findByText("Europe/Berlin");
    expect(screen.getByText("环境变量")).toBeTruthy();
    expect(screen.getByLabelText("业务时区")).toBeTruthy();

    fireEvent.click(screen.getByRole("combobox", { name: "业务时区" }));
    const search = await screen.findByRole("searchbox", { name: "搜索地区，例如 Asia/Shanghai" });
    fireEvent.change(search, { target: { value: "Asia/Shang" } });
    fireEvent.click(await screen.findByRole("option", { name: /Asia\/Shanghai/ }));

    // Reopening the picker must not keep the previous search filter.
    fireEvent.click(screen.getByRole("combobox", { name: "业务时区" }));
    const reopened = await screen.findByRole("searchbox", {
      name: "搜索地区，例如 Asia/Shanghai",
    });
    expect((reopened as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("option", { name: /Asia\/Shanghai/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存业务时区" }));

    await waitFor(() => expect(saved).toEqual({ timezone: "Asia/Shanghai" }));
    expect(await screen.findByText(/已保存业务时区/)).toBeTruthy();
    expect(screen.getByText("数据库")).toBeTruthy();
  });
});
