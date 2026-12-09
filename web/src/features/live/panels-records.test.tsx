// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import { LiveProvider } from "./context";
import type { ActiveRecord, LiveFrame, LiveRecord } from "./contract";
import { emptyRecordFilters, RecordsSection } from "./panels-records";
import type { LiveStreamOptions, OpenLiveStream } from "./transport";
import { resetLiveTransport, setLiveTransport } from "./transport";

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.unstubAllGlobals();
});

function record(index: number, overrides: Partial<LiveRecord> = {}): LiveRecord {
  return {
    event_id: `demo-event-${index}`,
    request_id: `demo-record-${index}`,
    occurred_at: new Date(Date.now() - index * 5_000).toISOString(),
    endpoint: "/v1/chat/completions",
    requested_model: "atlas-1",
    resolved_model: "atlas-1",
    upstream_model: "atlas-1",
    upstream_id: "demo-upstream-1",
    upstream_name: "演示上游",
    downstream_key_id: "demo-key-1",
    prompt_cache_key: `demo-cache-${index}`,
    source: "gateway",
    egress_mode: "direct",
    http_status: 200,
    outcome: "success",
    attempt_count: 1,
    ttft_ms: 180,
    duration_ms: 1_200,
    total_tokens: 420,
    cost_usd: 0.0009,
    ...overrides,
  };
}

function activeRecord(id: string, overrides: Partial<ActiveRecord> = {}): ActiveRecord {
  return {
    request_id: id,
    instance_id: "demo-core-1",
    requested_model: "atlas-1",
    resolved_model: "atlas-1",
    upstream_id: "demo-upstream-1",
    downstream_key_id: "demo-key-1",
    phase: "requesting",
    started_at: new Date(Date.now() - 2_000).toISOString(),
    attempt_count: 1,
    ttft_ms: null,
    request_bytes: 2_048,
    response_bytes: 0,
    egress_mode: "direct",
    ...overrides,
  };
}

interface MockTransport {
  open: OpenLiveStream;
  push: (frame: LiveFrame) => void;
}

function mockTransport(records: LiveRecord[], active: ActiveRecord[] = []): MockTransport {
  let current: LiveStreamOptions | null = null;
  const open: OpenLiveStream = (options) => {
    current = options;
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
          records: active,
        },
      });
      options.onFrame({
        type: "snapshot",
        topic: "live.records",
        cursor: "live.records:1",
        payload: { records, next_cursor: null },
      });
    });
    return { close() {} };
  };
  return {
    open,
    push(frame) {
      current?.onFrame(frame);
    },
  };
}

function renderRecords(
  transport: MockTransport,
  options?: { terminalOnly?: boolean; onTerminalOnly?: (next: boolean) => void },
) {
  setLiveTransport(transport.open);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: { code: "not_found" } }, { status: 404 })),
  );
  return render(
    <MemoryRouter>
      <QueryClientProvider client={createQueryClient()}>
        <LiveProvider topics={[{ name: "live.records" }, { name: "live.active" }]}>
          <RecordsSection
            limit={100}
            onLimit={() => {}}
            terminalOnly={options?.terminalOnly ?? false}
            onTerminalOnly={options?.onTerminalOnly ?? (() => {})}
            filters={emptyRecordFilters}
            onFilters={() => {}}
          />
        </LiveProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("live records table virtualization", () => {
  it("mounts a bounded window instead of every one of 100 records", async () => {
    const many = Array.from({ length: 100 }, (_, index) => record(index));
    const transport = mockTransport(many);
    renderRecords(transport);

    const table = await screen.findByRole("table", { name: "实时记录" });
    expect(table.getAttribute("aria-rowcount")).toBe("101");
    expect(screen.getByLabelText("查看实时记录 demo-event-0")).toBeTruthy();
    expect(screen.queryByLabelText("查看实时记录 demo-event-99")).toBeNull();
    const rows = within(table).getAllByRole("row");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
  });

  it("opens the drawer from a row in the windowed table", async () => {
    const transport = mockTransport([record(0), record(1)]);
    renderRecords(transport);
    const trigger = await screen.findByLabelText("查看实时记录 demo-event-0");
    act(() => {
      trigger.click();
    });
    expect(await screen.findByText("实时记录详情")).toBeTruthy();
  });

  it("keeps the reading position when a new record is inserted at the head", async () => {
    const transport = mockTransport([record(0), record(1), record(2)]);
    renderRecords(transport);
    await screen.findByRole("table", { name: "实时记录" });

    const host = document.querySelector<HTMLElement>(".table-virtual-scroll");
    expect(host).toBeTruthy();
    if (!host) return;
    host.scrollTop = 260;

    act(() => {
      transport.push({
        type: "live",
        topic: "live.records",
        cursor: "live.records:2",
        payload: { records: [record(-1)] },
      });
    });

    expect(await screen.findByLabelText("查看实时记录 demo-event--1")).toBeTruthy();
    // One prepended row shifts everything by the measured row height.
    expect(host.scrollTop).toBe(260 + 52);
  });
});

describe("in-flight rows", () => {
  it("shows an active request, updates its phase, then replaces it with the terminal row", async () => {
    const transport = mockTransport([record(0)], [activeRecord("demo-active-1")]);
    renderRecords(transport);

    expect(await screen.findByLabelText("查看在途请求 demo-active-1")).toBeTruthy();
    expect(screen.getByText("请求上游")).toBeTruthy();

    act(() => {
      transport.push({
        type: "live",
        topic: "live.active",
        cursor: "live.active:2",
        payload: {
          captured_at: new Date().toISOString(),
          overflow: 0,
          instances: [],
          records: [activeRecord("demo-active-1", { phase: "responding", ttft_ms: 220 })],
        },
      });
    });
    expect(await screen.findByText("响应中")).toBeTruthy();

    act(() => {
      transport.push({
        type: "live",
        topic: "live.records",
        cursor: "live.records:2",
        payload: {
          records: [record(0, { request_id: "demo-active-1", event_id: "demo-event-active" })],
        },
      });
    });

    expect(await screen.findByLabelText("查看实时记录 demo-event-active")).toBeTruthy();
    expect(screen.queryByLabelText("查看在途请求 demo-active-1")).toBeNull();
  });

  it("hides active rows when the terminal-only control is used", async () => {
    const onTerminalOnly = vi.fn();
    const transport = mockTransport([record(0)], [activeRecord("demo-active-1")]);
    renderRecords(transport, { onTerminalOnly });

    await screen.findByLabelText("查看在途请求 demo-active-1");
    act(() => {
      screen.getByRole("button", { name: "仅终态" }).click();
    });
    expect(onTerminalOnly).toHaveBeenCalledWith(true);
  });

  it("freezes the row set but keeps updating an existing active row", async () => {
    const transport = mockTransport([record(0)], [activeRecord("demo-active-1")]);
    renderRecords(transport);
    await screen.findByLabelText("查看在途请求 demo-active-1");

    act(() => {
      screen.getByRole("button", { name: "暂停" }).click();
    });

    act(() => {
      transport.push({
        type: "live",
        topic: "live.active",
        cursor: "live.active:2",
        payload: {
          captured_at: new Date().toISOString(),
          overflow: 0,
          instances: [],
          records: [
            activeRecord("demo-active-1", { phase: "responding" }),
            activeRecord("demo-active-2"),
          ],
        },
      });
    });

    expect(await screen.findByText("响应中")).toBeTruthy();
    expect(screen.getByText("已暂停 · 新增 1")).toBeTruthy();
    expect(screen.queryByLabelText("查看在途请求 demo-active-2")).toBeNull();
  });
});
