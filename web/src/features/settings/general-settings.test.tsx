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
    const { container } = render(
      <AppProviders client={createQueryClient()}>
        <GeneralSettingsCard />
      </AppProviders>,
    );
    await screen.findByDisplayValue("Europe/Berlin");
    expect(screen.getByText("环境变量")).toBeTruthy();
    expect(screen.getByLabelText("业务时区")).toBeTruthy();
    const picker = screen.getByRole("combobox", { name: "业务时区" });

    // Opening keeps the current value in the field and selects it, so typing
    // replaces it the way a native combobox does.
    fireEvent.click(picker);
    expect((picker as HTMLInputElement).value).toBe("Europe/Berlin");
    expect((picker as HTMLInputElement).selectionStart).toBe(0);
    expect((picker as HTMLInputElement).selectionEnd).toBe("Europe/Berlin".length);
    expect(screen.getAllByRole("option").length).toBeGreaterThan(1);

    // Arrow keys move the virtual focus through the open list.
    const beforeArrow = picker.getAttribute("aria-activedescendant");
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    const afterArrow = picker.getAttribute("aria-activedescendant");
    expect(afterArrow).not.toBe(beforeArrow);
    expect(document.getElementById(afterArrow as string)?.getAttribute("role")).toBe("option");

    // Typing replaces the selected value and filters the list.
    fireEvent.change(picker, { target: { value: "Asia/Shang" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    fireEvent.keyDown(picker, { key: "Enter" });
    expect((picker as HTMLInputElement).value).toBe("Asia/Shanghai");

    // Reopening shows the saved value again and drops the previous filter.
    fireEvent.click(picker);
    expect((picker as HTMLInputElement).value).toBe("Asia/Shanghai");
    expect(screen.getAllByRole("option").length).toBeGreaterThan(1);

    // Closing with the chevron drops the typed filter.
    fireEvent.change(picker, { target: { value: "Asia" } });
    // The open popover marks the trigger button aria-hidden, so query the DOM.
    const chevron = container.querySelector(".search-select-chevron");
    if (!(chevron instanceof HTMLButtonElement)) throw new Error("chevron missing");
    fireEvent.pointerDown(chevron, { pointerId: 1, pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(chevron, { pointerId: 1, pointerType: "mouse", button: 0 });
    expect((picker as HTMLInputElement).value).toBe("Asia/Shanghai");
    expect(picker.getAttribute("aria-expanded")).toBe("false");

    // Typing into a focused but closed field keeps the character, and Escape
    // then closes and restores the committed value.
    fireEvent.focusIn(picker);
    fireEvent.change(picker, { target: { value: "Asia" } });
    expect((picker as HTMLInputElement).value).toBe("Asia");
    fireEvent.keyDown(picker, { key: "Escape" });
    expect((picker as HTMLInputElement).value).toBe("Asia/Shanghai");
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listbox")).toBeNull();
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
    expect(await screen.findByDisplayValue("US/Pacific")).toBeTruthy();
  });

  it("brings the current value into view when it opens", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) =>
        url === "/api/settings/general"
          ? Promise.resolve(
              response({
                timezone: "Europe/Berlin",
                effective_source: { timezone: "environment" },
              }),
            )
          : Promise.resolve(response({}, 404)),
      ),
    );
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    render(
      <AppProviders client={createQueryClient()}>
        <GeneralSettingsCard />
      </AppProviders>,
    );
    fireEvent.click(await screen.findByRole("combobox", { name: "业务时区" }));
    await waitFor(() => {
      const targets = scrollIntoView.mock.contexts.filter(
        (node): node is Element => node instanceof Element,
      );
      expect(targets.some((node) => node.getAttribute("data-selected") === "true")).toBe(true);
    });
  });
});
