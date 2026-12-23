// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import { emptyRecordFilters, type RecordFilterState } from "../records/filters";
import { LiveProvider } from "./context";
import type { ActiveRecord, LiveFrame, LiveRecord } from "./contract";
import { RecordsSection } from "./panels-records";
import type { LiveStreamOptions, OpenLiveStream } from "./transport";
import { resetLiveTransport, setLiveTransport } from "./transport";

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.restoreAllMocks();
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

function splitTransport(records: LiveRecord[], active: ActiveRecord[]): MockTransport {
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
      setTimeout(() => {
        options.onFrame({
          type: "snapshot",
          topic: "live.records",
          cursor: "live.records:1",
          payload: { records, next_cursor: null },
        });
      }, 50);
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

interface RecordsRenderOptions {
  /** Outcome or HTTP status filters only match terminal rows, so they hide in-flight rows. */
  outcome?: string[];
}

function RecordsHarness({ filters }: { filters: RecordFilterState }) {
  return (
    <MemoryRouter>
      <QueryClientProvider client={createQueryClient()}>
        <LiveProvider topics={[{ name: "live.records" }, { name: "live.active" }]}>
          <RecordsSection limit={100} onLimit={() => {}} filters={filters} onFilters={() => {}} />
        </LiveProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

function renderRecords(transport: MockTransport, options?: RecordsRenderOptions) {
  setLiveTransport(transport.open);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: { code: "not_found" } }, { status: 404 })),
  );
  const filters: RecordFilterState = {
    ...emptyRecordFilters,
    outcome: options?.outcome ?? [],
  };
  return render(<RecordsHarness filters={filters} />);
}

