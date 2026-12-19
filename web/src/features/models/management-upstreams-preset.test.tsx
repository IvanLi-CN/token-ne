// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../../lib/query-client";
import { model, mountUpstreams, response, setFetch, upstream } from "./management-helpers";

const providerCatalog = {
  version: 1,
  data: [
    {
      id: "openrouter",
      label: "OpenRouter",
      base_url: "https://openrouter.ai/api",
      auth_style: "bearer",
      docs_url: "https://openrouter.ai/docs",
      compatibility: { request_headers: { "X-Title": "token-ne" } },
    },
    {
      id: "deepseek",
      label: "DeepSeek",
      base_url: "https://api.deepseek.com",
      auth_style: "bearer",
      compatibility: {
        rewrite_ops: [{ op: "set", path: "/thinking/type", value: "enabled" }],
      },
    },
    {
      id: "kimi",
      label: "Kimi / Moonshot",
      base_url: "https://api.moonshot.cn",
      auth_style: "bearer",
    },
    {
      id: "qwen",
      label: "通义千问",
      base_url: "https://dashscope.aliyuncs.com/compatible-mode",
      auth_style: "bearer",
      wire_protocol: "openai_chat_completions",
      compatibility: {
        rewrite_ops: [{ op: "set", path: "/enable_thinking", value: true }],
      },
    },
  ],
};

function presetFetch() {
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url === "/api/upstream-providers") return response(providerCatalog);
    if (init.method === "POST" || init.method === "PUT")
      return response(upstream, init.method === "POST" ? 201 : 200);
    return response({
      data: url === "/api/models" ? [model] : url === "/api/upstreams" ? [upstream] : [],
    });
  });
  setFetch(fetch);
  return fetch;
}

