// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  model,
  modelFetch,
  mountUpstreams,
  openUpstreamPicker,
  response,
  setFetch,
  upstream,
} from "./management-helpers";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

function bindingGroups(region: HTMLElement) {
  return within(region)
    .getAllByRole("list")
    .filter((list) => list.getAttribute("aria-label")?.startsWith("上游模型 "));
}

function bindingRows(region: HTMLElement) {
  return bindingGroups(region).flatMap((group) => within(group).getAllByRole("listitem"));
}

describe("upstreams binding groups", () => {
  beforeEach(() => stub());
  const stub = () => {
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) =>
      (init.method ?? "GET") === "GET" && !url.endsWith("/model-policy")
        ? response({ data: url === "/api/models" ? [model] : [] })
        : undefined,
    );
    setFetch(fetch);
    return { fetch };
  };

  it("blocks a duplicate system model before saving and marks both rows", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "GET" || !init.method
        ? response({ data: url === "/api/models" ? [model] : [] })
        : response(upstream, 200),
    );
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "alpha", model_id: "example", enabled: true },
        { upstream_model_id: "beta", model_id: "example", enabled: true },
      ],
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(within(region).getAllByText("绑定冲突")).toHaveLength(2);
    expect(within(region).getAllByText("系统模型重复")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Dup" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://dup.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    expect((await screen.findByRole("alert")).textContent).toContain("绑定冲突：");
    expect(
      fetch.mock.calls.some(([, init]) => init?.method === "PUT" || init?.method === "POST"),
    ).toBe(false);
    expect(
      within(region)
        .getAllByRole("combobox", { name: "系统模型 ID" })
        .every((node) => node.getAttribute("aria-invalid") === "true"),
    ).toBe(true);
    // A clicked conflict lands on the counterpart row and pulses it.
    const rows = bindingRows(region);
    fireEvent.click(within(rows[0]).getByRole("button", { name: /绑定冲突/ }));
    await waitFor(() => expect(rows[1].getAttribute("data-flash")).toBe("true"));
    fireEvent.click(within(rows[0]).getByRole("button", { name: /点击定位到冲突行/ }));
    await waitFor(() => expect(rows[1].getAttribute("data-flash")).toBe("true"));
  });

  it("groups repeated upstream models and appends system-model rows", async () => {
    const fetch = modelFetch();
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "shared", model_id: "alpha", enabled: true },
        { upstream_model_id: "shared", model_id: "beta", enabled: true },
        { upstream_model_id: "other", model_id: "gamma", enabled: true },
      ],
      initialFetchState: {
        status: "success",
        models: ["shared", "other", "fresh"],
        at: Date.now(),
      },
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(bindingGroups(region)).toHaveLength(2);
    expect(bindingRows(region)).toHaveLength(3);
    expect(within(region).queryByText("绑定冲突")).toBeNull();
    const picker = await openUpstreamPicker(region);
    expect(screen.queryByRole("option", { name: /shared/ })).toBeNull();
    expect(await screen.findByRole("option", { name: /fresh/ })).toBeTruthy();
    fireEvent.keyDown(picker.search, { key: "Escape" });
    fireEvent.click(within(region).getByRole("button", { name: "添加系统模型到 shared" }));
    expect(bindingGroups(region)).toHaveLength(2);
    const rows = bindingRows(region);
    expect(rows).toHaveLength(4);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(rows[2]).getByRole("combobox", { name: "系统模型 ID" }),
      ),
    );
    // A duplicate system model across two groups is still a conflict.
    fireEvent.change(within(rows[2]).getByRole("combobox", { name: "系统模型 ID" }), {
      target: { value: "gamma" },
    });
    fireEvent.blur(within(rows[2]).getByRole("combobox", { name: "系统模型 ID" }));
    const after = bindingRows(region);
    expect(within(after[2]).getByText("系统模型重复")).toBeTruthy();
    expect(within(after[3]).getByText("系统模型重复")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Grouped" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://grouped.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    expect((await screen.findByRole("alert")).textContent).toContain("绑定冲突：");
    expect(
      fetch.mock.calls.some(([, init]) => init?.method === "PUT" || init?.method === "POST"),
    ).toBe(false);
  });

  it("leaves the appended system model empty when its same-name model is already bound", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [{ upstream_model_id: "shared", model_id: "shared", enabled: true }],
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    fireEvent.click(within(region).getByRole("button", { name: "添加系统模型到 shared" }));
    const rows = bindingRows(region);
    expect(rows).toHaveLength(2);
    const selector = within(rows[1]).getByRole("combobox", {
      name: "系统模型 ID",
    }) as HTMLInputElement;
    expect(selector.value).toBe("");
    await waitFor(() => expect(document.activeElement).toBe(selector));
  });

  it("saves every row of a grouped upstream model", async () => {
    const alpha = { ...model, model_id: "alpha" };
    const beta = { ...model, model_id: "beta" };
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "GET") {
        return response({ data: url === "/api/models" ? [alpha, beta] : [] });
      }
      return response(upstream, init.method === "POST" ? 201 : 200);
    });
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "shared", model_id: "alpha", enabled: true },
        { upstream_model_id: "shared", model_id: "beta", enabled: true },
      ],
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    await within(region).findByText("shared");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Grouped" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://grouped.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    const call = await waitFor(() => {
      const found = fetch.mock.calls.find(
        ([, init]) => init?.method === "PUT" || init?.method === "POST",
      );
      expect(found).toBeTruthy();
      return found;
    });
    const body = JSON.parse(String(call?.[1]?.body)) as {
      models: { upstream_model_id: string; model_id: string }[];
    };
    expect(body.models.map((row) => `${row.upstream_model_id}:${row.model_id}`)).toEqual([
      "shared:alpha",
      "shared:beta",
    ]);
  });

  it("removes the last row of a grouped upstream model", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "shared", model_id: "alpha", enabled: true },
        { upstream_model_id: "shared", model_id: "beta", enabled: true },
        { upstream_model_id: "other", model_id: "gamma", enabled: true },
      ],
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(bindingGroups(region)).toHaveLength(2);
    fireEvent.click(within(region).getByRole("button", { name: "移除 shared / beta" }));
    expect(bindingGroups(region)).toHaveLength(2);
    expect(bindingRows(region)).toHaveLength(2);
    fireEvent.click(within(region).getByRole("button", { name: "移除 shared / alpha" }));
    expect(bindingGroups(region)).toHaveLength(1);
    expect(bindingRows(region)).toHaveLength(1);
    expect(within(region).getByText("other")).toBeTruthy();
  });

  it("renders a server binding error on the row its path names", async () => {
    const second = { ...model, model_id: "beta-model" };
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST")
        return response(
          {
            error: {
              code: "validation_failed",
              message: "invalid upstream",
              details: [{ path: "models[1].model_id", reason: "must be a unique model ID" }],
            },
          },
          422,
        );
      return response({ data: url === "/api/models" ? [model, second] : [] });
    });
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "alpha", model_id: "example", enabled: true },
        { upstream_model_id: "beta", model_id: "beta-model", enabled: true },
      ],
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Rows" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://rows.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("models[1].model_id");
    const rows = bindingRows(region);
    expect(rows[1].textContent).toContain("系统模型 ID 重复");
    expect(
      within(rows[1]).getByRole("combobox", { name: "系统模型 ID" }).getAttribute("aria-invalid"),
    ).toBe("true");
  });

  it("keeps the server error when a new system model cannot be created", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST")
        return response(
          {
            error: {
              code: "storage_unavailable",
              message: "storage operation unavailable",
              details: [],
            },
          },
          503,
        );
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "new-model", model_id: "new-model", enabled: true },
      ],
    });
    fireEvent.change(await screen.findByLabelText("名称"), { target: { value: "Fresh" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fresh.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("storage operation unavailable");
    expect(alert.textContent).not.toContain("新建系统模型失败");
    expect(await screen.findByText(/系统模型创建失败，上游未保存/)).toBeTruthy();
  });

  it("refreshes models after a rejected upstream so a retry only adds the remainder", async () => {
    const created: string[] = [];
    const list = [model];
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { model_id: string };
        created.push(body.model_id);
        list.push({ ...model, model_id: body.model_id, enabled: false });
        return response({ ...model, model_id: body.model_id, enabled: false }, 201);
      }
      if (init.method === "POST" || init.method === "PUT")
        return response(
          {
            error: {
              code: "validation_failed",
              message: "invalid upstream",
              details: [{ path: "models[0].model_id", reason: "must be a unique model ID" }],
            },
          },
          422,
        );
      return response({ data: url === "/api/models" ? list : [] });
    });
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "new-model", model_id: "new-model", enabled: true },
      ],
    });
    fireEvent.change(await screen.findByLabelText("名称"), { target: { value: "Retry" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://retry.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(created).toEqual(["new-model"]));
  });
});
