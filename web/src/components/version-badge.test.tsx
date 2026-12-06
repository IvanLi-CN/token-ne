// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryClient } from "../lib/query-client";
import { VersionBadge } from "./version-badge";

const runtime = { version: "1.2.3", commit: "abcdef123456", built_at: "2026-11-22T10:00:00Z" };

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
  render(
    <QueryClientProvider client={createQueryClient()}>
      <VersionBadge />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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

it("reports a failed core read instead of a stale version list", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) =>
      Promise.resolve(
        new URL(input, "http://test.local").pathname === "/api/version"
          ? new Response(JSON.stringify(runtime), {
              headers: { "Content-Type": "application/json" },
            })
          : new Response(
              JSON.stringify({ error: { code: "storage_unavailable", message: "数据库不可用" } }),
              { status: 503, headers: { "Content-Type": "application/json" } },
            ),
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
