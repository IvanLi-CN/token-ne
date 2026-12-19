// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { resetLiveTransport, setLiveTransport } from "../../features/live/transport";
import { LiveWorkspace } from "../../features/live/workspace";
import { createQueryClient } from "../../lib/query-client";
import RecordsPage from "./records";

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.unstubAllGlobals();
});

it("shares record filters across live and history modes", async () => {
  const requestURLs: string[] = [];
  let topics: readonly { name: string; params?: unknown }[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://test.local");
    if (url.pathname === "/api/requests") {
      requestURLs.push(String(input));
      return Response.json({ data: [], next_cursor: null });
    }
    if (url.pathname === "/api/models") return Response.json({ data: [{ model_id: "model-a" }] });
    if (url.pathname === "/api/upstreams") {
      return Response.json({
        data: [{ id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", name: "Primary" }],
      });
    }
    if (url.pathname === "/api/downstream-keys") {
      return Response.json({
        data: [
          {
            id: "11111111-2222-3333-4444-555555555555",
            name: "Key A",
            key_prefix: "tne_a",
          },
        ],
      });
    }
    return Response.json({ data: [] });
  });
  vi.stubGlobal("fetch", fetcher);
  setLiveTransport((options) => {
    topics = options.topics;
    queueMicrotask(() => {
      options.onOpen?.();
      options.onFrame({
        type: "snapshot",
        topic: "live.active",
        cursor: "live.active:1",
        payload: {
          captured_at: new Date().toISOString(),
          overflow: 0,
          instances: [],
          records: [],
        },
      });
      options.onFrame({
        type: "snapshot",
        topic: "live.records",
        cursor: "live.records:1",
        payload: { records: [], next_cursor: null },
      });
    });
    return { close() {} };
  });
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createMemoryRouter(
    [{ Component: LiveWorkspace, children: [{ path: "/live/records", Component: RecordsPage }] }],
    {
      initialEntries: [
        "/live/records?model=model-a&resolved_model=model-a&upstream=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee&downstream_key=11111111-2222-3333-4444-555555555555&status=success&http_status=503&source=gateway",
      ],
    },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  await waitFor(() => {
    const records = topics.find((topic) => topic.name === "live.records");
    expect(records?.params).toMatchObject({
      filters: expect.objectContaining({
        model: ["model-a"],
        resolved_model: "model-a",
        upstream: ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
        downstream_key: ["11111111-2222-3333-4444-555555555555"],
        status: ["success"],
        http_status: [503],
        source: "gateway",
      }),
    });
  });

  fireEvent.click(screen.getByRole("button", { name: "历史" }));
  await waitFor(() =>
    expect(new URLSearchParams(router.state.location.search).get("mode")).toBe("history"),
  );
  await waitFor(() => expect(requestURLs.length).toBeGreaterThan(0));
  const query = new URLSearchParams(requestURLs[requestURLs.length - 1].split("?")[1]);
  expect(query.getAll("model")).toEqual(["model-a"]);
  expect(query.get("resolved_model")).toBe("model-a");
  expect(query.getAll("upstream")).toEqual(["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]);
  expect(query.getAll("downstream_key")).toEqual(["11111111-2222-3333-4444-555555555555"]);
  expect(query.getAll("status")).toEqual(["503"]);
  expect(query.getAll("outcome")).toEqual(["success"]);
  expect(query.get("source")).toBe("gateway");

  const source = screen.getByLabelText("来源") as HTMLInputElement;
  expect(source.value).toBe("gateway");
  fireEvent.change(source, { target: { value: "imported-history" } });
  await waitFor(
    () =>
      expect(new URLSearchParams(router.state.location.search).get("source")).toBe(
        "imported-history",
      ),
    { timeout: 1_500 },
  );
  expect(new URLSearchParams(router.state.location.search).get("mode")).toBe("history");
  await waitFor(() => {
    const last = requestURLs[requestURLs.length - 1];
    expect(new URLSearchParams(last?.split("?")[1]).get("source")).toBe("imported-history");
  });

  fireEvent.click(screen.getByRole("button", { name: "实时" }));
  await waitFor(() => {
    const records = topics.find((topic) => topic.name === "live.records");
    expect(records?.params).toMatchObject({
      filters: expect.objectContaining({
        model: ["model-a"],
        status: ["success"],
        http_status: [503],
        source: "imported-history",
      }),
    });
  });
});
