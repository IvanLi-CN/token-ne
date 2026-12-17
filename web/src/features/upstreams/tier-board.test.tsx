// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { Upstream } from "./api";
import { TierBoard } from "./tier-board";

const timestamp = "2026-12-13T00:00:00Z";
const billing = {
  input_usd_per_mtok: 1,
  cached_input_usd_per_mtok: null,
  output_usd_per_mtok: 2,
};
const modelA = {
  model_id: "model-a",
  enabled: true,
  shutdown_date: null,
  billing,
  created_at: timestamp,
  updated_at: timestamp,
};
const modelB = {
  ...modelA,
  model_id: "model-b",
  enabled: false,
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function baseUpstream(secondBinding = false): Upstream {
  return {
    id: "upstream-1",
    name: "Primary",
    kind: "api_key",
    base_url: "https://primary.test/v1",
    auth_style: "bearer",
    enabled: true,
    tier: "primary",
    egress_proxy_ids: [],
    egress_selection: "sticky",
    capabilities_revision: 3,
    models: [
      { upstream_model_id: "provider-a", model_id: "model-a", tier: null },
      ...(secondBinding
        ? [{ upstream_model_id: "provider-b", model_id: "model-b", tier: null }]
        : []),
    ],
    created_at: timestamp,
    updated_at: timestamp,
  };
}

function mountBoard({
  conflict = false,
  readOnly = false,
  deferred = false,
  secondBinding = false,
}: {
  conflict?: boolean;
  readOnly?: boolean;
  deferred?: boolean;
  secondBinding?: boolean;
} = {}) {
  let upstreams = [baseUpstream(secondBinding)];
  let release = () => {};
  const wait = deferred
    ? new Promise<void>((resolve) => {
        release = resolve;
      })
    : Promise.resolve();
  const puts: { url: string; body: { tier: string | null; capabilities_revision: number } }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, "https://console.test");
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/upstreams" && method === "GET") {
      return response({ data: upstreams });
    }
    if (url.pathname === "/api/models" && method === "GET") {
      return response({ data: [modelB, modelA] });
    }
    if (method === "PUT" && url.pathname.endsWith("/tier")) {
      const body = JSON.parse(String(init?.body)) as {
        tier: string | null;
        capabilities_revision: number;
      };
      const modelId = decodeURIComponent(url.pathname.split("/")[5] ?? "");
      puts.push({ url: url.pathname, body });
      await wait;
      if (conflict) {
        return response(
          {
            error: {
              code: "conflict",
              message: "capabilities revision is stale",
              details: [{ path: "capabilities_revision", reason: "stale" }],
            },
          },
          409,
        );
      }
      upstreams = upstreams.map((upstream) =>
        upstream.id === "upstream-1"
          ? {
              ...upstream,
              capabilities_revision: (upstream.capabilities_revision ?? 1) + 1,
              models: upstream.models.map((capability) =>
                capability.model_id === modelId
                  ? {
                      ...capability,
                      tier: body.tier as Upstream["models"][number]["tier"],
                    }
                  : capability,
              ),
            }
          : upstream,
      );
      return response(upstreams[0]);
    }
    return response({ error: { code: "not_found", message: "not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <TierBoard readOnly={readOnly} />
    </QueryClientProvider>,
  );
  return { puts, release };
}

function dataTransfer() {
  return {
    effectAllowed: "",
    dropEffect: "",
    setData: vi.fn(),
    getData: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TierBoard", () => {
  it("renders rows sorted by model and keeps an empty row", async () => {
    mountBoard();
    expect(await screen.findByText("model-a")).toBeTruthy();
    const primary = screen.getByRole("group", { name: "model-a · 主力" });
    expect(within(primary).getByRole("group", { name: /Primary/ })).toBeTruthy();
    expect(screen.getByRole("group", { name: "model-b · 主力" })).toBeTruthy();
    expect(screen.getByText("无上游")).toBeTruthy();
    expect(screen.getByText("继承")).toBeTruthy();
    const headings = screen.getAllByRole("group", { name: /· (主力|普通|兜底|禁入|关闭)$/ });
    expect(headings.length).toBe(10);
  });

  it("drags a chip to another column and writes an explicit override", async () => {
    const { puts } = mountBoard();
    const source = await screen.findByRole("group", { name: "model-a · 主力" });
    const target = screen.getByRole("group", { name: "model-a · 普通" });
    const transfer = dataTransfer();
    const chip = within(source).getByRole("group", { name: /Primary/ });
    fireEvent.dragStart(chip, { dataTransfer: transfer });
    fireEvent.dragOver(target, { dataTransfer: transfer });
    expect(target.className).toContain("is-over");
    fireEvent.drop(target, { dataTransfer: transfer });
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].body).toEqual({ tier: "standard", capabilities_revision: 3 });
    await waitFor(() =>
      expect(within(target).getByRole("group", { name: /Primary/ })).toBeTruthy(),
    );
    expect(within(target).getByText("覆盖")).toBeTruthy();
  });

  it("clears the override with the reset action", async () => {
    const { puts } = mountBoard();
    const source = await screen.findByRole("group", { name: "model-a · 主力" });
    const target = screen.getByRole("group", { name: "model-a · 普通" });
    const transfer = dataTransfer();
    fireEvent.dragStart(within(source).getByRole("group", { name: /Primary/ }), {
      dataTransfer: transfer,
    });
    fireEvent.dragOver(target, { dataTransfer: transfer });
    fireEvent.drop(target, { dataTransfer: transfer });
    const reset = await within(target).findByRole("button", { name: /恢复 Primary/ });
    fireEvent.click(reset);
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].body).toEqual({ tier: null, capabilities_revision: 4 });
    await waitFor(() =>
      expect(within(source).getByRole("group", { name: /Primary/ })).toBeTruthy(),
    );
  });

  it("does not write when a chip is dropped on another model's row", async () => {
    const { puts } = mountBoard();
    const source = await screen.findByRole("group", { name: "model-a · 主力" });
    const target = screen.getByRole("group", { name: "model-b · 普通" });
    const transfer = dataTransfer();
    fireEvent.dragStart(within(source).getByRole("group", { name: /Primary/ }), {
      dataTransfer: transfer,
    });
    fireEvent.dragOver(target, { dataTransfer: transfer });
    expect(target.className).not.toContain("is-over");
    fireEvent.drop(target, { dataTransfer: transfer });
    await waitFor(() => expect(puts).toHaveLength(0));
    expect(within(source).getByRole("group", { name: /Primary/ })).toBeTruthy();
  });

  it("writes an explicit override when dragged back to the inherit column", async () => {
    const { puts } = mountBoard();
    const source = await screen.findByRole("group", { name: "model-a · 主力" });
    const target = screen.getByRole("group", { name: "model-a · 普通" });
    const first = dataTransfer();
    fireEvent.dragStart(within(source).getByRole("group", { name: /Primary/ }), {
      dataTransfer: first,
    });
    fireEvent.dragOver(target, { dataTransfer: first });
    fireEvent.drop(target, { dataTransfer: first });
    await waitFor(() => expect(puts).toHaveLength(1));
    const chip = await within(target).findByRole("group", { name: /Primary/ });
    const second = dataTransfer();
    fireEvent.dragStart(chip, { dataTransfer: second });
    fireEvent.dragOver(source, { dataTransfer: second });
    fireEvent.drop(source, { dataTransfer: second });
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].body).toEqual({ tier: "primary", capabilities_revision: 4 });
    await waitFor(() =>
      expect(within(source).getByRole("group", { name: /Primary/ })).toBeTruthy(),
    );
  });

  it("serializes writes and uses the refreshed revision for the next drag", async () => {
    const { puts, release } = mountBoard({ deferred: true, secondBinding: true });
    const sourceA = await screen.findByRole("group", { name: "model-a · 主力" });
    const targetA = screen.getByRole("group", { name: "model-a · 普通" });
    const first = dataTransfer();
    fireEvent.dragStart(within(sourceA).getByRole("group", { name: /Primary/ }), {
      dataTransfer: first,
    });
    fireEvent.dragOver(targetA, { dataTransfer: first });
    fireEvent.drop(targetA, { dataTransfer: first });
    await waitFor(() => expect(puts).toHaveLength(1));

    const sourceB = screen.getByRole("group", { name: "model-b · 主力" });
    const targetB = screen.getByRole("group", { name: "model-b · 普通" });
    const second = dataTransfer();
    fireEvent.dragStart(within(sourceB).getByRole("group", { name: /Primary/ }), {
      dataTransfer: second,
    });
    fireEvent.dragOver(targetB, { dataTransfer: second });
    fireEvent.drop(targetB, { dataTransfer: second });
    await Promise.resolve();
    expect(puts).toHaveLength(1);

    release();
    await waitFor(() => {
      const chip = within(targetA).getByRole("group", { name: /Primary/ });
      expect(chip.getAttribute("data-pending")).toBeNull();
    });

    const refreshedSourceB = screen.getByRole("group", { name: "model-b · 主力" });
    const refreshedTargetB = screen.getByRole("group", { name: "model-b · 普通" });
    fireEvent.dragStart(within(refreshedSourceB).getByRole("group", { name: /Primary/ }), {
      dataTransfer: second,
    });
    fireEvent.dragOver(refreshedTargetB, { dataTransfer: second });
    fireEvent.drop(refreshedTargetB, { dataTransfer: second });
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].body).toEqual({ tier: "standard", capabilities_revision: 4 });
  });

  it("rolls back and explains a stale revision", async () => {
    mountBoard({ conflict: true });
    const source = await screen.findByRole("group", { name: "model-a · 主力" });
    const target = screen.getByRole("group", { name: "model-a · 普通" });
    const transfer = dataTransfer();
    fireEvent.dragStart(within(source).getByRole("group", { name: /Primary/ }), {
      dataTransfer: transfer,
    });
    fireEvent.dragOver(target, { dataTransfer: transfer });
    fireEvent.drop(target, { dataTransfer: transfer });
    expect(await screen.findByText("档位已被其他修改更新，已重新加载，请重试。")).toBeTruthy();
    await waitFor(() =>
      expect(within(source).getByRole("group", { name: /Primary/ })).toBeTruthy(),
    );
  });

  it("does not allow dragging in read-only mode", async () => {
    mountBoard({ readOnly: true });
    const source = await screen.findByRole("group", { name: "model-a · 主力" });
    const chip = within(source).getByRole("group", { name: /Primary/ });
    expect(chip.getAttribute("draggable")).toBe("false");
    expect(within(source).queryByRole("button", { name: /恢复 Primary/ })).toBeNull();
  });
});
