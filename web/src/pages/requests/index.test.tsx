// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import RequestsPage from "./index";

const upstream = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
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

it("submits a valid upstream UUID in canonical lowercase", async () => {
  const fetch = vi.fn((url: string) => {
    if (url.startsWith("/api/requests"))
      return Promise.resolve(response({ data: [], next_cursor: null }));
    if (url === "/api/upstreams")
      return Promise.resolve(
        response({
          data: [
            {
              id: upstream,
              name: "Primary",
              kind: "api_key",
              base_url: "https://primary.test/v1",
              auth_style: "bearer",
              enabled: true,
              models: [],
              created_at: "2026-11-22T00:00:00Z",
              updated_at: "2026-11-22T00:00:00Z",
            },
          ],
        }),
      );
    if (url === "/api/models") return Promise.resolve(response({ data: [] }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal("fetch", fetch);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter([{ path: "/", Component: RequestsPage }], {
    initialEntries: ["/"],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const upstreamSelect = await screen.findByRole("combobox", { name: "上游" });
  fireEvent.click(upstreamSelect);
  fireEvent.click(await screen.findByRole("option", { name: "Primary" }));
  fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(([url]) => url.includes(`upstream=${upstream.toLowerCase()}`)),
    ).toBe(true),
  );
  expect(fetch.mock.calls.some(([url]) => url.includes(upstream))).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});
