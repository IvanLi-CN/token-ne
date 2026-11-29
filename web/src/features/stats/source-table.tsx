import { type Column, DataTable } from "../../components/data-table";
import type { UsageSource } from "../overview/usage";
import { displayNumber, displayTime } from "../overview/usage";

export function SourceTable({
  rows,
  loading,
  error,
  onRetry,
  selected,
  onSelect,
}: {
  rows: UsageSource[];
  loading: boolean;
  error?: string;
  onRetry: () => void;
  selected: string;
  onSelect: (source: string) => void;
}) {
  const columns: Column<UsageSource>[] = [
    {
      key: "source",
      header: "来源",
      // The button is the keyboard path; the row handler below widens the
      // pointer target. Overriding the row role would erase the table semantics.
      cell: (row) => (
        <button
          type="button"
          className="cursor-pointer text-left font-medium hover:underline"
          aria-pressed={row.source === selected}
          aria-label={`按来源 ${row.source} 过滤`}
          onClick={(event) => {
            event.stopPropagation();
            onSelect(row.source);
          }}
        >
          {row.source}
        </button>
      ),
    },
    {
      key: "requests",
      header: "请求数",
      cell: (row) => <span className="tabular-nums">{displayNumber(row.requests)}</span>,
    },
    {
      key: "first",
      header: "首条时间",
      cell: (row) => <span className="tabular-nums">{displayTime(row.first_occurred_at)}</span>,
    },
    {
      key: "last",
      header: "末条时间",
      cell: (row) => <span className="tabular-nums">{displayTime(row.last_occurred_at)}</span>,
    },
  ];
  return (
    <DataTable
      caption="来源对比"
      columns={columns}
      rows={rows}
      rowKey={(row) => row.source}
      loading={loading}
      error={error}
      onRetry={onRetry}
      emptyTitle="暂无来源记录"
      emptyDescription="还没有任何用量事件上报来源。"
      rowAttrs={(row) => ({
        className: "cursor-pointer",
        onClick: () => onSelect(row.source),
      })}
    />
  );
}
