// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "../../app/providers";
import { createQueryClient } from "../../lib/query-client";
import { UpstreamEgressCard } from "./upstream-egress";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("upstream egress settings", () => {
  it("shows the default source and saves the explicit override", async () => {
    let saved: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url !== "/api/settings/upstream-egress") return Promise.resolve(response({}, 404));
        if (init?.method === "PUT") {
          saved = JSON.parse(String(init.body));
          return Promise.resolve(
            response({
              allow_insecure_upstreams: true,
              effective_source: { allow_insecure_upstreams: "database" },
            }),
          );
        }
        return Promise.resolve(
          response({
            allow_insecure_upstreams: false,
            effective_source: { allow_insecure_upstreams: "default" },
          }),
        );
      }),
    );
    render(
      <AppProviders client={createQueryClient()}>
        <UpstreamEgressCard />
      </AppProviders>,
    );
    const toggle = await screen.findByRole("switch", { name: "允许 HTTP 与私网上游" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("默认值")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/HTTP 明文会把 API Key/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存上游连接策略" }));
    await waitFor(() => expect(saved).toEqual({ allow_insecure_upstreams: true }));
    expect(await screen.findByText("数据库")).toBeTruthy();
  });

  it("renders the upstream conflict list from a rejected disable", async () => {
    let sent: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url !== "/api/settings/upstream-egress") return Promise.resolve(response({}, 404));
        if (init?.method === "PUT") {
          sent = JSON.parse(String(init.body));
          return Promise.resolve(
            response(
              {
                error: {
                  code: "insecure_upstreams_present",
                  message: "active upstreams still require relaxed egress",
                  request_id: "req-1",
                  details: [{ path: "upstreams.u1.base_url", reason: "LAN: must use https" }],
                },
              },
              409,
            ),
          );
        }
        return Promise.resolve(
          response({
            allow_insecure_upstreams: true,
            effective_source: { allow_insecure_upstreams: "database" },
          }),
        );
      }),
    );
    render(
      <AppProviders client={createQueryClient()}>
        <UpstreamEgressCard />
      </AppProviders>,
    );
    const toggle = await screen.findByRole("switch", { name: "允许 HTTP 与私网上游" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "保存上游连接策略" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(sent).toEqual({ allow_insecure_upstreams: false });
    expect(screen.getByText(/upstreams.u1.base_url: LAN: must use https/)).toBeTruthy();
  });

  it("resets a stored override and clears the failed save alert", async () => {
    let deleted = false;
    let sent: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url !== "/api/settings/upstream-egress") return Promise.resolve(response({}, 404));
        if (init?.method === "DELETE") {
          deleted = true;
          return Promise.resolve(
            response({
              allow_insecure_upstreams: false,
              effective_source: { allow_insecure_upstreams: "default" },
            }),
          );
        }
        if (init?.method === "PUT") {
          sent = JSON.parse(String(init.body));
          return Promise.resolve(
            response(
              {
                error: {
                  code: "insecure_upstreams_present",
                  message: "active upstreams still require relaxed egress",
                  request_id: "req-1",
                  details: [{ path: "upstreams.u1.base_url", reason: "LAN: must use https" }],
                },
              },
              409,
            ),
          );
        }
        return Promise.resolve(
          response({
            allow_insecure_upstreams: true,
            effective_source: { allow_insecure_upstreams: "database" },
          }),
        );
      }),
    );
    render(
      <AppProviders client={createQueryClient()}>
        <UpstreamEgressCard />
      </AppProviders>,
    );
    const toggle = await screen.findByRole("switch", { name: "允许 HTTP 与私网上游" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "保存上游连接策略" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(sent).toEqual({ allow_insecure_upstreams: false });
    fireEvent.click(screen.getByRole("button", { name: "恢复部署默认值" }));
    await waitFor(() => expect(deleted).toBe(true));
    expect(await screen.findByText("默认值")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "恢复部署默认值" })).toBeNull();
  });

  it("reflects a stored enabled policy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url !== "/api/settings/upstream-egress") return Promise.resolve(response({}, 404));
        return Promise.resolve(
          response({
            allow_insecure_upstreams: true,
            effective_source: { allow_insecure_upstreams: "database" },
          }),
        );
      }),
    );
    render(
      <AppProviders client={createQueryClient()}>
        <UpstreamEgressCard />
      </AppProviders>,
    );
    const toggle = await screen.findByRole("switch", { name: "允许 HTTP 与私网上游" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText("数据库")).toBeTruthy();
  });
});
