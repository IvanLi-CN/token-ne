// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { DataPlaneSettings } from "../cores/api";
import type { Upstream } from "./api";
import UpstreamDetailPage from "./detail";
import UpstreamsPage from "./page";
import { buildUpstreamBody } from "./upstream-editor-save";

const timestamp = "2026-11-22T00:00:00Z";
const model = {
  model_id: "example",
  enabled: true,

  shutdown_date: null,
  billing: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
  created_at: timestamp,
  updated_at: timestamp,
};
const upstream: Upstream = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://primary.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1111",
  enabled: true,
  egress_proxy_ids: [],
  egress_selection: "sticky",
  request_compression_algorithm: null,
  image_max_attempts: 4,
  capabilities_revision: 4,
  models: [
    {
      upstream_model_id: "provider-example",
      model_id: "example",
      tier: "standard",
    },
  ],
  created_at: timestamp,
  updated_at: timestamp,
};
const defaults: DataPlaneSettings = {
  stream_usage_injection: true,
  default_request_compression_algorithm: "deflate",
  default_request_compression_level: "best",
  affinity_last_resort_max_context_tokens: 100_000,
  affinity_standard_max_context_tokens: 50_000,
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type Handler = (url: string, init: RequestInit) => Response | undefined;

function mock(handler?: Handler) {
  const fetch = vi.fn((url: string, init: RequestInit = {}) =>
    Promise.resolve(
      handler?.(url, init) ??
        response(
          { error: { code: "not_found", message: "no fixture", request_id: "t", details: [] } },
          404,
        ),
    ),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function base(overrides: { upstreams?: Upstream[] } = {}): Handler {
  return (url) => {
    if (url === "/api/version")
      return response({ version: "9.9.9", commit: "abcdef1234567", built_at: timestamp });
    if (url === "/api/models") return response({ data: [model] });
    if (url === "/api/upstreams") return response({ data: overrides.upstreams ?? [upstream] });
    if (url === "/api/upstreams/upstream-1") return response(upstream);
    if (url === "/api/egress-proxies") return response({ data: [] });
    if (url === "/api/data-plane-settings") return response(defaults);
    return undefined;
  };
}

function mount(entry: string) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [
      { path: "/", Component: UpstreamsPage },
      { path: "/upstreams", Component: UpstreamsPage },
      { path: "/upstreams/new", Component: UpstreamsPage },
      { path: "/upstreams/:upstream_id", Component: UpstreamDetailPage },
      { path: "/upstreams/:upstream_id/:tab", Component: UpstreamDetailPage },
    ],
    { initialEntries: [entry] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

async function editorPage() {
  const field = await screen.findByLabelText("生图尝试上限");
  const page = field.closest(".upstream-editor-page-frame");
  if (!(page instanceof HTMLElement)) throw new Error("upstream editor page missing");
  return page;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("upstream image attempt budget", () => {
  it("renders the field with the 1–10 range and the stored value", async () => {
    mock(base());
    mount("/upstreams/upstream-1/settings");
    const page = await editorPage();
    const field = screen.getByLabelText("生图尝试上限") as HTMLInputElement;
    expect(page.querySelector("form")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(field.type).toBe("number");
    expect(field.getAttribute("min")).toBe("1");
    expect(field.getAttribute("max")).toBe("10");
    expect(field.value).toBe("4");
    expect(field.getAttribute("name")).toBe("image_max_attempts");
    expect(screen.getByText(/只影响图像端点/)).toBeTruthy();
  });

  it("shows the default 1 for a create form and posts it untouched", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams" && init.method === "POST") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body, id: "upstream-created" }, 201);
      }
      return base()(url, init);
    });
    mount("/upstreams/new");
    const field = (await screen.findByLabelText("生图尝试上限")) as HTMLInputElement;
    expect(field.value).toBe("1");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Created" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://created.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-test" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.image_max_attempts).toBe(1);
  });

  it("always carries the field on update, even when cleared", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body });
      }
      return base()(url, init);
    });
    mount("/upstreams/upstream-1/settings");
    await editorPage();
    fireEvent.change(screen.getByLabelText("生图尝试上限"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body && "image_max_attempts" in body).toBe(true);
    expect(body?.image_max_attempts).toBe(1);
  });

  it("sends a changed value on update", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body });
      }
      return base()(url, init);
    });
    mount("/upstreams/upstream-1/settings");
    await editorPage();
    fireEvent.change(screen.getByLabelText("生图尝试上限"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.image_max_attempts).toBe(10);
  });

  it("carries the field when a list action toggles the upstream", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body });
      }
      return base()(url, init);
    });
    mount("/upstreams");
    fireEvent.click(await screen.findByRole("button", { name: "切换 Primary 的档位" }));
    const group = await screen.findByRole("group", { name: "Primary 的档位" });
    fireEvent.click(within(group).getByRole("button", { name: "关闭" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认关闭" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body && "image_max_attempts" in body).toBe(true);
    expect(body?.image_max_attempts).toBe(4);
    expect(body?.enabled).toBe(false);
    expect(body?.tier).toBe("disabled");
  });

  it("changes the tier through the popover segmented control", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body });
      }
      return base()(url, init);
    });
    mount("/upstreams");
    fireEvent.click(await screen.findByRole("button", { name: "切换 Primary 的档位" }));
    const group = await screen.findByRole("group", { name: "Primary 的档位" });
    fireEvent.click(within(group).getByRole("button", { name: "兜底" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.tier).toBe("last_resort");
    expect(body?.enabled).toBe(true);
  });
});

describe("upstream tier control", () => {
  it("renders as a segmented control and saves the selected tier", async () => {
    let body: Record<string, unknown> | undefined;
    mock((url, init) => {
      if (url === "/api/upstreams/upstream-1" && init.method === "PUT") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ ...upstream, ...body });
      }
      return base()(url, init);
    });
    mount("/upstreams/upstream-1/settings");
    await editorPage();
    const group = screen.getByRole("group", { name: "上游档位" });
    expect(within(group).getByRole("button", { name: "普通" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(within(group).getByRole("button", { name: "兜底" }));
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.tier).toBe("last_resort");
    expect(body?.enabled).toBe(true);
  });
});

describe("buildUpstreamBody image_max_attempts", () => {
  function form(entries: [string, string][] = []) {
    const data = new FormData();
    data.set("name", "Created");
    data.set("base_url", "https://created.test/v1");
    data.set("auth_style", "bearer");
    for (const [key, value] of entries) data.set(key, value);
    return data;
  }

  const context = {
    capabilities: [],
    wireProtocol: "" as const,
    tier: "standard" as const,
    egressProxyIds: [],
    egressSelection: "sticky" as const,
    compressionAlgorithm: "",
    revision: 1,
  };

  it("defaults an omitted value to 1", () => {
    expect(buildUpstreamBody(form(), context).image_max_attempts).toBe(1);
  });

  it("carries an explicit value unchanged", () => {
    expect(buildUpstreamBody(form([["image_max_attempts", "5"]]), context).image_max_attempts).toBe(
      5,
    );
  });

  it("falls back to 1 for an empty or zeroed input", () => {
    expect(buildUpstreamBody(form([["image_max_attempts", ""]]), context).image_max_attempts).toBe(
      1,
    );
    expect(buildUpstreamBody(form([["image_max_attempts", "0"]]), context).image_max_attempts).toBe(
      1,
    );
  });
});