async function chooseProvider(label: string) {
  const trigger = await screen.findByRole("combobox", { name: "厂商预设" });
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("option", { name: label }));
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("upstream provider presets", () => {
  beforeEach(() => {
    presetFetch();
  });

  it("applies a provider preset to empty fields and saves its metadata", async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = presetFetch();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstream-providers") return response(providerCatalog);
      if (url === "/api/upstreams" && init.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return response(upstream, 201);
      }
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await chooseProvider("OpenRouter");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://openrouter.ai/api",
    );
    // The preset never fills the write-only secret, the name or the tier.
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("");
    const tier = screen.getByRole("group", { name: "上游档位" });
    expect(within(tier).getByRole("button", { name: "普通" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      JSON.parse((screen.getByLabelText("兼容覆盖（JSON）") as HTMLTextAreaElement).value),
    ).toMatchObject({ request_headers: { "X-Title": "token-ne" } });
    expect(screen.getByText(/预设字段：Base URL、认证方式、兼容覆盖/)).toBeTruthy();
    const docs = screen.getByRole("link", { name: "厂商文档" });
    expect(docs.getAttribute("href")).toBe("https://openrouter.ai/docs");
    expect(docs.getAttribute("target")).toBe("_blank");
    expect(docs.getAttribute("rel")).toContain("nofollow");
    expect(docs.getAttribute("rel")).toContain("noreferrer");

    // Switching again overwrites fields that the preset filled, because they stay unedited.
    await chooseProvider("通义千问");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://dashscope.aliyuncs.com/compatible-mode",
    );
    expect(screen.getByRole("combobox", { name: "上游线协议" }).textContent).toContain(
      "OpenAI Chat Completions",
    );

    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Preset upstream" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    await screen.findByRole("heading", { name: "上游模型绑定" });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({
      name: "Preset upstream",
      api_key: "sk-secret",
      base_url: "https://dashscope.aliyuncs.com/compatible-mode",
      provider_preset: "qwen",
      wire_protocol: "openai_chat_completions",
      compatibility: {
        rewrite_ops: [{ op: "set", path: "/enable_thinking", value: true }],
      },
    });
  });

  it("keeps an edited Base URL and only replaces it on demand", async () => {
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByRole("combobox", { name: "厂商预设" });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://custom.example/v1" },
    });
    await chooseProvider("DeepSeek");
    // A non-empty edited field survives the preset switch, and the replace action appears.
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://custom.example/v1",
    );
    expect(screen.getByText(/已编辑字段不会被覆盖：Base URL/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "替换为预设" }));
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://api.deepseek.com",
    );
    expect(await screen.findByText("已替换为预设地址：https://api.deepseek.com")).toBeTruthy();
    // Replacing clears the edited state, so the next preset switch may overwrite it again.
    expect(screen.queryByRole("button", { name: "替换为预设" })).toBeNull();
    await chooseProvider("Kimi / Moonshot");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://api.moonshot.cn",
    );
    // Trailing slash and a complete /v1 segment are the same address; no replace action.
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://api.moonshot.cn/v1/" },
    });
    expect(screen.queryByRole("button", { name: "替换为预设" })).toBeNull();
  });

  it("protects the saved Base URL of an existing upstream", async () => {
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(await screen.findByRole("link", { name: "设置" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    await chooseProvider("DeepSeek");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://example.test/v1",
    );
    expect(screen.getByRole("button", { name: "替换为预设" })).toBeTruthy();
  });

  it("keeps a saved preset visible when the catalog is unavailable", async () => {
    let body: Record<string, unknown> | undefined;
    const legacy = { ...upstream, provider_preset: "openrouter" };
    const fetch = presetFetch();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstream-providers") {
        return response({ error: { code: "storage_unavailable" } }, 500);
      }
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body));
        return response(legacy);
      }
      return response({ data: url === "/api/models" ? [model] : [legacy] });
    });
    mountUpstreams("/upstreams/upstream-1/settings");
    const trigger = await screen.findByRole("combobox", { name: "厂商预设" });
    await waitFor(() => expect(trigger.textContent).toContain("目录不可用（openrouter）"));
    expect(screen.getByText(/预设目录读取失败/)).toBeTruthy();
    expect(screen.queryByText(/未知预设/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.provider_preset).toBe("openrouter");
  });

  it("does not duplicate a cached preset after a failed catalog refetch", async () => {
    const legacy = { ...upstream, provider_preset: "openrouter" };
    const fetch = presetFetch();
    fetch.mockImplementation(async (url: string) =>
      url === "/api/upstream-providers"
        ? response(providerCatalog)
        : response({ data: url === "/api/models" ? [model] : [legacy] }),
    );
    const { client } = mountUpstreams("/upstreams/upstream-1/settings");
    const trigger = await screen.findByRole("combobox", { name: "厂商预设" });
    await waitFor(() => expect(trigger.textContent).toContain("OpenRouter"));
    setFetch(async (url: string) =>
      url === "/api/upstream-providers"
        ? response({ error: { code: "storage_unavailable" } }, 500)
        : response({ data: url === "/api/models" ? [model] : [legacy] }),
    );
    await client.invalidateQueries({ queryKey: queryKeys.upstreamProviders });
    await waitFor(() => expect(screen.queryByText(/目录不可用/)).toBeNull());
    expect(trigger.textContent).toContain("OpenRouter");
  });

  it("round-trips a saved compatibility object through the editor", async () => {
    let body: Record<string, unknown> | undefined;
    const compatibility = { request_headers: { "X-Custom": "kept" } };
    const edited = {
      ...upstream,
      auth_style: "api_key",
      wire_protocol: "openai_responses",
      compatibility,
    };
    const fetch = presetFetch();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstream-providers") return response(providerCatalog);
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body));
        return response(edited);
      }
      return response({ data: url === "/api/models" ? [model] : [edited] });
    });
    mountUpstreams("/upstreams/upstream-1/settings");
    await screen.findByRole("heading", { name: "Primary" });
    const textarea = (await screen.findByLabelText("兼容覆盖（JSON）")) as HTMLTextAreaElement;
    expect(JSON.parse(textarea.value)).toEqual(compatibility);
    await chooseProvider("DeepSeek");
    expect(JSON.parse(textarea.value)).toEqual(compatibility);
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body).toMatchObject({
      auth_style: "api_key",
      wire_protocol: "openai_responses",
      compatibility,
    });
  });

  it("protects a non-empty draft Base URL and treats whitespace as empty", async () => {
    mountUpstreams("/upstreams/new", {
      upstreamDraft: { name: "Draft", base_url: "https://draft.example/v1" },
    });
    await screen.findByRole("heading", { name: "创建上游" });
    await chooseProvider("DeepSeek");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://draft.example/v1",
    );
    // Only whitespace is empty: the next preset switch may fill it.
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "   " } });
    await chooseProvider("Kimi / Moonshot");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://api.moonshot.cn",
    );
  });

  it("protects edited compatibility across preset switches", async () => {
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await chooseProvider("OpenRouter");
    const custom = '{"request_headers":{"X-Custom":"kept"}}';
    fireEvent.change(screen.getByLabelText("兼容覆盖（JSON）"), { target: { value: custom } });
    await chooseProvider("DeepSeek");
    expect((screen.getByLabelText("兼容覆盖（JSON）") as HTMLTextAreaElement).value).toBe(custom);
    expect(screen.getByText("所需 core 能力：upstream_request_headers")).toBeTruthy();
    expect(screen.getByText(/已编辑字段不会被覆盖：兼容覆盖/)).toBeTruthy();
  });

  it("protects an edited wire protocol across preset switches", async () => {
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await chooseProvider("通义千问");
    fireEvent.click(screen.getByRole("combobox", { name: "上游线协议" }));
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI Responses" }));
    await chooseProvider("DeepSeek");
    expect(screen.getByRole("combobox", { name: "上游线协议" }).textContent).toContain(
      "OpenAI Responses",
    );
    expect(screen.getByText(/已编辑字段不会被覆盖：线协议/)).toBeTruthy();
  });

  it("keeps Base URL focus when the replace action appears", async () => {
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await chooseProvider("DeepSeek");
    const input = screen.getByLabelText("Base URL") as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: "https://api.deepseek.com/custom" } });
    expect(screen.getByRole("button", { name: "替换为预设" })).toBeTruthy();
    expect(document.activeElement).toBe(input);
  });

  it("echoes an unknown saved preset and keeps it when saving unchanged", async () => {
    let body: Record<string, unknown> | undefined;
    const legacy = { ...upstream, provider_preset: "legacy-provider" };
    const fetch = presetFetch();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstream-providers") return response(providerCatalog);
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body));
        return response(legacy);
      }
      return response({ data: url === "/api/models" ? [model] : [legacy] });
    });
    mountUpstreams("/upstreams/upstream-1/settings");
    const trigger = await screen.findByRole("combobox", { name: "厂商预设" });
    await waitFor(() => expect(trigger.textContent).toContain("未知预设（legacy-provider）"));
    expect(screen.getByText(/不在目录中；保留全部具体字段/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.provider_preset).toBe("legacy-provider");
  });

  it("clears the preset association without changing fields when choosing 自定义", async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = presetFetch();
    fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstream-providers") return response(providerCatalog);
      if (url === "/api/upstreams" && init.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return response(upstream, 201);
      }
      return response({ data: url === "/api/models" ? [model] : [] });
    });
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await chooseProvider("OpenRouter");
    const compatibility = (screen.getByLabelText("兼容覆盖（JSON）") as HTMLTextAreaElement).value;
    await chooseProvider("自定义");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://openrouter.ai/api",
    );
    expect(screen.queryByRole("button", { name: "替换为预设" })).toBeNull();
    expect((screen.getByLabelText("兼容覆盖（JSON）") as HTMLTextAreaElement).value).toBe(
      compatibility,
    );
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Custom" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    await screen.findByRole("heading", { name: "上游模型绑定" });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ provider_preset: null });
    expect(posted[0]?.compatibility).toMatchObject({
      request_headers: { "X-Title": "token-ne" },
    });
  });

  it("rejects invalid compatibility JSON before saving", async () => {
    const fetch = presetFetch();
    mountUpstreams();
    fireEvent.click(await screen.findByRole("button", { name: "创建上游" }));
    await screen.findByRole("heading", { name: "上游模型绑定" });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Broken JSON" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://json.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-secret" } });
    fireEvent.change(screen.getByLabelText("兼容覆盖（JSON）"), { target: { value: "{oops" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    expect((await screen.findByRole("alert")).textContent).toContain("不是合法 JSON");
    expect(
      fetch.mock.calls.some(([url, init]) => url === "/api/upstreams" && init?.method === "POST"),
    ).toBe(false);
  });
});
