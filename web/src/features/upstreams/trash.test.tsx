// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { UpstreamTrash } from "./api";
import UpstreamsTrashPage from "./trash";

const timestamp = "2026-11-22T00:00:00Z";
const archived: UpstreamTrash = {
  id: "upstream-1",
  name: "Primary",
  kind: "api_key",
  base_url: "https://primary.test/v1",
  auth_style: "bearer",
  api_key_hint: "****1111",
  enabled: true,
  egress_proxy_ids: [],
  egress_selection: "sticky",
  capabilities_revision: 2,
  models: [{ upstream_model_id: "provider-example", model_id: "example", tier: "standard" }],
  created_at: timestamp,
  updated_at: timestamp,
  archived_at: "2026-11-30T08:00:00Z",
  archived_by: "operator",
  archive_reason: "供应商下线",
  binding_count: 3,
  route_count: 1,
  price_override_count: 2,
  egress_proxy_names: ["office"],
  external_reference_count: 3,
};

function response(body: unknown, status = 200) {
  return status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
}

function mountTrash() {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [
      { path: "/upstreams/trash", Component: UpstreamsTrashPage },
      { path: "/upstreams", element: <h1>上游列表</h1> },
    ],
    { initialEntries: ["/upstreams/trash"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("upstream recycle bin", () => {
  it("lists archived upstreams with archive metadata, counts and actions", async () => {
    const fetch = vi.fn(async (url: string) =>
      url === "/api/upstreams?state=archived"
        ? response({ data: [archived] })
        : response({ data: [] }),
    );
    vi.stubGlobal("fetch", fetch);
    mountTrash();
    const row = (await screen.findByText("Primary")).closest("tr");
    if (!row) throw new Error("archived upstream row not found");
    for (const header of [
      "名称 / 类型",
      "来源",
      "归档时间",
      "归档人",
      "归档原因",
      "绑定 / 路由 / 价格",
      "出站代理",
      "外部引用",
      "操作",
    ]) {
      expect(screen.getByRole("columnheader", { name: header })).toBeTruthy();
    }
    expect(within(row).getByText("供应商下线")).toBeTruthy();
    expect(within(row).getByText("operator")).toBeTruthy();
    expect(within(row).getByText("3 / 1 / 2")).toBeTruthy();
    expect(within(row).getByText("office")).toBeTruthy();
    expect(within(row).getByText("阻止永久删除")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "恢复" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "永久删除" })).toBeTruthy();
    expect(fetch.mock.calls.some(([url]) => url === "/api/upstreams?state=archived")).toBe(true);
  });

  it("restores an archived upstream and refreshes the list", async () => {
    let rows = [archived];
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams?state=archived") return response({ data: rows });
      if (url === `/api/upstreams/${archived.id}/restore` && init.method === "POST") {
        rows = [];
        return response(null, 204);
      }
      return response({ data: [] });
    });
    vi.stubGlobal("fetch", fetch);
    mountTrash();
    fireEvent.click(await screen.findByRole("button", { name: "恢复" }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            url === `/api/upstreams/${archived.id}/restore` && init?.method === "POST",
        ),
      ).toBe(true),
    );
    expect(await screen.findByText("回收站为空")).toBeTruthy();
    expect(screen.queryByText("Primary")).toBeNull();
  });

  it("requires typing the upstream name before purging", async () => {
    let rows = [archived];
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams?state=archived") return response({ data: rows });
      if (url === `/api/upstreams/${archived.id}/purge` && init.method === "POST") {
        rows = [];
        return response(null, 204);
      }
      return response({ data: [] });
    });
    vi.stubGlobal("fetch", fetch);
    mountTrash();
    fireEvent.click(await screen.findByRole("button", { name: "永久删除" }));
    const dialog = await screen.findByRole("dialog", { name: `永久删除 ${archived.name}？` });
    expect(
      (within(dialog).getByRole("button", { name: "永久删除" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    const input = within(dialog).getByLabelText(`输入上游名称「${archived.name}」以确认`);
    fireEvent.change(input, { target: { value: "Primary-copy" } });
    expect(
      (within(dialog).getByRole("button", { name: "永久删除" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(input, { target: { value: archived.name } });
    expect(
      (within(dialog).getByRole("button", { name: "永久删除" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "永久删除" }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) => url === `/api/upstreams/${archived.id}/purge` && init?.method === "POST",
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("回收站为空")).toBeTruthy();
  });

  it("shows purge 409 blockers verbatim and keeps the row", async () => {
    const blocker = "route rule checkout still references this resource";
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/upstreams?state=archived") return response({ data: [archived] });
      if (url === `/api/upstreams/${archived.id}/purge` && init.method === "POST")
        return response(
          {
            error: {
              code: "conflict",
              message: "resource is still referenced",
              request_id: "req-1",
              details: [{ path: "route_rules[0]", reason: blocker }],
            },
          },
          409,
        );
      return response({ data: [] });
    });
    vi.stubGlobal("fetch", fetch);
    mountTrash();
    fireEvent.click(await screen.findByRole("button", { name: "永久删除" }));
    const dialog = await screen.findByRole("dialog", { name: `永久删除 ${archived.name}？` });
    fireEvent.change(within(dialog).getByLabelText(`输入上游名称「${archived.name}」以确认`), {
      target: { value: archived.name },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "永久删除" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("resource is still referenced");
    expect(alert.textContent).toContain(blocker);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Primary")).toBeTruthy();
  });

  it("shows the empty recycle bin state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ data: [] })),
    );
    mountTrash();
    expect(await screen.findByText("回收站为空")).toBeTruthy();
    expect(screen.getByText(/归档的上游会出现在这里/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "返回上游列表" })).toHaveLength(2);
  });
});
