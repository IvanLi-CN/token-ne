import { type Column, DataTable } from "../../components/data-table";
import { displayMoney, displayNumber, type UsageGroup } from "../overview/usage";
import { cacheHitRate, formatRate } from "./derive";

export function ReasoningEffortTable({
  rows,
  loading,
  error,
  onRetry,
}: {
  rows: UsageGroup[];
  loading: boolean;
  error?: string;
  onRetry: () => void;
}) {
  const columns: Column<UsageGroup>[] = [
    {
      key: "effort",
      header: "思考等级",
      // The API only coalesces NULL to "unknown"; a blank stored value would
      // otherwise render as an empty cell.
      cell: (row) => (row.key.trim() ? row.key : "未声明"),
    },
    {
      key: "requests",
      header: "请求数",
      cell: (row) => <span className="tabular-nums">{displayNumber(row.requests)}</span>,
    },
    {
      key: "tokens",
      header: "Token",
      cell: (row) => <span className="tabular-nums">{displayNumber(row.total_tokens)}</span>,
    },
    {
      key: "cache",
      header: "缓存占比",
      cell: (row) => <span className="tabular-nums">{formatRate(cacheHitRate(row))}</span>,
    },
    {
      key: "cost",
      header: "费用",
      cell: (row) => (
        <span className="tabular-nums">
          {displayMoney(row.cost_usd)}
          {(row.cost_unknown_requests ?? 0) > 0 ? (
            <span className="muted ml-2 text-xs">含未知</span>
          ) : null}
        </span>
      ),
    },
  ];
  return (
    <DataTable
      caption="思考等级汇总"
      columns={columns}
      rows={rows}
      rowKey={(row) => row.key}
      loading={loading}
      error={error}
      onRetry={onRetry}
      emptyTitle="该区间没有网关长期汇总"
      emptyDescription="汇总只覆盖网关来源；导入历史不计入，原始事件清理后才需要它。"
    />
  );
}
