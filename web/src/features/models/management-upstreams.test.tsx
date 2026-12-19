// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mock,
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

describe("upstreams management", () => {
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
  it("creates an upstream from a fetched upstream model and a typed system model, saving only on submit", async () => {
    const created: unknown[] = [];
    let finish: (value: Response) => void = () => {};
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST" && url === "/api/upstreams/models/fetch")
        return response({ data: ["fresh-model"] });
      if (init.method === "POST" && url === "/api/models") {
        created.push(JSON.parse(String(init.body)));
        return response({ ...model, model_id: "typed-model", enabled: false }, 201);
      }
      if (init.method === "POST" && url === "/api/upstreams")
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return (init.method ?? "GET") === "GET" && !url.endsWith("/models/fetch")
        ? response({ data: url === "/api/models" ? [model] : [] })
        : undefined;
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "New upstream" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://new.example.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "write-only-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([url]) => url === "/api/upstreams/models/fetch")).toBe(true),
    );
    const upstreamRegion = screen.getByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(upstreamRegion);
    fireEvent.click(await screen.findByRole("option", { name: /fresh-model/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加 1 个" }));
    // The dropdown option adds the binding immediately; the row is edited below.
    const item = bindingRows(upstreamRegion)[0];
    fireEvent.change(within(item).getByRole("combobox", { name: "系统模型 ID" }), {
      target: { value: "typed-model" },
    });
    fireEvent.blur(within(item).getByRole("combobox", { name: "系统模型 ID" }));
    // Typing a system model does not create it yet.
    expect(created).toHaveLength(0);
    expect(
      (within(item).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("typed-model");
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    // The typed system model is created first, and only then is the form sent.
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ model_id: "typed-model", enabled: false });
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "保存中…" })).toHaveProperty("disabled", true),
    );
    const body = JSON.parse(
      String(
        fetch.mock.calls.find(
          ([url, init]) => url === "/api/upstreams" && init?.method === "POST",
        )?.[1]?.body,
      ),
    );
    expect(body).toMatchObject({
      name: "New upstream",
      kind: "api_key",
      auth_style: "bearer",
      api_key: "write-only-secret",
      models: [{ upstream_model_id: "fresh-model", model_id: "typed-model", tier: null }],
    });
    // Creating an upstream has no saved row to borrow a key from.
    expect(body).not.toHaveProperty("upstream_id");
    finish(response(upstream, 201));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("puts fetched models in the multi-select dropdown and counts bound models", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: ["fresh-model", "example"] });
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fetch.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 2")).toBeTruthy();
    expect(await screen.findByText("获取成功，共 2 个模型")).toBeTruthy();
    // The result is not a separately rendered list; it lives in the dropdown.
    expect(within(region).queryByText("fresh-model")).toBeNull();
    const { trigger } = await openUpstreamPicker(region);
    expect(await screen.findAllByRole("option")).toHaveLength(2);
    expect(within(region).getByRole("button", { name: "添加全部" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("option", { name: /fresh-model/ }));
    expect(within(region).getByRole("button", { name: "添加 1 个" })).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(within(region).getByLabelText("已绑定 0，上游缺少 0，上游总数 2")).toBeTruthy();
    fireEvent.click(await screen.findByRole("option", { name: /example/ }));
    const addBoth = within(region).getByRole("button", { name: "添加 2 个" });
    fireEvent.click(addBoth);
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 2，上游缺少 0，上游总数 2")).toBeTruthy(),
    );
    expect(bindingRows(region)).toHaveLength(2);
    // The result belongs to the address that produced it.
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://other.test/v1" },
    });
    expect(within(region).queryByLabelText(/^已绑定 /)).toBeNull();
  });
  it("keeps the last fetched list while a refetch fails", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ error: { code: "upstream_unavailable", message: "boom" } }, 502);
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams("/upstreams/new", {
      initialFetchState: { status: "success", models: ["preview-model"], at: Date.now() },
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    fireEvent.click(screen.getByRole("button", { name: "重新获取" }));
    expect(await within(region).findByText("获取模型列表失败")).toBeTruthy();
    expect(within(region).getByLabelText("已绑定 0，上游缺少 0，上游总数 1")).toBeTruthy();
    await openUpstreamPicker(region);
    expect(await screen.findByRole("option", { name: /preview-model/ })).toBeTruthy();
  });
  it("adds every fetched-unbound model when nothing is staged", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: ["fresh-model", "example"] });
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fetch.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 2");
    fireEvent.click(within(region).getByRole("button", { name: "添加全部" }));
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 2，上游缺少 0，上游总数 2")).toBeTruthy(),
    );
    expect(bindingRows(region)).toHaveLength(2);
  });
  it("keeps chip removal on Enter instead of opening the picker", async () => {
    setFetch(
      vi.fn(async (url: string) =>
        response({
          data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
        }),
      ),
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(region);
    fireEvent.click(await screen.findByRole("option", { name: /example/ }));
    const remove = within(region).getByRole("button", { name: /移除 example/ });
    // The trigger's keydown must not swallow the chip button's activation.
    const event = createEvent.keyDown(remove, { key: "Enter" });
    fireEvent(remove, event);
    expect(event.defaultPrevented).toBe(false);
    fireEvent.click(remove);
    expect(within(region).queryByRole("button", { name: /移除 example/ })).toBeNull();
    expect(within(region).getByRole("button", { name: "添加全部" })).toBeTruthy();
  });
  it("shows loading feedback and a global success toast", async () => {
    let finish: (value: Response) => void = () => {};
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://slow.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect(await screen.findByText("正在获取模型列表…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "获取中…" })).toHaveProperty("disabled", true);
    finish(response({ data: ["fresh-model"] }));
    expect(await screen.findByText("获取成功，共 1 个模型")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "重新获取" })).toBeTruthy();
  });

  it("keeps the bulk add button width and summarizes more than nine selections", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `model-${index + 1}`);
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: names });
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://many.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 10")).toBeTruthy();
    await openUpstreamPicker(region);
    for (const name of names) {
      const option = (await screen.findAllByRole("option")).find(
        (candidate) => candidate.querySelector("code")?.textContent === name,
      );
      if (!option) throw new Error(`missing option ${name}`);
      fireEvent.click(option);
    }
    const addMany = within(region).getByRole("button", { name: "添加多个" });
    expect(addMany.className).toContain("w-[6.5rem]");
    fireEvent.click(addMany);
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 10，上游缺少 0，上游总数 10")).toBeTruthy(),
    );
  });

  it("renders an explicit empty state when the upstream returns no models", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: [] });
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://empty.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect(await screen.findByText("未获取到模型")).toBeTruthy();
    expect(await screen.findByText(/上游返回了 0 个模型/)).toBeTruthy();
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(region);
    expect(await screen.findByText("没有匹配的选项")).toBeTruthy();
  });

  it("seeds the fetch area from a demo preview state", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", {
      initialFetchState: { status: "success", models: ["preview-model"], at: Date.now() },
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 0，上游总数 1")).toBeTruthy();
    expect(within(region).getByRole("button", { name: "重新获取" })).toBeTruthy();
    expect(within(region).getByRole("button", { name: "添加全部" })).toBeTruthy();
    await openUpstreamPicker(region);
    // After a fetch the choices must match the fetched set; unrelated system
    // presets are not part of "上游总数".
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    fireEvent.click(await screen.findByRole("option", { name: /preview-model/ }));
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    await waitFor(() =>
      expect(within(region).getByLabelText("已绑定 1，上游缺少 0，上游总数 1")).toBeTruthy(),
    );
    expect(bindingRows(region)).toHaveLength(1);
  });
  it("counts local bindings missing from the upstream separately", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", {
      initialCapabilities: [
        { upstream_model_id: "atlas-1", model_id: "demo-scene-atlas", tier: null },
        { upstream_model_id: "atlas-1", model_id: "demo-scene-atlas-mini", tier: null },
      ],
      // Two fetched names and two local rows sharing one upstream model
      // separate the unique missing formula (1) from the row count (2).
      initialFetchState: {
        status: "success",
        models: ["fresh-model", "example"],
        at: Date.now(),
      },
    });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByLabelText("已绑定 0，上游缺少 1，上游总数 2")).toBeTruthy();
    const bindingList = within(region).getByRole("list", { name: "已绑定的上游模型" });
    expect(within(bindingList).getByText("上游缺少")).toBeTruthy();
    expect(bindingRows(region)).toHaveLength(2);
  });

  it("uses a large placeholder for an empty bound list", async () => {
    modelFetch();
    mountUpstreams("/upstreams/new", { initialFetchState: { status: "idle" } });
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    expect(await within(region).findByText("还没有绑定上游模型")).toBeTruthy();
    expect(region.querySelector(".empty-state .empty-art")).toBeTruthy();
    expect(within(region).getByText(/还没有获取模型列表/)).toBeTruthy();
  });

  it("reports a missing Base URL and a failed fetch", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response(
          {
            error: {
              code: "upstream_unavailable",
              message: "could not read the upstream model list",
              request_id: "request-1",
              details: [{ path: "base_url", reason: "upstream returned HTTP 401 for /v1/models" }],
            },
          },
          502,
        );
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect((await screen.findByRole("alert")).textContent).toContain("请先填写 Base URL");
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://fail.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    expect((await screen.findByRole("alert")).textContent).toContain("HTTP 401");
  });
  it("offers a matching system model and inherits the upstream tier", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const list = screen.getByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(list);
    fireEvent.change(search, { target: { value: "only-upstream" } });
    fireEvent.click(within(list).getByRole("button", { name: "添加 1 个" }));
    const item = within(list).getAllByRole("listitem")[0];
    expect(within(list).getByText("only-upstream")).toBeTruthy();
    expect(
      within(item).getByRole("combobox", { name: /only-upstream.*档位/ }).textContent,
    ).toContain("继承（普通）");
    expect(within(item).getByText("不可用")).toBeTruthy();
    // With no confident match, the upstream ID stays as a manual system-model
    // value and is only created at save time.
    expect(
      (within(item).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("only-upstream");
    const binding = within(item).getByRole("combobox", { name: "系统模型 ID" });
    fireEvent.focus(binding);
    const createOption = within(item).getByRole("option", {
      name: /使用「only-upstream」作为系统模型 ID/,
    });
    fireEvent.click(createOption);
    fireEvent.change(binding, { target: { value: "exa" } });
    const preset = within(item).getByRole("option", { name: "example" });
    fireEvent.click(preset);
    expect((binding as HTMLInputElement).value).toBe("example");
    expect(within(item).queryByText("不可用")).toBeNull();

    fireEvent.click(within(item).getByRole("button", { name: /移除 only-upstream/ }));
    expect(screen.getByText("还没有绑定上游模型")).toBeTruthy();
  });
  it("autocompletes upstream model IDs before anything is fetched", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    // Nothing was fetched, yet the system presets already autocomplete.
    expect((await screen.findAllByRole("option")).length).toBeGreaterThan(0);
    fireEvent.change(search, { target: { value: "exa" } });
    expect((await screen.findAllByRole("option"))[0].textContent).toContain("example");
    // Typing a bare ID that no source holds still adds it, marked unavailable.
    fireEvent.change(search, { target: { value: "only-upstream" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    const item = bindingRows(region)[0];
    expect(within(region).getByText("only-upstream")).toBeTruthy();
    expect(within(item).getByText("不可用")).toBeTruthy();
  });
  it("autocompletes the binding by the same-name system model first", async () => {
    modelFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    const region = await screen.findByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "example" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    const item = bindingRows(region)[0];
    // The preset with the same ID is chosen, so the row is usable right away.
    expect(
      (within(item).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("example");
    // An enabled same-name model inherits the routable upstream tier.
    expect(within(item).queryByText("不可用")).toBeNull();
  });
  it("refuses to save while an upstream model has no system model", async () => {
    setFetch(
      vi.fn(async (url: string) =>
        response({
          data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
        }),
      ),
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Half" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://half.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "unmapped" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    // Same-name default is filled; clear it to exercise the half-filled guard.
    fireEvent.change(within(region).getByRole("combobox", { name: "系统模型 ID" }), {
      target: { value: "" },
    });
    fireEvent.blur(within(region).getByRole("combobox", { name: "系统模型 ID" }));
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    expect((await screen.findByRole("alert")).textContent).toContain("还没有选系统模型");
  });
  it("shows an unavailable state when the settings tab names a missing upstream", async () => {
    modelFetch();
    mountUpstreams("/upstreams/missing-upstream/settings");
    expect(await screen.findByText(/该上游不存在或已归档/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "返回上游列表" })[0]?.getAttribute("href")).toBe(
      "/upstreams?presentation=list",
    );
    expect(screen.queryByRole("heading", { name: "上游连接" })).toBeNull();
  });
  it("adds an unknown upstream model with a same-name system model and creates it on save", async () => {
    const created: unknown[] = [];
    const posted: unknown[] = [];
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST") {
        created.push(JSON.parse(String(init.body)));
        return response({ ...model, model_id: "brand-new", enabled: false }, 201);
      }
      if (url === "/api/upstreams" && init.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return response(upstream, 201);
      }
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByText("还没有绑定上游模型");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "New upstream" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://new.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "secret" } });
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    const { search } = await openUpstreamPicker(region);
    fireEvent.change(search, { target: { value: "brand-new" } });
    fireEvent.click(within(region).getByRole("button", { name: "添加 1 个" }));
    expect(
      (within(region).getByRole("combobox", { name: "系统模型 ID" }) as HTMLInputElement).value,
    ).toBe("brand-new");
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ model_id: "brand-new", enabled: false });
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({
      models: [{ upstream_model_id: "brand-new", model_id: "brand-new" }],
    });
  });
  it("defaults the system model to the same name and only creates it at save time", async () => {
    const created: unknown[] = [];
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/models" && init.method === "POST") {
        created.push(JSON.parse(String(init.body)));
        return response({ ...model, model_id: "example" }, 201);
      }
      if (url === "/api/upstreams" && init.method === "PUT") return response(upstream);
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    await screen.findByText("Primary");
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    // Editing an existing upstream never writes on its own.
    expect(created).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(created).toHaveLength(0));
  });
  it("reuses the saved key when fetching the model list while editing", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams/models/fetch" && init.method === "POST")
        return response({ data: ["reported-model"] });
      return response({
        data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
      });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    // The key field stays blank: it is write-only, so the request must name the row instead.
    expect((screen.getByLabelText("替换 API Key") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() =>
      expect(fetch.mock.calls.find(([url]) => url === "/api/upstreams/models/fetch")).toBeTruthy(),
    );
    const call = fetch.mock.calls.find(([url]) => url === "/api/upstreams/models/fetch");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      base_url: "https://example.test/v1",
      upstream_id: "upstream-1",
      api_key: null,
    });
    // The fetched names join the autocomplete, so the fetched result is usable.
    const region = screen.getByRole("region", { name: "上游模型绑定" });
    await openUpstreamPicker(region);
    expect(
      (await screen.findAllByRole("option")).some((option) =>
        option.textContent?.includes("reported-model"),
      ),
    ).toBe(true);
  });
  it("fetches the current binding set before disabling and archives with recoverable wording", async () => {
    const current = {
      ...upstream,
      provider_preset: "openrouter",
      compatibility: { request_headers: { "X-Title": "token-ne" } },
      models: [{ ...upstream.models[0], upstream_model_id: "current" }],
    };
    const fetch = mock((url, init) =>
      init?.method === "POST" && url.endsWith("/archive")
        ? response(null, 204)
        : init?.method === "PUT" || url === "/api/upstreams/upstream-1"
          ? response(current)
          : undefined,
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "切换 Primary 的档位" }));
    const group = await screen.findByRole("group", { name: "Primary 的档位" });
    fireEvent.click(within(group).getByRole("button", { name: "关闭" }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "确认关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      JSON.parse(String(fetch.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]?.body)),
    ).toMatchObject({
      enabled: false,
      tier: "disabled",
      provider_preset: "openrouter",
      compatibility: { request_headers: { "X-Title": "token-ne" } },
      models: [{ upstream_model_id: "current" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    expect(screen.getByText(/配置与绑定保留/)).toBeTruthy();
    expect(screen.getByText(/可在回收站恢复/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) => url === "/api/upstreams/upstream-1/archive" && init?.method === "POST",
        ),
      ).toBe(true),
    );
  });
  it("saves the upstream model binding without retaining the secret", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "PUT"
        ? response(upstream)
        : response({
            data:
              url === "/api/models"
                ? [model]
                : url === "/api/upstreams"
                  ? [upstream]
                  : url === "/api/model-routes"
                    ? []
                    : [],
          }),
    );
    const { client } = mountUpstreams();
    await screen.findByText("Primary");
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("combobox", { name: /example.*档位/ });
    fireEvent.click(screen.getByRole("combobox", { name: /example.*档位/ }));
    fireEvent.click(await screen.findByRole("option", { name: "关闭" }));
    fireEvent.change(screen.getByLabelText("替换 API Key"), {
      target: { value: "secret-upstream" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true),
    );
    const call = fetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      api_key: "secret-upstream",
      kind: "api_key",
      models: [{ upstream_model_id: "example", model_id: "example", tier: "disabled" }],
    });
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain("secret-upstream");
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });
  it("shows real test status, latency and error summary", async () => {
    const { fetch } = stub();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "POST"
        ? response({ ok: false, status: 401, duration_ms: 37, error: "认证失败" })
        : response({ data: url === "/api/upstreams" ? [upstream] : [] }),
    );
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));
    await screen.findByText("测试失败");
    expect(screen.getByText("HTTP 401 · 37 ms")).toBeTruthy();
    expect(screen.getByText("认证失败")).toBeTruthy();
  });
  it("opens create and edit pages from their routes, even on a fresh mount", async () => {
    stub();
    mountUpstreams("/upstreams/new", {
      upstreamDraft: {
        name: "Preset draft",
        base_url: "https://preset.test/v1",
        api_key: "sk-preset",
      },
    });
    expect(await screen.findByRole("heading", { name: "创建上游" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".upstream-editor-layout")).toBeTruthy();
    expect(screen.getByRole("link", { name: "返回上游列表" })).toBeTruthy();
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("Preset draft");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://preset.test/v1",
    );
    cleanup();
    modelFetch();
    mountUpstreams("/upstreams/upstream-1/settings");
    expect(await screen.findByRole("heading", { name: "Primary" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByDisplayValue("Primary")).toBeTruthy();
  });
  it("warns before leaving dirty bindings and keeps fields after a server error", async () => {
    stub().fetch.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "PUT"
        ? response(
            {
              error: {
                code: "validation_failed",
                message: "保存失败",
                details: [{ path: "base_url", reason: "invalid" }],
              },
            },
            422,
          )
        : response({ data: url === "/api/upstreams" ? [upstream] : [] }),
    );
    const { router } = mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("combobox", { name: /example.*档位/ });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Changed" } });
    fireEvent.change(screen.getByLabelText("替换 API Key"), { target: { value: "do-not-retain" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await screen.findByRole("alert");
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("Changed");
    expect((screen.getByLabelText("替换 API Key") as HTMLInputElement).value).toBe("");
    void router.navigate("/other");
    await screen.findByRole("heading", { name: "放弃未保存修改？" });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(router.state.location.pathname).toBe("/upstreams/upstream-1/settings");
  });
  it("enters the detail conversations tab from the list and keeps the list as its return target", async () => {
    modelFetch();
    const { router } = mountUpstreams();
    const link = await screen.findByRole("link", { name: "Primary" });
    expect(link.getAttribute("href")).toBe("/upstreams/upstream-1/conversations");
    fireEvent.click(link);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/upstream-1/conversations"),
    );
    expect(router.state.location.state).toEqual({ upstreamDetailFrom: "list" });
    expect(screen.getByRole("link", { name: "返回上游列表" }).getAttribute("href")).toBe(
      "/upstreams?presentation=list",
    );
  });
});