describe("live records table", () => {
  it("windows the page-flow table while keeping its full height", async () => {
    const many = Array.from({ length: 100 }, (_, index) => record(index));
    const transport = mockTransport(many);
    renderRecords(transport);

    const table = await screen.findByRole("table", { name: "实时记录" });
    expect(screen.getByLabelText("查看实时记录 demo-event-0")).toBeTruthy();
    expect(screen.queryByLabelText("查看实时记录 demo-event-99")).toBeNull();
    expect(table.getAttribute("aria-rowcount")).toBe("101");
    expect(document.querySelector(".table-virtual-scroll")).toBeNull();
    expect(document.querySelector(".table-scroll-stable")).toBeTruthy();
    expect(within(table).getAllByRole("row").length).toBeLessThan(101);
  });

  it("adopts the first merged snapshot only after both topics arrive", async () => {
    const transport = splitTransport([record(0)], [activeRecord("demo-active-1")]);
    renderRecords(transport);

    const active = await screen.findByLabelText("查看在途请求 demo-active-1");
    expect(active).toBeTruthy();
    expect(screen.getByLabelText("查看实时记录 demo-event-0")).toBeTruthy();
  });

  it("opens the drawer from a row in the table", async () => {
    const transport = mockTransport([record(0), record(1)]);
    renderRecords(transport);
    const trigger = await screen.findByLabelText("查看实时记录 demo-event-0");
    act(() => {
      trigger.click();
    });
    expect(await screen.findByText("实时记录详情")).toBeTruthy();
  });

  it("shows the gateway receive time on terminal rows", async () => {
    const transport = mockTransport([
      record(0, { occurred_at: "2026-01-01T00:00:10.000Z", duration_ms: 2_500 }),
    ]);
    renderRecords(transport);
    const trigger = await screen.findByLabelText("查看实时记录 demo-event-0");
    const time = trigger.closest("tr")?.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe("2026-01-01T00:00:07.500Z");
  });

  it("compensates a head insert on the page scroll", async () => {
    const transport = mockTransport([record(0), record(1), record(2)]);
    renderRecords(transport);
    await screen.findByRole("table", { name: "实时记录" });

    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      top: -100,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 100,
      x: 0,
      y: -100,
      toJSON: () => ({}),
    } as DOMRect);
    let pageY = 200;
    Object.defineProperty(window, "scrollY", { configurable: true, get: () => pageY });
    const scrollBy = vi.fn((_x: number, y: number) => {
      pageY += y;
    });
    vi.stubGlobal("scrollBy", scrollBy);
    const animate = vi.fn(
      () => ({ cancel() {}, onfinish: null, oncancel: null }) as unknown as Animation,
    );
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });

    act(() => {
      transport.push({
        type: "live",
        topic: "live.records",
        cursor: "live.records:2",
        payload: { records: [record(-1)] },
      });
    });

    expect(await screen.findByLabelText("查看实时记录 demo-event--1")).toBeTruthy();
    // One prepended row shifts the page by the measured row height.
    expect(scrollBy).toHaveBeenCalledWith(0, 52);
    // The page compensation already kept the reading position; the FLIP must
    // not shift the rows a second time.
    expect(animate).not.toHaveBeenCalled();
  });

  it("spaces a burst of new rows by the insertion gap", async () => {
    const transport = mockTransport([record(0)]);
    renderRecords(transport);
    await screen.findByLabelText("查看实时记录 demo-event-0");

    act(() => {
      transport.push({
        type: "live",
        topic: "live.records",
        cursor: "live.records:2",
        payload: { records: [record(-1), record(-2), record(-3)] },
      });
    });

    // The largest occurred_at is the head row, so -3 is released first.
    expect(await screen.findByLabelText("查看实时记录 demo-event--3")).toBeTruthy();
    // The last row is two gaps behind the head; it must not appear with it.
    expect(screen.queryByLabelText("查看实时记录 demo-event--1")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("查看实时记录 demo-event--2")).toBeTruthy(), {
      timeout: 1_000,
    });
    await waitFor(() => expect(screen.getByLabelText("查看实时记录 demo-event--1")).toBeTruthy(), {
      timeout: 1_000,
    });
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

  it("no longer renders an independent terminal-only control", async () => {
    const transport = mockTransport([record(0)], [activeRecord("demo-active-1")]);
    renderRecords(transport);

    await screen.findByLabelText("查看在途请求 demo-active-1");
    expect(screen.queryByRole("button", { name: "仅终态" })).toBeNull();
    expect(screen.getByText("1 在途 · 1 终态")).toBeTruthy();
  });

  it("renders only terminal rows when an outcome filter is active", async () => {
    // Every terminal filter implies working-set terminal rows only; the
    // removed switch had no other effect (REQ-LIVE-031).
    const transport = mockTransport([record(0)], [activeRecord("demo-active-1")]);
    renderRecords(transport, { outcome: ["success"] });

    expect(await screen.findByLabelText("查看实时记录 demo-event-0")).toBeTruthy();
    expect(screen.queryByLabelText("查看在途请求 demo-active-1")).toBeNull();
    expect(
      screen.getByText("结果分类或 HTTP 状态筛选只匹配终态记录，在途行暂时隐藏。"),
    ).toBeTruthy();
  });

  it("keeps paused in-flight rows frozen while a terminal row arrives", async () => {
    const transport = mockTransport([record(0)], [activeRecord("demo-active-1")]);
    renderRecords(transport);

    await screen.findByLabelText("查看在途请求 demo-active-1");
    act(() => screen.getByRole("button", { name: "暂停" }).click());
    act(() => {
      transport.push({
        type: "live",
        topic: "live.records",
        cursor: "live.records:3",
        payload: {
          records: [record(0), record(1, { event_id: "demo-event-paused" })],
        },
      });
    });

    // The frozen set does not gain the new row, and the live row keeps updating.
    expect(screen.queryByLabelText("查看实时记录 demo-event-paused")).toBeNull();
    expect(screen.getByLabelText("查看在途请求 demo-active-1")).toBeTruthy();
    expect(screen.getByText(/已暂停 · 新增 1/)).toBeTruthy();
  });

  it("keeps the pending-terminal grace for a frozen in-flight row", async () => {
    const transport = mockTransport([], [activeRecord("demo-active-1", { phase: "responding" })]);
    renderRecords(transport);
    await screen.findByLabelText("查看在途请求 demo-active-1");
    act(() => screen.getByRole("button", { name: "暂停" }).click());
    act(() => {
      transport.push({
        type: "live",
        topic: "live.active",
        cursor: "live.active:2",
        payload: { captured_at: new Date().toISOString(), overflow: 0, instances: [], records: [] },
      });
    });
    expect(await screen.findByText(/响应中 · 等待终态/)).toBeTruthy();
  });

  it("shows hub unknown and terminal duration in the in-flight drawer", async () => {
    const transport = mockTransport([], [activeRecord("demo-active-1")]);
    renderRecords(transport);
    const trigger = await screen.findByLabelText("查看在途请求 demo-active-1");
    act(() => trigger.click());
    const drawer = await screen.findByRole("dialog", { name: "在途请求" });
    expect(within(drawer).getByText("请求上游")).toBeTruthy();

    act(() => {
      transport.push({
        type: "live",
        topic: "live.active",
        cursor: "live.active:2",
        payload: {
          captured_at: new Date().toISOString(),
          overflow: 0,
          instances: [],
          records: [activeRecord("demo-active-1", { unknown: true })],
        },
      });
    });
    expect(await within(drawer).findByText("状态未知")).toBeTruthy();
    expect(
      within(drawer).getByText("已耗时").closest(".request-detail-fact")?.textContent,
    ).toContain("—");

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
    expect(
      await within(drawer).findByRole("button", { name: "请求已结束，查看请求详情" }),
    ).toBeTruthy();
    expect(
      within(drawer).getByText("已耗时").closest(".request-detail-fact")?.textContent,
    ).toContain("1,200 ms");
  });

  it("keeps the pending-terminal grace when a drawer's active record disappears", async () => {
    const transport = mockTransport([], [activeRecord("demo-active-1", { phase: "responding" })]);
    renderRecords(transport);
    const trigger = await screen.findByLabelText("查看在途请求 demo-active-1");
    act(() => trigger.click());
    const drawer = await screen.findByRole("dialog", { name: "在途请求" });
    act(() => {
      transport.push({
        type: "live",
        topic: "live.active",
        cursor: "live.active:2",
        payload: { captured_at: new Date().toISOString(), overflow: 0, instances: [], records: [] },
      });
    });
    expect(await within(drawer).findByText("响应中 · 等待终态")).toBeTruthy();
  });

  it("restores focus to the terminal row after the in-flight row is replaced", async () => {
    const transport = mockTransport([], [activeRecord("demo-active-1")]);
    renderRecords(transport);
    const trigger = await screen.findByLabelText("查看在途请求 demo-active-1");
    act(() => trigger.click());
    const drawer = await screen.findByRole("dialog", { name: "在途请求" });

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
    const handoff = await within(drawer).findByRole("button", {
      name: "请求已结束，查看请求详情",
    });
    act(() => handoff.click());
    const terminalDrawer = await screen.findByRole("dialog", { name: "实时记录详情" });
    act(() => within(terminalDrawer).getByRole("button", { name: /关闭/ }).click());
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        "查看实时记录 demo-event-active",
      ),
    );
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
