// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  model,
  mountUpstreams,
  openUpstreamPicker,
  response,
  setFetch,
  upstream,
} from "../models/management-helpers";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("upstream editor navigation protection", () => {
  it("allows normal navigation while a dirty form is saving", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === "PUT") return new Promise<Response>(() => {});
      return response({ data: url === "/api/models" ? [model] : [upstream] });
    });
    setFetch(fetch);
    const { router } = mountUpstreams("/upstreams/upstream-1/settings");
    await screen.findByRole("heading", { name: "Primary" });
    fireEvent.click(await screen.findByRole("button", { name: "保存上游" }));
    await screen.findByRole("button", { name: "保存中…" });

    void router.navigate("/other");
    await screen.findByRole("heading", { name: "Other" });
    expect(router.state.location.pathname).toBe("/other");
  });

  it("wraps ArrowUp to the last system-model candidate from an unselected state", async () => {
    setFetch(
      vi.fn(async (url: string) =>
        response({
          data: url === "/api/models" ? [model, { ...model, model_id: "example-2" }] : [],
        }),
      ),
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "example" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));

    const row = within(region).getAllByRole("listitem")[0];
    const binding = within(row).getByRole("combobox", { name: "系统模型 ID" });
    fireEvent.focus(binding);
    fireEvent.change(binding, { target: { value: "exa" } });
    const last = await within(row).findByRole("option", { name: "example-2" });
    fireEvent.keyDown(binding, { key: "ArrowUp" });
    await waitFor(() => expect(last.getAttribute("data-active")).toBe("true"));
    fireEvent.keyDown(binding, { key: "Enter" });
    expect((binding as HTMLInputElement).value).toBe("example-2");
  });

  it("keeps the committed model while searching and Escape restores the saved value", async () => {
    setFetch(
      vi.fn(async (url: string) => response({ data: url === "/api/models" ? [model] : [] })),
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "example" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));

    const binding = within(within(region).getAllByRole("listitem")[0]).getByRole("combobox", {
      name: "系统模型 ID",
    });
    fireEvent.focus(binding);
    fireEvent.change(binding, { target: { value: "exa" } });
    await waitFor(() => expect((binding as HTMLInputElement).value).toBe("exa"));
    fireEvent.blur(binding);
    await waitFor(() => expect((binding as HTMLInputElement).value).toBe("example"));
  });
});
