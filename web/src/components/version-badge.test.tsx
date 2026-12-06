// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryClient, queryKeys } from "../lib/query-client";
import { VersionBadge } from "./version-badge";

const runtime = { version: "1.2.3", commit: "abcdef123456", built_at: "2026-11-22T10:00:00Z" };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function instance(id: string, version: string, weight: number, state = "running") {
  return { id, version, container_name: id, weight, state, inflight: 0 };
}

function stubCores(instances: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      const { pathname } = new URL(input, "http://test.local");
      const body =
        pathname === "/api/version" ? runtime : { versions: [], instances, deployments: [] };
      return Promise.resolve(
        new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
      );
    }),
  );
}

function renderBadge() {
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <VersionBadge />
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows the runtime version returned by the control plane", async () => {
  stubCores([]);
  renderBadge();
  expect(await screen.findByText("API: 1.2.3 · abcdef1")).toBeTruthy();
  expect(await screen.findByText("Core: 未接流")).toBeTruthy();
});

it("lists every core version that holds traffic, newest first", async () => {
  stubCores([
    instance("core-a", "0.0.3", 50),
    instance("core-b", "0.0.5", 50),
    instance("core-c", "0.0.3", 0),
    instance("core-d", "0.0.1", 0, "pruned"),
  ]);
  renderBadge();
  expect(await screen.findByText("API: 1.2.3 · abcdef1")).toBeTruthy();
  expect(await screen.findByText("Core: 0.0.5、0.0.3")).toBeTruthy();
});

it("reports a failed core read instead of the version it last saw", async () => {
  let failing = false;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      if (new URL(input, "http://test.local").pathname === "/api/version")
        return Promise.resolve(json(runtime));
      return Promise.resolve(
        failing
          ? json({ error: { code: "storage_unavailable", message: "数据库不可用" } }, 503)
          : json({ versions: [], instances: [instance("core-a", "0.0.5", 100)], deployments: [] }),
      );
    }),
  );
  const client = renderBadge();
  expect(await screen.findByText("Core: 0.0.5")).toBeTruthy();
  failing = true;
  await act(async () => {
    await client.refetchQueries({ queryKey: queryKeys.cores });
  });
  await waitFor(() => expect(screen.getByText("Core: 不可用")).toBeTruthy());
});

it("re-reads the API version and the cores on their own cadences", async () => {
  vi.useFakeTimers();
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      const { pathname } = new URL(input, "http://test.local");
      calls.push(pathname);
      return Promise.resolve(
        pathname === "/api/version"
          ? json(runtime)
          : json({ versions: [], instances: [instance("core-a", "0.0.5", 100)], deployments: [] }),
      );
    }),
  );
  renderBadge();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  const count = (pathname: string) => calls.filter((call) => call === pathname).length;
  expect([count("/api/version"), count("/api/cores")]).toEqual([1, 1]);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(20_000);
  });
  expect([count("/api/version"), count("/api/cores")]).toEqual([1, 2]);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(40_000);
  });
  expect([count("/api/version"), count("/api/cores")]).toEqual([2, 4]);
});

it("reports an unavailable core list before it ever reads one", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) =>
      Promise.resolve(
        new URL(input, "http://test.local").pathname === "/api/version"
          ? json(runtime)
          : json({ error: { code: "storage_unavailable", message: "数据库不可用" } }, 503),
      ),
    ),
  );
  renderBadge();
  expect(await screen.findByText("API: 1.2.3 · abcdef1")).toBeTruthy();
  expect(await screen.findByText("Core: 不可用")).toBeTruthy();
});

it("counts a version by its weight, not by the instance lifecycle", async () => {
  stubCores([
    instance("core-draining", "0.0.3", 25, "draining"),
    instance("core-stopped", "0.0.2", 0, "stopped"),
  ]);
  renderBadge();
  expect(await screen.findByText("Core: 0.0.3")).toBeTruthy();
});

it("reports an unavailable API version while the core list still resolves", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) =>
      Promise.resolve(
        new URL(input, "http://test.local").pathname === "/api/version"
          ? new Response(
              JSON.stringify({ error: { code: "storage_unavailable", message: "数据库不可用" } }),
              { status: 503, headers: { "Content-Type": "application/json" } },
            )
          : new Response(
              JSON.stringify({
                versions: [],
                instances: [instance("core-a", "0.0.5", 100)],
                deployments: [],
              }),
              { headers: { "Content-Type": "application/json" } },
            ),
      ),
    ),
  );
  renderBadge();
  expect(await screen.findByText("API: 不可用")).toBeTruthy();
  expect(await screen.findByText("Core: 0.0.5")).toBeTruthy();
});
