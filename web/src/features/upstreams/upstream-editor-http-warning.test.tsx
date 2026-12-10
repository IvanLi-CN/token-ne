// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import { UpstreamEditor } from "./upstream-editor";

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("upstream editor transport warning", () => {
  it("warns for a plaintext base URL and clears it for https", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/upstream-providers") return response({ version: 1, data: [] });
        if (url === "/api/models") return response({ data: [] });
        if (url === "/api/egress-proxies") return response({ data: [] });
        if (url === "/api/data-plane-settings")
          return response({
            stream_usage_injection: true,
            default_request_compression_algorithm: "follow",
            default_request_compression_level: "balanced",
          });
        return response({ data: [] });
      }) as unknown as typeof globalThis.fetch,
    );
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
    const router = createMemoryRouter([
      {
        path: "/",
        element: <UpstreamEditor upstream={null} onClose={() => {}} onSaved={async () => {}} />,
      },
    ]);
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const baseUrl = await screen.findByLabelText("Base URL");
    fireEvent.change(baseUrl, { target: { value: "http://192.168.1.10:8080" } });
    expect(await screen.findByText(/HTTP 明文连接会把 API Key/)).toBeTruthy();
    fireEvent.change(baseUrl, { target: { value: "https://api.example.com" } });
    expect(screen.queryByText(/HTTP 明文连接会把 API Key/)).toBeNull();
  });
});
