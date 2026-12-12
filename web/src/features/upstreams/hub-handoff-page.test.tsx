// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import UpstreamHubHandoffPage from "./hub-handoff-page";

const HUB = "https://hub.linux.do";
const HANDOFF = "handoff-1";

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function renderPath(path: string, upstreams: unknown[] = [], opener = true) {
  vi.stubGlobal("close", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/upstream-providers") return response({ version: 1, data: [] });
      if (url === "/api/models") return response({ data: [] });
      if (url === "/api/data-plane-settings") {
        return response({
          stream_usage_injection: true,
          affinity_standard_max_context_tokens: 50_000,
        });
      }
      // Upstreams are answered only for the exact list URL the page calls, so a
      // changed query string cannot silently satisfy the missing-id guard below.
      if (String(url) === "/api/upstreams") {
        return response({ data: upstreams });
      }
      return response({ data: [], version: 1 });
    }),
  );
  if (opener)
    Object.defineProperty(window, "opener", {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [
      { path: "/upstreams/hub-handoff/new", element: <UpstreamHubHandoffPage /> },
      { path: "/upstreams/hub-handoff/:upstream_id/edit", element: <UpstreamHubHandoffPage /> },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { closeSpy: window.close as unknown as ReturnType<typeof vi.fn> };
}

function message(type: string, payload?: unknown) {
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: HUB,
        source: window.opener as unknown as MessageEventSource,
        data: { type, handoff: HANDOFF, payload },
      }),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "opener");
});

describe("HUB handoff page", () => {
  it("waits for the prefill, then shows the form with a single page title", async () => {
    renderPath(`/upstreams/hub-handoff/new?hub_handoff=${HANDOFF}`);
    await screen.findByText(/正在等待 HUB Companion/);
    message("hub-companion:prefill", {
      name: "HUB upstream",
      base_url: "https://hub.linux.do",
      api_key: "k",
      capabilities: [],
      candidates: [],
    });
    await screen.findByRole("heading", { name: "创建上游" });
    // The page must not render two h1 elements sharing the page-title id.
    expect(document.querySelectorAll("#page-title")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "上游连接" })).toBeNull();
  });

  it("closes the window when the parent confirms the save", async () => {
    const { closeSpy } = renderPath(`/upstreams/hub-handoff/new?hub_handoff=${HANDOFF}`);
    await screen.findByText(/正在等待 HUB Companion/);
    message("hub-companion:prefill", {
      name: "HUB upstream",
      base_url: "https://hub.linux.do",
      api_key: "k",
      capabilities: [],
      candidates: [],
    });
    await screen.findByRole("heading", { name: "创建上游" });
    message("hub-companion:created", { id: "u1", name: "HUB upstream" });
    await waitFor(() => expect(closeSpy).toHaveBeenCalled());
  });

  it("does not fall back to creating an upstream for an unknown edit id", async () => {
    renderPath("/upstreams/hub-handoff/missing/edit", []);
    // Create mode would add a second upstream for a stale or archived id, so the
    // form must not appear at all — the old bug rendered the create form here.
    expect(
      await screen.findByText(/该上游不存在或已归档；请回到 HUB Companion 重新选择/),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "创建上游" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "编辑上游" })).toBeNull();
  });

  it("keeps a single page title when the prefill fails", async () => {
    // No opener: the hook reports the failure and the page shows it as a header.
    renderPath(`/upstreams/hub-handoff/new?hub_handoff=${HANDOFF}`, [], false);
    expect(await screen.findByText(/未找到 HUB Companion 父窗口/)).toBeTruthy();
    // `PageTitle` and `PageHeader` both own `#page-title`; rendering both pointed
    // `getElementById` at the hidden one.
    expect(document.querySelectorAll("#page-title")).toHaveLength(1);
  });
});
