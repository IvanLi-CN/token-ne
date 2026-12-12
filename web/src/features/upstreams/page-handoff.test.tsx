// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import UpstreamsPage from "./page";

const HUB = "https://hub.linux.do";
const HANDOFF = "handoff-1";

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function renderPage(path: string) {
  // jsdom really detaches the document on window.close(); the production page
  // closes the popup after a save, so the stub keeps this window inspectable.
  vi.stubGlobal("close", vi.fn());
  globalThis.fetch = vi.fn(async (url: string) => {
    if (url === "/api/upstream-providers") return response({ version: 1, data: [] });
    if (url === "/api/models") return response({ data: [] });
    if (url === "/api/cores/data-plane") {
      return response({
        stream_usage_injection: true,
        default_request_compression_algorithm: "deflate",
        default_request_compression_level: "best",
        affinity_last_resort_max_context_tokens: 100_000,
        affinity_standard_max_context_tokens: 50_000,
      });
    }
    return response({ data: [], version: 1 });
  }) as unknown as typeof globalThis.fetch;
  Object.defineProperty(window, "opener", {
    value: { postMessage: vi.fn() },
    configurable: true,
  });
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [
      { path: "/upstreams", element: <UpstreamsPage /> },
      { path: "/upstreams/new", element: <UpstreamsPage /> },
      { path: "/upstreams/:upstream_id/edit", element: <UpstreamsPage /> },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, client, closeSpy: window.close as unknown as ReturnType<typeof vi.fn> };
}

function prefill() {
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: HUB,
        source: window.opener as unknown as MessageEventSource,
        data: {
          type: "hub-companion:prefill",
          handoff: HANDOFF,
          payload: {
            name: "HUB upstream",
            base_url: "https://hub.linux.do",
            api_key: "hub-llm-secret",
            capabilities: [],
            candidates: [],
          },
        },
      }),
    ),
  );
}

function complete() {
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: HUB,
        source: window.opener as unknown as MessageEventSource,
        data: {
          type: "hub-companion:created",
          handoff: HANDOFF,
          payload: { id: "u1", name: "HUB upstream" },
        },
      }),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "opener");
});

describe("handoff completion panel", () => {
  it("shows the created upstream instead of the create form", async () => {
    const { closeSpy } = renderPage(`/upstreams/new?hub_handoff=${HANDOFF}`);
    prefill();
    await screen.findByRole("heading", { name: "上游模型绑定" });
    complete();
    expect(await screen.findByRole("heading", { name: "上游已创建" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "上游模型绑定" })).toBeNull();
    // The handoff page closes its own popup once the save is confirmed.
    expect(closeSpy).toHaveBeenCalled();
    expect(screen.getByText(/「HUB upstream」已通过 token-ne 创建完成/)).toBeTruthy();
  });

  it("refreshes the upstream list and focuses the result", async () => {
    const { client } = renderPage(`/upstreams/new?hub_handoff=${HANDOFF}`);
    prefill();
    await screen.findByRole("heading", { name: "上游模型绑定" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    complete();
    const heading = await screen.findByRole("heading", { name: "上游已创建" });
    // The upstream is created on the HUB side, so nothing else refreshes this list.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["upstreams"] });
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it("renders the form as a page, not a drawer, when the URL asks for it", async () => {
    renderPage("/upstreams/new?frame=page");
    // No handoff: the create route opens the form directly. A page frame renders
    // it inline, so a popup can close itself after saving.
    const heading = await screen.findByRole("heading", { name: "创建上游" });
    expect(heading.closest("[role='dialog']")).toBeNull();
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
  });

  it("keeps the drawer overlay for the plain create route", async () => {
    renderPage("/upstreams/new");
    await screen.findByRole("heading", { name: "创建上游" });
    expect(document.querySelector("[role='dialog']")).not.toBeNull();
  });

  it("lets the create form open again once the handoff URL is left behind", async () => {
    const { router } = renderPage(`/upstreams/new?hub_handoff=${HANDOFF}`);
    prefill();
    await screen.findByRole("heading", { name: "上游模型绑定" });
    complete();
    await screen.findByRole("heading", { name: "上游已创建" });

    // Following the panel's own link drops `?hub_handoff=`; creating from the list
    // afterwards must give a form, not the stale completion panel.
    await act(async () => {
      await router.navigate("/upstreams");
    });
    expect(screen.queryByRole("heading", { name: "上游已创建" })).toBeNull();
    await act(async () => {
      await router.navigate("/upstreams/new");
    });
    await waitFor(() => expect(screen.getByRole("heading", { name: "上游模型绑定" })).toBeTruthy());
    expect(screen.queryByRole("heading", { name: "上游已创建" })).toBeNull();
  });
});
