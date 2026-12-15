// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import UpstreamsList from "./page";

/**
 * The HUB Companion used to open `/upstreams/new?hub_handoff=<id>`. That URL is
 * still reachable from a script build that predates the dedicated handoff page,
 * so it must forward there rather than render the console list's form.
 */

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function renderLegacy(search: string) {
  vi.stubGlobal("close", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response({ data: [], version: 1 })),
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  const router = createMemoryRouter(
    [
      { path: "/upstreams", element: <UpstreamsList /> },
      { path: "/upstreams/new", element: <UpstreamsList /> },
      { path: "/upstreams/hub-handoff/new", element: <p>handoff page</p> },
    ],
    { initialEntries: [`/upstreams/new${search}`] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("legacy handoff URL", () => {
  it("forwards to the handoff page with the handoff id intact", async () => {
    const { router } = renderLegacy("?hub_handoff=handoff-1");
    expect(await screen.findByText("handoff page")).toBeTruthy();
    await waitFor(() => expect(router.state.location.pathname).toBe("/upstreams/hub-handoff/new"));
    // Dropping the id would leave the popup waiting for a prefill that never comes.
    expect(router.state.location.search).toBe("?hub_handoff=handoff-1");
  });

  it("leaves a plain create link on the console list", async () => {
    const { router } = renderLegacy("");
    // Without a handoff there is nothing to forward; the standard create page stays open.
    await waitFor(() => expect(router.state.location.pathname).toBe("/upstreams/new"));
    expect(screen.queryByText("handoff page")).toBeNull();
  });
});
