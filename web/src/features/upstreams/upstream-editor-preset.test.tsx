// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { Upstream } from "./api";
import { UpstreamEditor } from "./upstream-editor";

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const lockedUpstream: Upstream = {
  id: "upstream-locked",
  name: "HUB upstream",
  kind: "api_key",
  base_url: "https://hub.example/v1",
  auth_style: "bearer",
  provider_preset: "openrouter",
  enabled: true,
  egress_proxy_ids: [],
  egress_selection: "sticky",
  capabilities_revision: 1,
  models: [],
  created_at: "2026-12-09T00:00:00Z",
  updated_at: "2026-12-09T00:00:00Z",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("locked upstream connection", () => {
  it("disables the provider selector and hides the replace action", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url === "/api/upstream-providers")
        return response({
          version: 1,
          data: [
            {
              id: "openrouter",
              label: "OpenRouter",
              base_url: "https://openrouter.ai/api",
              auth_style: "bearer",
            },
          ],
        });
      if (url === "/api/models") return response({ data: [] });
      return response({ data: [] });
    }) as unknown as typeof globalThis.fetch;
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
    const router = createMemoryRouter([
      {
        path: "/",
        element: (
          <UpstreamEditor
            upstream={lockedUpstream}
            lockConnection
            onClose={() => {}}
            onSaved={async () => {}}
          />
        ),
      },
    ]);
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const select = await screen.findByRole("combobox", { name: "厂商预设" });
    await waitFor(() => expect(select.textContent).toContain("OpenRouter"));
    expect((select as HTMLButtonElement).disabled).toBe(true);
    // The saved address differs from the preset, but a locked connection never offers replacement.
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://hub.example/v1",
    );
    expect(screen.queryByRole("button", { name: "替换为预设" })).toBeNull();
  });

  it("does not offer compatibility editing in the HUB handoff flow", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url === "/api/upstream-providers") return response({ version: 1, data: [] });
      if (url === "/api/models") return response({ data: [] });
      return response({ data: [] });
    }) as unknown as typeof globalThis.fetch;
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
    const router = createMemoryRouter([
      {
        path: "/",
        element: (
          <UpstreamEditor
            upstream={null}
            lockConnection
            onSubmitOverride={async () => {}}
            onClose={() => {}}
            onSaved={async () => {}}
          />
        ),
      },
    ]);
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: "上游模型绑定" });
    expect(screen.queryByLabelText("兼容覆盖（JSON）")).toBeNull();
  });
});
