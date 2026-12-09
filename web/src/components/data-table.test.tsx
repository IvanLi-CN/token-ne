// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataTable } from "./data-table";

afterEach(cleanup);

const columns = [
  { key: "name", header: "名称", cell: (row: { id: string; name: string }) => row.name },
];
const rows = [{ id: "a", name: "Alpha" }];

describe("DataTable states", () => {
  it("keeps the table frame and shows skeleton rows while loading", () => {
    render(
      <DataTable caption="示例表" columns={columns} rows={[]} rowKey={(row) => row.id} loading />,
    );
    expect(screen.getByRole("table", { name: "正在加载示例表" })).toBeTruthy();
    expect(screen.getByRole("region").getAttribute("aria-busy")).toBe("true");
  });

  it("keeps existing rows visible when a refresh fails", () => {
    render(
      <DataTable
        caption="示例表"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        error="刷新失败"
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("数据可能已过期");
  });

  it("offers a next step in the empty state", () => {
    render(
      <DataTable
        caption="示例表"
        columns={columns}
        rows={[]}
        rowKey={(row) => row.id}
        emptyTitle="还没有记录"
        emptyAction={<button type="button">创建记录</button>}
      />,
    );
    expect(screen.getByRole("heading", { name: "还没有记录" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "创建记录" })).toBeTruthy();
  });

  it("windows long virtualized tables", () => {
    const many = Array.from({ length: 1000 }, (_, index) => ({
      id: `row-${index}`,
      name: `Row ${index}`,
    }));
    render(
      <DataTable
        caption="长表"
        columns={columns}
        rows={many}
        rowKey={(row) => row.id}
        virtualization={{ rowHeight: 52 }}
      />,
    );
    expect(screen.getByText("Row 0")).toBeTruthy();
    expect(screen.queryByText("Row 999")).toBeNull();
    expect(screen.getByRole("table").getAttribute("aria-rowcount")).toBe("1001");
  });

  it("windows a page-flow table without an inner scroll container", () => {
    const many = Array.from({ length: 1000 }, (_, index) => ({
      id: `row-${index}`,
      name: `Row ${index}`,
    }));
    render(
      <DataTable
        caption="长表"
        columns={columns}
        rows={many}
        rowKey={(row) => row.id}
        windowVirtualization={{ rowHeight: 52 }}
        stableColumns
      />,
    );
    expect(screen.getByText("Row 0")).toBeTruthy();
    expect(screen.queryByText("Row 999")).toBeNull();
    expect(screen.getByRole("table").getAttribute("aria-rowcount")).toBe("1001");
    expect(document.querySelector(".table-virtual-scroll")).toBeNull();
    expect(document.querySelector(".table-scroll-stable")).toBeTruthy();
  });

  it("toggles selection from a row pointer gesture", () => {
    const onToggle = vi.fn();
    render(
      <DataTable
        caption="可选表"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        selection={{ selected: new Set(), onToggle }}
      />,
    );
    fireEvent.pointerDown(screen.getByText("Alpha"));
    expect(onToggle).toHaveBeenCalledWith("a", true);
    fireEvent.pointerUp(window);
  });
});
